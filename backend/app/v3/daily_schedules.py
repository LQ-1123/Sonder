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
    value = str(persona.get('timezone') or 'UTC')
    try:
        ZoneInfo(value)
        return value
    except (KeyError, ValueError):
        return 'UTC'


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
            event('leisure' if weekend else 'work', '个人时间' if weekend else str(persona.get('occupation') or '日常工作'),nine,eighteen),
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
    data['entries'] = json.loads(data['entries'])
    return data


def _persona(db, pid):
    with db._lock:
        row = db.conn.execute('SELECT id,nickname,occupation,timezone,interests,language,personality FROM personas WHERE id=?',(pid,)).fetchone()
    return dict(row) if row else None


def _previous_sleep(db, pid, day):
    previous = _existing(db,pid,(date.fromisoformat(day)-timedelta(days=1)).isoformat())
    return next((e for e in reversed(previous['entries']) if e['kind']=='sleep'),None) if previous else None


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
    if entries:
        # Model can customize public activity titles only; sleep and timing stay valid.
        for entry, proposed in zip(baseline,entries):
            if entry['kind'] != 'sleep' and isinstance(proposed,dict):
                entry['title'] = str(proposed.get('title') or entry['title']).strip()[:120]
    if existing and replace_future:
        preserved=[entry for entry in existing['entries'] if datetime.fromisoformat(entry['end_at'])<=now or
                   entry['kind']=='sleep' and datetime.fromisoformat(entry['start_at'])<=now<datetime.fromisoformat(entry['end_at'])]
        edge=max((datetime.fromisoformat(entry['end_at']) for entry in preserved),default=now)
        upcoming=[]
        for entry in baseline:
            start,end=datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
            if end<=edge:continue
            if start<edge:
                if entry['kind']=='sleep':continue
                entry={**entry,'start_at':edge.isoformat()}
            upcoming.append(entry)
        baseline=preserved+upcoming
    with db._lock, db.conn:
        if existing:
            db.conn.execute('DELETE FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(persona_id,day))
        db.conn.execute('INSERT OR IGNORE INTO role_daily_schedules VALUES(?,?,?,?,?,?)',
                        (persona_id,day,_zone(persona),json.dumps(baseline,ensure_ascii=False),source,now.astimezone(UTC).isoformat()))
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
    for entry in entries:
        start,end = datetime.fromisoformat(entry['start_at']),datetime.fromisoformat(entry['end_at'])
        public.append({**entry,'status':'completed' if end<=now else 'current' if start<=now<end else 'planned'})
    return dict(local_date=day,timezone=zone,entries=public,
                current=next((e for e in public if e['status']=='current'),None),
                planned=[e for e in public if e['status']=='planned'],
                completed=[e for e in public if e['status']=='completed'])


def get_current(db, persona_id, *, now=None):
    return read(db,persona_id,now=now)['current']


async def run_due(db, llm=None, *, now=None):
    from app.jobs import wait_for_background_capacity
    from app.v3 import content_budget
    ensure_schema(db)
    now = now or datetime.now(UTC)
    with db._lock:
        rows = [dict(r) for r in db.conn.execute("SELECT id,nickname,occupation,timezone,interests,language,personality FROM personas WHERE status='active'")]
    planned,paused = 0,0
    for persona in rows:
        day = now.astimezone(ZoneInfo(_zone(persona))).date().isoformat()
        if now < planning_at(day,_zone(persona)) or _existing(db,persona['id'],day):
            continue
        entries,source = None,'template'
        if llm is not None and not getattr(llm,'uses_mock',False):
            try:
                from app.llm.roles import for_role
                from app.v3.platform_prompt import current as current_platform_rules
                await wait_for_background_capacity()
                baseline = template(persona,day,_previous_sleep(db,persona['id'],day))
                with content_budget.scope(db):
                    result = await for_role(llm,'planner').complete_json([
                        {'role':'system','content':'Plan a realistic public day for this fictional role. Return {"entries":[{"title":"..."},...]}, one title per supplied block, in the role language. Keep sleep titles unchanged. Use occupation, weekday and public interests only. No private conversations or user data.\nPlatform rules:\n'+current_platform_rules(db)['text']},
                        {'role':'user','content':json.dumps({'persona':persona,'date':day,'weekday':date.fromisoformat(day).strftime('%A'),'blocks':baseline},ensure_ascii=False)}])
                proposed = result.get('entries') if isinstance(result,dict) else None
                if isinstance(proposed,list) and len(proposed)==len(baseline) and all(isinstance(x,dict) and 0<len(str(x.get('title') or '').strip())<=120 for x in proposed):
                    entries,source=proposed,'llm'
            except content_budget.BudgetExhausted:
                paused += 1
                continue  # budget pause retains today's planning eligibility
            except Exception:
                pass  # deterministic persisted fallback, including denied budget
        ensure(db,persona['id'],day,entries=entries,source=source,now=now)
        planned += 1
    return {'planned':planned,'paused':paused}
