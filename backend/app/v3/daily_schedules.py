"""Public role plans, keyed by the role's local calendar date.

The 02:30 time is planning eligibility. Provider admission can delay completion.
Only public persona fields enter planning; no user, conversation or memory reads.
"""
from __future__ import annotations

import hashlib
import json
import random
import re
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

UTC = timezone.utc

COMPANION_MAIN_ACTIVITIES = ('laptop', 'drawing', 'gaming', 'reading')
ALLOWED_SCHEDULE_ACTIVITIES = ('laptop', 'drawing', 'gaming', 'reading', 'sleep', 'idle')

_EN_DRAW_RE = re.compile(r'\b(?:draw(?:ing|n)?|sketch(?:es|ing|ed)?)\b', re.IGNORECASE)
_EN_GAME_RE = re.compile(r'\b(?:gam(?:e|es|ing)|handheld)\b', re.IGNORECASE)
_EN_READ_RE = re.compile(r'\b(?:read(?:ing)?|book(?:s)?|novel|magazine)\b', re.IGNORECASE)
_EN_LAPTOP_RE = re.compile(r'\b(?:laptop|computer|cod(?:e|ing)|photo(?:s)?|typing|email|blog|document|notes?)\b', re.IGNORECASE)

_COMPANION_TITLES = {
    'laptop': (
        '用电脑整理这周拍的窗景照片',
        '在电脑上回几封邮件与待办',
        '在笔记本电脑里归档声音片段',
        '用电脑笔记软件梳理下周想法',
        '用电脑浏览排版与摄影收藏',
        '在电脑上给照片文件夹分类',
        '敲键盘写几段零散随笔',
        '用电脑整理影音观看记录',
    ),
    'drawing': (
        '在素描本上画桌角绿植',
        '练习铅笔排线与窗边光影速写',
        '在手账里画今天的天气小图',
        '临摹一组旧建筑窗框速写',
        '在素描本画桌角小静物',
        '给前两天的草稿速写补一点阴影',
        '画几张人物侧影小涂鸦',
        '在手账本画一页边框小图',
    ),
    'gaming': (
        '打两局像素冒险掌机',
        '玩一会儿掌机解谜关',
        '刷一会儿掌机轻策略存档',
        '重温一关复古平台跳跃游戏',
        '在掌机里慢节奏玩种田关卡',
        '挑战掌机里没通关的小游戏',
        '玩一会儿节奏类掌机小游戏',
        '整理掌机收藏的游戏进度',
    ),
    'reading': (
        '翻一会儿散文集',
        '读几章旧版悬疑小说',
        '看一会儿手边的建筑随笔书',
        '重读夹了书签的短篇书页',
        '慢悠悠翻看一本生活杂志',
        '读一会儿手边的城市散文书',
        '翻阅收藏的摄影与版式书刊',
        '在书页边记下两句喜欢的句子',
    ),
}


def is_companion_persona(persona: dict | None) -> bool:
    return str((persona or {}).get('archetype_id') or '').strip().startswith('companion_')


def infer_activity(kind: str, title: str, seed_key: str = '') -> str:
    if str(kind or '').strip().lower() == 'sleep':
        return 'sleep'
    text = str(title or '').strip()
    lower = text.lower()
    if any(k in text for k in ('速写', '手账', '素描', '插画')) or _EN_DRAW_RE.search(lower):
        return 'drawing'
    if any(k in text for k in ('掌机', '游戏')) or _EN_GAME_RE.search(lower):
        return 'gaming'
    if any(k in text for k in ('阅读', '散文', '小说', '书刊', '书签', '书页', '杂志')) or _EN_READ_RE.search(lower):
        return 'reading'
    if any(k in text for k in ('电脑', '代码', '笔记本', '整理', '文档', '计划', '翻译', '照片', '笔记', '键盘', '邮件')) or _EN_LAPTOP_RE.search(lower):
        return 'laptop'
    if '画' in text:
        return 'drawing'
    if any(k in text for k in ('书', '翻', '读')):
        return 'reading'
    if seed_key:
        idx = int(hashlib.sha256(str(seed_key).encode('utf-8')).hexdigest()[:8], 16) % len(COMPANION_MAIN_ACTIVITIES)
        return COMPANION_MAIN_ACTIVITIES[idx]
    return 'idle'


def ensure_schema(db):
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS role_daily_schedules (persona_id TEXT NOT NULL, local_date TEXT NOT NULL, timezone TEXT NOT NULL, entries TEXT NOT NULL, source TEXT NOT NULL, generated_at TEXT NOT NULL, PRIMARY KEY(persona_id,local_date))")
        if 'revision' not in {r[1] for r in db.conn.execute('PRAGMA table_info(role_daily_schedules)')}:
            db.conn.execute('ALTER TABLE role_daily_schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
        db.conn.execute('CREATE TABLE IF NOT EXISTS role_schedule_planning(persona_id TEXT NOT NULL,local_date TEXT NOT NULL,attempts INTEGER NOT NULL,reason TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(persona_id,local_date))')


def stable_entries(persona_id, entries):
    return [{**entry,'id':entry.get('id') or 'se_'+hashlib.sha256(f"{persona_id}:{entry['kind']}:{entry['start_at']}".encode()).hexdigest()[:20]} for entry in entries]


def local_time(day: str, clock: str, zone: str) -> datetime:
    """Use first fold, moving nonexistent wall times to the first valid minute."""
    tz = ZoneInfo(zone)
    naive = datetime.combine(date.fromisoformat(day), time.fromisoformat(clock))
    for _ in range(181):
        candidate = naive.replace(tzinfo=tz, fold=0)
        utc = candidate.astimezone(UTC)
        if utc.astimezone(tz).replace(tzinfo=None) == naive:
            return utc
        naive += timedelta(minutes=1)
    raise ValueError('invalid_local_time')


def planning_at(day: str, zone: str) -> datetime:
    return local_time(day, '02:30', zone)


def _zone(persona):
    from app.v3.role_locations import effective_timezone
    return effective_timezone(persona)


def _sleep(persona, day):
    zone = _zone(persona)
    # Stable per identity; evaluate the pair jointly, including DST duration.
    seed = int(hashlib.sha256(str(persona['id']).encode()).hexdigest()[:8], 16)
    next_day = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    pairs = [('23:00','07:00'),('23:30','07:30'),('00:00','08:00')]
    pairs = pairs[seed % 3:] + pairs[:seed % 3]
    for bed, wake in pairs:
        bed_day = next_day if bed.startswith('00:') else day
        start, end = local_time(bed_day, bed, zone), local_time(next_day, wake, zone)
        if 7 <= (end-start).total_seconds()/3600 <= 9:
            return dict(kind='sleep', title='休息', start_at=start.isoformat(), end_at=end.isoformat())
    raise ValueError('invalid_sleep_pair')


def _companion_seed(persona: dict, day: str, salt: str = '') -> int:
    raw = f"{persona['id']}:{day}:companion-v2{salt}"
    return int(hashlib.sha256(raw.encode('utf-8')).hexdigest(), 16)


def _companion_weights(persona: dict, weekend: bool) -> dict[str, int]:
    archetype = str((persona or {}).get('archetype_id') or '').strip()
    if archetype == 'companion_female':
        weights = {'drawing': 4, 'reading': 4, 'laptop': 3, 'gaming': 2}
    elif archetype == 'companion_male':
        weights = {'laptop': 4, 'reading': 4, 'gaming': 3, 'drawing': 2}
    else:
        weights = {'laptop': 3, 'drawing': 3, 'gaming': 3, 'reading': 3}
    if weekend:
        weights['gaming'] += 1
        weights['reading'] += 1
    return weights


def _companion_block_count(persona: dict, day: str, total_min: int, weekend: bool) -> int:
    seed = _companion_seed(persona, day)
    # 960 awake min needs >= 7 blocks to keep every block <= 150 min.
    min_count = max(6, (total_min + 149) // 150)
    max_count = min(8, total_min // 60)
    if min_count > max_count:
        return max(6, min(8, round(total_min / 120)))
    choices = list(range(min_count, max_count + 1))
    if weekend and 7 in choices and 8 in choices:
        return 7 if (seed % 3 != 0) else 8
    if not weekend and 8 in choices and 7 in choices:
        return 8 if (seed % 3 != 0) else 7
    return choices[seed % len(choices)]


def _companion_durations(persona: dict, day: str, total_min: int, count: int) -> list[int]:
    if total_min <= 0 or count <= 0:
        return []
    units = total_min // 15
    remainder = total_min - units * 15
    base_u, extra_u = divmod(units, count)
    durations_u = [base_u + (1 if i < extra_u else 0) for i in range(count)]
    for step in range(count):
        step_seed = _companion_seed(persona, day, f':dur:{step}')
        i = step_seed % count
        j = (step_seed // count + 1 + step) % count
        if i == j:
            j = (i + 1) % count
        delta = 2 if ((step_seed >> 8) % 2 == 0) else 1  # ±30 min or ±15 min
        if durations_u[i] + delta <= 10 and durations_u[j] - delta >= 4:
            durations_u[i] += delta
            durations_u[j] -= delta
    durations_min = [u * 15 for u in durations_u]
    if remainder:
        durations_min[-1] += remainder
    return durations_min


def _weighted_order(items: list[str], weights: dict[str, int], rng: random.Random) -> list[str]:
    remaining = list(items)
    ordered = []
    while remaining:
        total = sum(weights.get(a, 1) for a in remaining)
        pick = rng.uniform(0, total)
        acc = 0.0
        chosen = remaining[-1]
        for candidate in remaining:
            acc += weights.get(candidate, 1)
            if pick <= acc:
                chosen = candidate
                break
        ordered.append(chosen)
        remaining.remove(chosen)
    return ordered


def _companion_day_sequence(
    persona: dict,
    day: str,
    count: int,
    *,
    yesterday_activities: list[str] | None = None,
) -> list[str]:
    day_ord = date.fromisoformat(day).toordinal()
    weekend = date.fromisoformat(day).weekday() >= 5
    weights = _companion_weights(persona, weekend)
    prev_seq = [a for a in (yesterday_activities or []) if a in COMPANION_MAIN_ACTIVITIES]
    y_first = prev_seq[0] if prev_seq else None
    pid_offset = int(hashlib.sha256(str(persona['id']).encode('utf-8')).hexdigest()[:8], 16) % len(COMPANION_MAIN_ACTIVITIES)
    base_first_idx = (pid_offset + day_ord) % len(COMPANION_MAIN_ACTIVITIES)
    n_acts = len(COMPANION_MAIN_ACTIVITIES)

    for attempt in range(24):
        rng = random.Random(_companion_seed(persona, day, f':seq:{attempt}'))
        first = COMPANION_MAIN_ACTIVITIES[(base_first_idx + attempt) % n_acts]
        if first == y_first:
            continue
        seq = [first]
        missing = [a for a in COMPANION_MAIN_ACTIVITIES if a != first]
        missing = _weighted_order(missing, weights, rng)
        extras_needed = max(0, count - 1 - len(missing))
        pool = list(missing)
        for _ in range(extras_needed):
            pool.append(rng.choices(COMPANION_MAIN_ACTIVITIES, weights=[weights[a] for a in COMPANION_MAIN_ACTIVITIES], k=1)[0])
        # Interleave deterministically while avoiding adjacent duplicates and covering all 4 activities.
        pending = list(pool)
        rng.shuffle(pending)
        while pending:
            prev = seq[-1]
            choices = [a for a in pending if a != prev]
            if not choices:
                # Re-seat the stuck activity at an earlier non-conflicting index.
                stuck = pending.pop()
                inserted = False
                for pos in range(1, len(seq)):
                    if seq[pos - 1] != stuck and seq[pos] != stuck:
                        seq.insert(pos, stuck)
                        inserted = True
                        break
                if not inserted:
                    break
                continue
            pick = _weighted_order(choices, weights, rng)[0]
            seq.append(pick)
            pending.remove(pick)
        if len(seq) != count:
            continue
        if len(set(seq)) < len(COMPANION_MAIN_ACTIVITIES):
            continue
        if any(a == b for a, b in zip(seq, seq[1:])):
            continue
        if prev_seq and (seq == prev_seq or seq[0] == prev_seq[0]):
            continue
        return seq

    # Unreachable for count >= 5 and 4 activities, kept as a deterministic safety net.
    rotated = [
        COMPANION_MAIN_ACTIVITIES[(base_first_idx + i + (1 if COMPANION_MAIN_ACTIVITIES[base_first_idx] == y_first else 0)) % n_acts]
        for i in range(count)
    ]
    return rotated


def _companion_template(
    persona: dict,
    day: str,
    previous: dict | None = None,
    *,
    now: datetime | None = None,
    yesterday_activities: list[str] | None = None,
) -> list[dict]:
    zone = _zone(persona)
    previous_day = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    first = _sleep(persona, previous_day)
    moment = now or datetime.now(UTC)
    if previous:
        previous_start = datetime.fromisoformat(previous['start_at'])
        previous_end = datetime.fromisoformat(previous['end_at'])
        expected_end = datetime.fromisoformat(first['end_at'])
        compatible = previous_end == expected_end
        if compatible or previous_start <= moment < previous_end:
            first = previous
    first = {**first, 'activity': 'sleep'}
    evening = {**_sleep(persona, day), 'activity': 'sleep'}

    wake = datetime.fromisoformat(first['end_at'])
    bed = datetime.fromisoformat(evening['start_at'])
    total_min = max(0, int((bed - wake).total_seconds() // 60))
    weekend = date.fromisoformat(day).weekday() >= 5
    count = _companion_block_count(persona, day, total_min, weekend)
    durations = _companion_durations(persona, day, total_min, count)

    if yesterday_activities is None:
        prev_entries = _companion_template(persona, previous_day, yesterday_activities=[])
        prev_seq = [e['activity'] for e in prev_entries if e['kind'] != 'sleep']
    else:
        prev_seq = list(yesterday_activities)

    seq = _companion_day_sequence(persona, day, count, yesterday_activities=prev_seq)
    day_ord = date.fromisoformat(day).toordinal()
    title_seed = _companion_seed(persona, day, ':titles')
    used_titles: set[str] = set()
    occurrence: dict[str, int] = {}

    entries = [first]
    cursor_dt = wake
    for activity, duration_min in zip(seq, durations):
        block_end = min(bed, cursor_dt + timedelta(minutes=duration_min))
        if block_end <= cursor_dt:
            continue
        pool = _COMPANION_TITLES[activity]
        occ = occurrence.get(activity, 0)
        occurrence[activity] = occ + 1
        title_idx = (title_seed + day_ord * 3 + occ * 5) % len(pool)
        title = pool[title_idx]
        for step in range(len(pool)):
            candidate = pool[(title_idx + step) % len(pool)]
            if candidate not in used_titles:
                title = candidate
                break
        used_titles.add(title)
        local_hour = cursor_dt.astimezone(ZoneInfo(zone)).hour
        kind = 'work' if (activity == 'laptop' and not weekend and 8 <= local_hour < 18) else 'leisure'
        entries.append({
            'kind': kind,
            'activity': activity,
            'title': title,
            'start_at': cursor_dt.isoformat(),
            'end_at': block_end.isoformat(),
        })
        cursor_dt = block_end
    entries.append(evening)

    normalized = []
    cursor = None
    for entry in entries:
        start, end = datetime.fromisoformat(entry['start_at']), datetime.fromisoformat(entry['end_at'])
        if cursor and start < cursor:
            if entry['kind'] == 'sleep':
                continue
            start = cursor
        if end <= start:
            continue
        normalized.append({**entry, 'start_at': start.isoformat()})
        cursor = end
    return normalized


def template(persona, day, previous=None, *, now=None, yesterday_activities=None):
    if is_companion_persona(persona):
        return _companion_template(persona, day, previous, now=now, yesterday_activities=yesterday_activities)
    zone = _zone(persona)
    previous_day = (date.fromisoformat(day)-timedelta(days=1)).isoformat()
    first = _sleep(persona, previous_day)
    moment=now or datetime.now(UTC)
    if previous:
        previous_start=datetime.fromisoformat(previous['start_at'])
        previous_end=datetime.fromisoformat(previous['end_at'])
        # Only a sleep already started can survive a timezone/identity edit.
        expected_end=datetime.fromisoformat(first['end_at'])
        compatible=previous_end==expected_end
        if compatible or previous_start<=moment<previous_end:
            first=previous
    evening = _sleep(persona, day)
    def event(kind, title, begin, end):
        return dict(kind=kind,title=title,start_at=begin.isoformat(),end_at=end.isoformat())
    wake = datetime.fromisoformat(first['end_at'])
    nine = local_time(day,'09:00',zone)
    eighteen = local_time(day,'18:00',zone)
    twenty = local_time(day,'20:00',zone)
    weekend = date.fromisoformat(day).weekday() >= 5
    entries=[first, event('daily','早餐与准备',wake,nine),
            event('leisure' if weekend else 'work', '个人时间' if weekend else ('备课与授课' if any(word in str(persona.get('occupation') or '').lower() for word in ('teach','teacher','教师','老师')) else '学习与课程' if any(word in str(persona.get('occupation') or '').lower() for word in ('student','学生')) else '日常工作'),nine,eighteen),
            event('daily','晚餐与散步',eighteen,twenty),
            event('leisure','兴趣与放松',twenty,datetime.fromisoformat(evening['start_at'])), evening]
    normalized=[]
    cursor=None
    for entry in entries:
        start,end=datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
        if cursor and start<cursor:
            if entry['kind']=='sleep':
                continue
            start=cursor
        if end<=start:continue
        normalized.append({**entry,'start_at':start.isoformat()})
        cursor=end
    return normalized


def _existing(db, pid, day):
    with db._lock:
        row = db.conn.execute('SELECT * FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(pid,day)).fetchone()
    if not row:
        return None
    data = dict(row)
    data['entries'] = stable_entries(pid,json.loads(data['entries']))
    return data


def _persona(db, pid):
    from app.v3.schedule_planner import public_persona
    with db._lock:
        row = db.conn.execute('SELECT * FROM personas WHERE id=?',(pid,)).fetchone()
    return public_persona(dict(row)) if row else None


def _previous_sleep(db, pid, day):
    previous = _existing(db,pid,(date.fromisoformat(day)-timedelta(days=1)).isoformat())
    persona=_persona(db,pid)
    if previous and persona and previous['timezone']!=_zone(persona):return None
    return next((e for e in reversed(previous['entries']) if e['kind']=='sleep'),None) if previous else None


def _previous_day_activities(db, pid, day):
    if db is None:
        return None
    prev_day = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    previous = _existing(db, pid, prev_day)
    if not previous:
        return None
    return [
        e['activity'] if e.get('activity') in COMPANION_MAIN_ACTIVITIES
        else infer_activity(e.get('kind', ''), e.get('title', ''), seed_key=f"{pid}:{prev_day}:{e.get('start_at', '')}")
        for e in previous['entries']
        if e.get('kind') != 'sleep'
    ]


def validate_entries(persona,entries):
    if not isinstance(entries,list) or not 2<=len(entries)<=40:raise ValueError('invalid_schedule_entries')
    result=[]
    cursor=None
    seen=set()
    zone=ZoneInfo(_zone(persona))
    for entry in entries:
        if not isinstance(entry,dict):raise ValueError('invalid_schedule_entry')
        try:
            start=datetime.fromisoformat(entry['start_at']);end=datetime.fromisoformat(entry['end_at'])
        except (ValueError,KeyError,TypeError):raise ValueError('invalid_schedule_time') from None
        if start.tzinfo is None or end.tzinfo is None or end<=start or (cursor and start!=cursor):raise ValueError('schedule_gap_or_overlap')
        kind=str(entry.get('kind','daily'))
        title=str(entry.get('title','')).strip()
        if kind not in ('sleep','daily','work','leisure') or not title or len(title)>120:raise ValueError('invalid_schedule_activity')
        if kind=='sleep':
            bed,wake=start.astimezone(zone),end.astimezone(zone)
            if not (bed.hour>=23 or bed.hour<1) or not 7<=wake.hour<8 or not 7<=(end-start).total_seconds()/3600<=9:
                # 08:00 exactly is also an allowed wake boundary.
                if not ((bed.hour>=23 or bed.hour<1) and wake.hour==8 and wake.minute==0 and 7<=(end-start).total_seconds()/3600<=9):raise ValueError('invalid_sleep_window')
        value={'kind':kind,'title':title,'start_at':start.astimezone(UTC).isoformat(),'end_at':end.astimezone(UTC).isoformat()}
        if 'activity' in entry and entry['activity'] is not None:
            activity = str(entry['activity']).strip()
            if activity not in ALLOWED_SCHEDULE_ACTIVITIES:
                raise ValueError('invalid_schedule_activity')
            value['activity'] = activity
        if entry.get('id'):
            if str(entry['id']) in seen:raise ValueError('duplicate_schedule_id')
            value['id']=str(entry['id'])[:100];seen.add(value['id'])
        result.append(value);cursor=end
    if result[0]['kind']!='sleep' or result[-1]['kind']!='sleep':raise ValueError('sleep_required')
    return stable_entries(persona['id'],result)


def edit(db,persona_id,day,entries,revision,*,now=None):
    ensure_schema(db)
    persona=_persona(db,persona_id)
    if not persona:raise ValueError('persona_not_found')
    proposed=validate_entries(persona,entries)
    with db._lock:
        current=_existing(db,persona_id,day)
        if not current or current['revision']!=revision:raise ValueError('schedule_changed_retry')
        return ensure(db,persona_id,day,entries=proposed,source='manual',now=now,replace_future=True)


def preserve_started(previous,proposed,now):
    preserved=[e for e in previous if datetime.fromisoformat(e['start_at'])<=now]
    edge=max((datetime.fromisoformat(e['end_at']) for e in preserved),default=now)
    upcoming=[]
    for entry in proposed:
        start,end=datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
        if end<=edge:continue
        if start<edge:
            if entry['kind']=='sleep':continue
            entry={**entry,'start_at':edge.isoformat()}
        upcoming.append(entry)
    return preserved+upcoming


def ensure(db, persona_id, day=None, *, entries=None, source='template', now=None, replace_future=False):
    ensure_schema(db)
    persona = _persona(db,persona_id)
    if persona is None:
        raise ValueError('persona_not_found')
    now = now or datetime.now(UTC)
    day = day or now.astimezone(ZoneInfo(_zone(persona))).date().isoformat()
    existing = _existing(db,persona_id,day)
    if existing and existing['timezone']==_zone(persona) and not replace_future:
        return existing
    carried=_previous_sleep(db,persona_id,day)
    if existing:
        carried=next((entry for entry in existing['entries'] if entry['kind']=='sleep' and datetime.fromisoformat(entry['start_at'])<=now<datetime.fromisoformat(entry['end_at'])),carried)
    yesterday_activities = _previous_day_activities(db, persona_id, day) if is_companion_persona(persona) else None
    baseline = template(persona,day,carried,now=now,yesterday_activities=yesterday_activities)
    if entries and all(isinstance(e,dict) and e.get('start_at') and e.get('end_at') for e in entries):
        proposed=validate_entries(persona,entries)
        if proposed[0]['start_at']!=baseline[0]['start_at'] or proposed[-1]['end_at']!=baseline[-1]['end_at']:raise ValueError('schedule_day_boundary_changed')
        baseline=proposed
    elif entries:
        # Model can customize public activity titles only; sleep and timing stay valid.
        for entry, proposed in zip(baseline,entries):
            if entry['kind'] != 'sleep' and isinstance(proposed,dict):
                entry['title'] = str(proposed.get('title') or entry['title']).strip()[:120]
    schedule_zone=_zone(persona)
    if existing and replace_future:
        preserved=[entry for entry in existing['entries'] if datetime.fromisoformat(entry['start_at'])<=now]
        edge=max((datetime.fromisoformat(entry['end_at']) for entry in preserved),default=now)
        if existing['timezone']!=_zone(persona) and any(e['kind']=='sleep' and datetime.fromisoformat(e['start_at'])<edge<datetime.fromisoformat(e['end_at']) for e in baseline):
            # Finish an admitted activity and today's existing sleep. Apply the
            # changed timezone when a complete following day can be planned.
            baseline=existing['entries']
            schedule_zone=existing['timezone']
        baseline=preserve_started(existing['entries'],baseline,now)
    baseline=stable_entries(persona_id,baseline)
    with db._lock, db.conn:
        if existing:
            db.conn.execute('DELETE FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(persona_id,day))
        db.conn.execute('INSERT OR IGNORE INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at,revision) VALUES(?,?,?,?,?,?,?)',
                        (persona_id,day,schedule_zone,json.dumps(baseline,ensure_ascii=False),source,now.astimezone(UTC).isoformat(),int(existing['revision'])+1 if existing else 1))
    return _existing(db,persona_id,day)


def read(db, persona_id, day=None, *, now=None):
    ensure_schema(db)
    persona = _persona(db,persona_id)
    if not persona:
        return {'entries':[], 'current':None,'planned':[],'completed':[]}
    now = now or datetime.now(UTC)
    zone = _zone(persona)
    day = day or now.astimezone(ZoneInfo(zone)).date().isoformat()
    record = _existing(db,persona_id,day)
    # Previous sleep remains visible across midnight before today's 02:30 plan.
    entries = list(record['entries']) if record else []
    if record and record['timezone']!=zone:
        zone=record['timezone']
    if not entries:
        carried = _previous_sleep(db,persona_id,day)
        if not carried:
            previous_day = (date.fromisoformat(day)-timedelta(days=1)).isoformat()
            carried = _sleep(persona,previous_day)
        yesterday_activities = _previous_day_activities(db, persona_id, day) if is_companion_persona(persona) else None
        entries = template(persona,day,carried,now=now,yesterday_activities=yesterday_activities)
    companion = is_companion_persona(persona)
    public = []
    for entry in stable_entries(persona_id,entries):
        start,end = datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
        activity = entry.get('activity')
        if not activity or activity not in ALLOWED_SCHEDULE_ACTIVITIES:
            seed_key = f"{persona_id}:{day}:{entry['start_at']}" if companion else ''
            activity = infer_activity(entry.get('kind', ''), entry.get('title', ''), seed_key=seed_key)
        public.append({**entry,'activity':activity,'status':'completed' if end<=now else 'current' if start<=now<end else 'planned'})
    return dict(local_date=day,timezone=zone,revision=record['revision'] if record else 0,entries=public,
                current=next((e for e in public if e['status']=='current'),None),
                planned=[e for e in public if e['status']=='planned'],
                completed=[e for e in public if e['status']=='completed'])


def get_current(db, persona_id, *, now=None):
    return read(db,persona_id,now=now)['current']


async def run_due(db, llm=None, *, now=None):
    from app.jobs import wait_for_background_capacity, check_job_cancelled, JobCancelled
    from app.v3 import content_budget,schedule_planner
    ensure_schema(db)
    now = now or datetime.now(UTC)
    clock_started=datetime.now(UTC)
    with db._lock:
        rows = [
            schedule_planner.public_persona(dict(r))
            for r in db.conn.execute("SELECT * FROM personas WHERE status IN ('active', 'private_penpal')")
        ]
    planned,paused = 0,0
    for persona in rows:
        check_job_cancelled()
        day = now.astimezone(ZoneInfo(_zone(persona))).date().isoformat()
        existing=_existing(db,persona['id'],day)
        has_model=llm is not None and not getattr(llm,'uses_mock',False)
        eligible = not existing or (
            has_model
            and existing['source'] in ('template', 'workshop')
            and (
                schedule_planner.generic(existing['entries'])
                or (is_companion_persona(persona) and existing['source'] == 'template')
            )
        )
        if now < planning_at(day,_zone(persona)) or not eligible:
            continue
        with db._lock:attempt=db.conn.execute('SELECT * FROM role_schedule_planning WHERE persona_id=? AND local_date=?',(persona['id'],day)).fetchone()
        if has_model and attempt and (attempt['attempts']>=3 or datetime.fromisoformat(attempt['updated_at'])>now-timedelta(minutes=15)):continue
        entries,source = None,'template'
        if has_model:
            try:
                await wait_for_background_capacity()
                yesterday_activities = _previous_day_activities(db, persona['id'], day) if is_companion_persona(persona) else None
                baseline = template(persona,day,_previous_sleep(db,persona['id'],day),now=now,yesterday_activities=yesterday_activities)
                with db._lock,db.conn:db.conn.execute("INSERT INTO role_schedule_planning VALUES(?,?,1,'',?) ON CONFLICT(persona_id,local_date) DO UPDATE SET attempts=attempts+1,updated_at=excluded.updated_at,reason=''",(persona['id'],day,now.isoformat()))
                with content_budget.scope(db):
                    entries=await schedule_planner.generate(db,llm,persona,day,baseline)
                check_job_cancelled()
                source='llm'
            except JobCancelled:
                raise
            except content_budget.BudgetExhausted:
                with db._lock,db.conn:db.conn.execute("UPDATE role_schedule_planning SET reason='budget_exhausted',attempts=MAX(0,attempts-1) WHERE persona_id=? AND local_date=?",(persona['id'],day))
                paused += 1
                continue  # budget pause retains today's planning eligibility
            except Exception:
                with db._lock,db.conn:db.conn.execute("UPDATE role_schedule_planning SET reason='generation_unavailable' WHERE persona_id=? AND local_date=?",(persona['id'],day))
                if existing:continue
        check_job_cancelled()
        # Re-read under the same lock used by delete/edit; no late model result
        # can recreate a deleted character or replace a manually edited plan.
        with db._lock:
            completed=now+(datetime.now(UTC)-clock_started)
            if completed.astimezone(ZoneInfo(_zone(persona))).date().isoformat()!=day:continue
            fresh=_persona(db,persona['id']);current=_existing(db,persona['id'],day)
            if not fresh or fresh!=persona or (current and (not existing or current['revision']!=existing['revision'])):continue
            ensure(db,persona['id'],day,entries=entries,source=source,now=completed,replace_future=bool(existing))
        planned += 1
    return {'planned':planned,'paused':paused}
