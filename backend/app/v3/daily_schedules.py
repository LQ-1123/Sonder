"""Public role plans, keyed by the role's local calendar date.

The 02:30 time is planning eligibility. Provider admission can delay completion.
Only public persona fields enter planning; no user, conversation or memory reads.
"""
from __future__ import annotations

import hashlib
import json
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

UTC = timezone.utc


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


def template(persona, day, previous=None, *, now=None):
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
    baseline = template(persona,day,carried,now=now)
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
        entries = template(persona,day,carried,now=now)
    public = []
    for entry in stable_entries(persona_id,entries):
        start,end = datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
        public.append({**entry,'status':'completed' if end<=now else 'current' if start<=now<end else 'planned'})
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
        eligible=not existing or (has_model and existing['source'] in ('template','workshop') and schedule_planner.generic(existing['entries']))
        if now < planning_at(day,_zone(persona)) or not eligible:
            continue
        with db._lock:attempt=db.conn.execute('SELECT * FROM role_schedule_planning WHERE persona_id=? AND local_date=?',(persona['id'],day)).fetchone()
        if has_model and attempt and (attempt['attempts']>=3 or datetime.fromisoformat(attempt['updated_at'])>now-timedelta(minutes=15)):continue
        entries,source = None,'template'
        if has_model:
            try:
                await wait_for_background_capacity()
                baseline = template(persona,day,_previous_sleep(db,persona['id'],day),now=now)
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
