"""Capability-gated relationship wake leases and durable, merged reply batches.

Only explicit waking creates a lease. Polls and assistant activity never renew it.
The independent worker uses foreground admission, so maintenance pauses cannot
strand natural-wake replies. Claims survive crashes and recover their membership.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import time
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from app.v3 import daily_schedules
from app.v3.identity import current_user_id, set_current_user, reset_current_user

PROTOCOL = 'sleep-v1'
log = logging.getLogger(__name__)


def enabled(request=None):
    """Server-side unified sleep enforcement (F7.1): clients cannot bypass sleep by omitting headers."""
    return os.getenv('SE_SLEEP_CHAT_ENABLED', '1').lower() not in ('0', 'false', 'off')


def _recent_wake_window_hours() -> float:
    try:
        val = float(os.getenv('SE_WAKE_RECENT_WINDOW_HOURS', '48') or 48)
        return max(1.0, min(val, 24.0 * 30))
    except (TypeError, ValueError):
        return 48.0


def _fatigue_seconds() -> float:
    try:
        val = float(os.getenv('SE_WAKE_FATIGUE_SECONDS', '60') or 60)
        return max(0.05, min(val, 3600.0))
    except (TypeError, ValueError):
        return 60.0


def _insomnia_turns() -> int:
    try:
        val = int(os.getenv('SE_WAKE_INSOMNIA_TURNS', '5') or 5)
        return max(1, min(val, 50))
    except (TypeError, ValueError):
        return 5


def _insomnia_idle_seconds() -> float:
    try:
        val = float(os.getenv('SE_WAKE_INSOMNIA_IDLE_SECONDS', '1800') or 1800)
        return max(1.0, min(val, 24.0 * 3600))
    except (TypeError, ValueError):
        return 1800.0


def _low_willingness_threshold() -> int:
    try:
        val = int(os.getenv('SE_WAKE_LOW_WILLINGNESS_THRESHOLD', '2') or 2)
        return max(0, min(val, 50))
    except (TypeError, ValueError):
        return 2


def ensure_schema(db):
    if getattr(db, '_sleep_chat_schema_ready', False):
        return
    with db._lock, db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS sleep_chat_wakes(user_id TEXT NOT NULL,friend_id TEXT NOT NULL,sleep_start TEXT NOT NULL,started REAL NOT NULL,touched REAL NOT NULL,wake_started REAL NOT NULL DEFAULT 0,phase TEXT NOT NULL DEFAULT \'fatigued\',window_turns INTEGER NOT NULL DEFAULT 0,insomnia_at REAL NOT NULL DEFAULT 0,active_wake_event_id TEXT NOT NULL DEFAULT \'\',PRIMARY KEY(user_id,friend_id,sleep_start))')
        wake_cols = {r[1] for r in db.conn.execute('PRAGMA table_info(sleep_chat_wakes)')}
        for col, ddl in (
            ('wake_started', "REAL NOT NULL DEFAULT 0"),
            ('phase', "TEXT NOT NULL DEFAULT 'fatigued'"),
            ('window_turns', "INTEGER NOT NULL DEFAULT 0"),
            ('insomnia_at', "REAL NOT NULL DEFAULT 0"),
            ('active_wake_event_id', "TEXT NOT NULL DEFAULT ''"),
        ):
            if col not in wake_cols:
                db.conn.execute(f"ALTER TABLE sleep_chat_wakes ADD COLUMN {col} {ddl}")
        db.conn.execute("CREATE TABLE IF NOT EXISTS sleep_chat_queue(message_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,friend_id TEXT NOT NULL,batch_id TEXT NOT NULL DEFAULT '',created REAL NOT NULL)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS sleep_chat_batches(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,friend_id TEXT NOT NULL,message_ids TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',lease_until REAL NOT NULL DEFAULT 0,reply_text TEXT NOT NULL DEFAULT '',created REAL NOT NULL)")
        db.conn.execute(
            "CREATE TABLE IF NOT EXISTS wake_events("
            "id TEXT PRIMARY KEY,"
            "user_id TEXT NOT NULL,"
            "persona_id TEXT NOT NULL DEFAULT '',"
            "friend_id TEXT NOT NULL,"
            "created_at TEXT NOT NULL,"
            "timezone TEXT NOT NULL,"
            "local_time TEXT NOT NULL,"
            "sleep_start TEXT NOT NULL,"
            "trigger TEXT NOT NULL DEFAULT 'chat_button',"
            "request_id TEXT NOT NULL DEFAULT '',"
            "reply_message_id TEXT NOT NULL DEFAULT '',"
            "reply_status TEXT NOT NULL DEFAULT 'pending')"
        )
        db.conn.execute(
            "CREATE TABLE IF NOT EXISTS sleep_insomnia_events("
            "id TEXT PRIMARY KEY,"
            "user_id TEXT NOT NULL,"
            "persona_id TEXT NOT NULL DEFAULT '',"
            "friend_id TEXT NOT NULL,"
            "sleep_start TEXT NOT NULL,"
            "wake_event_id TEXT NOT NULL DEFAULT '',"
            "created_at TEXT NOT NULL,"
            "timezone TEXT NOT NULL,"
            "local_time TEXT NOT NULL,"
            "turns_in_window INTEGER NOT NULL DEFAULT 5,"
            "summary TEXT NOT NULL DEFAULT '')"
        )
        if 'generation' not in {r[1] for r in db.conn.execute('PRAGMA table_info(sleep_chat_batches)')}:
            db.conn.execute("ALTER TABLE sleep_chat_batches ADD COLUMN generation TEXT NOT NULL DEFAULT ''")
        if 'hooks_done' not in {r[1] for r in db.conn.execute('PRAGMA table_info(sleep_chat_batches)')}:
            db.conn.execute('ALTER TABLE sleep_chat_batches ADD COLUMN hooks_done INTEGER NOT NULL DEFAULT 0')
        db.conn.execute('CREATE INDEX IF NOT EXISTS sleep_chat_pending ON sleep_chat_queue(friend_id,batch_id,created)')
        db.conn.execute('CREATE INDEX IF NOT EXISTS idx_wake_events_user_persona_time ON wake_events(user_id,persona_id,created_at)')
        db.conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_wake_events_user_req ON wake_events(user_id,request_id) WHERE request_id<>''")
        db.conn.execute('CREATE INDEX IF NOT EXISTS idx_sleep_insomnia_owner ON sleep_insomnia_events(user_id,friend_id,sleep_start)')
        db.conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_sleep_insomnia_unique ON sleep_insomnia_events(user_id,friend_id,sleep_start,wake_event_id)')
        trig_row = db.conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='sleep_chat_friend_cleanup'"
        ).fetchone()
        trig_sql = str(trig_row[0] or '') if trig_row else ''
        if not trig_row or 'wake_events' not in trig_sql or 'sleep_insomnia_events' not in trig_sql:
            db.conn.execute('DROP TRIGGER IF EXISTS sleep_chat_friend_cleanup')
            db.conn.execute(
                "CREATE TRIGGER IF NOT EXISTS sleep_chat_friend_cleanup AFTER DELETE ON friends BEGIN "
                "DELETE FROM sleep_chat_queue WHERE friend_id=OLD.id; "
                "DELETE FROM sleep_chat_batches WHERE friend_id=OLD.id; "
                "DELETE FROM sleep_chat_wakes WHERE friend_id=OLD.id; "
                "DELETE FROM wake_events WHERE friend_id=OLD.id; "
                "DELETE FROM sleep_insomnia_events WHERE friend_id=OLD.id; "
                "END"
            )
        for table in ('sleep_chat_wakes','sleep_chat_queue','sleep_chat_batches','wake_events','sleep_insomnia_events'):
            db.conn.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_live_friend BEFORE INSERT ON {table} WHEN NOT EXISTS(SELECT 1 FROM friends WHERE id=NEW.friend_id AND owner_user_id=NEW.user_id) BEGIN SELECT RAISE(ABORT,'friend_deleted'); END")
    from app.v3.account_deletion import ensure_schema as fences
    fences(db)
    db._sleep_chat_schema_ready = True


def _effective_friend_timezone(db, friend: dict) -> str:
    from app.v3 import role_locations

    tz = str(friend.get('timezone') or '').strip()
    if tz and tz.upper() != 'UTC':
        try:
            ZoneInfo(tz)
            return tz
        except Exception:
            pass
    pid = str(friend.get('persona_id') or '').strip()
    if pid:
        row = db.conn.execute('SELECT timezone, city, country FROM personas WHERE id=? LIMIT 1', (pid,)).fetchone()
        if row:
            resolved = role_locations.effective_timezone(dict(row))
            if resolved:
                return resolved
    return role_locations.effective_timezone({
        'timezone': tz,
        'city': friend.get('city') or '',
        'country': friend.get('nationality') or friend.get('country') or '',
    })


def _apply_low_willingness_emotion(db, friend: dict, uid: str, now: datetime) -> None:
    """Drop energy/social_battery in private persona_user_emotion ONLY (never personas.emotion_state)."""
    pid = str(friend.get('persona_id') or '').strip()
    if not uid or not pid:
        return
    try:
        from app.v3 import emotion as emotion_mod, privacy as privacy_mod

        privacy_mod.ensure_privacy_schema(db)
        existing = privacy_mod.get_user_persona_emotion(db, uid, pid)
        if existing:
            state = emotion_mod.normalize_state(existing)
        else:
            persona_row = None
            with db._lock:
                raw = db.conn.execute('SELECT * FROM personas WHERE id=? LIMIT 1', (pid,)).fetchone()
                if raw is not None:
                    persona_row = dict(raw)
            if persona_row:
                raw_emo = persona_row.get('emotion_state')
                state = emotion_mod.normalize_state(raw_emo) if raw_emo not in (None, '', '{}') else emotion_mod.default_state(persona_row)
            else:
                state = emotion_mod.normalize_state({})
        state['energy'] = round(max(0.0, min(1.0, float(state['energy']) - 0.18)), 3)
        state['social_battery'] = round(max(0.0, min(1.0, float(state['social_battery']) - 0.22)), 3)
        state['stress'] = round(max(0.0, min(1.0, float(state['stress']) + 0.10)), 3)
        state['mood'] = 'tired'
        state['emotional_context'] = 'repeatedly woken up during sleep and reluctant to keep chatting'
        state['updated_at'] = now.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S+00:00')
        privacy_mod.save_user_persona_emotion(db, uid, pid, state)
    except Exception as exc:
        log.debug('apply low willingness emotion skipped: %s', exc)


def _record_exclusive_penpal_insomnia_life_event(
    db,
    *,
    uid: str,
    pid: str,
    sleep_start: str,
    wake_event_id: str,
    insomnia_event_id: str,
    tz_name: str,
    local_str: str,
    local_day_str: str,
    turns: int,
    now: datetime,
) -> None:
    """Record a completed persona_events entry ONLY for an exclusive user_penpals penpal."""
    if not uid or not pid:
        return
    try:
        with db._lock:
            owned = db.conn.execute(
                'SELECT 1 FROM user_penpals WHERE user_id=? AND persona_id=? LIMIT 1',
                (uid, pid),
            ).fetchone()
        if owned is None:
            return
    except sqlite3.Error:
        return
    try:
        from app.v3 import life_events

        life_events.add_event(
            db,
            {
                'persona_id': pid,
                'event_type': 'unexpected_event',
                'event_status': 'completed',
                'title': 'Late-night chat turned into insomnia',
                'description': (
                    f'Woken up at {local_str} ({tz_name}) and chatted {turns} turns within a minute; '
                    'ended up wide awake and unable to fall back asleep.'
                ),
                'start_time': now,
                'end_time': now + timedelta(minutes=30),
                'day': local_day_str,
                'source_type': 'sleep_insomnia',
                'source_reference': insomnia_event_id,
                'visibility': 'private',
                'dedupe_key': f'sleep_insomnia:{uid}:{pid}:{sleep_start}:{wake_event_id}',
            },
        )
    except Exception as exc:
        log.debug('insomnia persona_events write skipped: %s', exc)


def _wake_row_fields(row) -> tuple[float, float, float, str, int, float, str]:
    started = float(row['started'] or 0)
    touched = float(row['touched'] or 0)
    wake_started = float(row['wake_started'] or 0) if 'wake_started' in row.keys() else 0.0
    if wake_started <= 0:
        wake_started = started if started > 0 else touched
    phase = str(row['phase'] or '').strip() if 'phase' in row.keys() else ''
    if phase not in ('fatigued', 'insomnia'):
        phase = 'fatigued'
    window_turns = int(row['window_turns'] or 0) if 'window_turns' in row.keys() else 0
    insomnia_at = float(row['insomnia_at'] or 0) if 'insomnia_at' in row.keys() else 0.0
    active_evt = str(row['active_wake_event_id'] or '') if 'active_wake_event_id' in row.keys() else ''
    return started, touched, wake_started, phase, window_turns, insomnia_at, active_evt


def is_soft_sleep_companion(friend) -> bool:
    """活人陪伴双主角不启用刚性深夜锁输入栏（仅在场景与对话中体现困意氛围）。"""
    if not isinstance(friend, dict):
        return False
    return str(friend.get('archetype_id') or '').strip().startswith('companion_')


def _status_unlocked(db, friend, *, now=None):
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    turns_target = _insomnia_turns()
    if os.getenv('SE_SLEEP_CHAT_ENABLED','1').lower() in ('0','false','off') or is_soft_sleep_companion(friend):
        return {
            'state':'awake',
            'next_wake_at':None,
            'wake_until':None,
            'wake_phase':'none',
            'wake_count':0,
            'low_willingness':False,
            'wake_turns':0,
            'insomnia_turns_target':turns_target,
            'wake_started_at':None,
            'insomnia_recorded':False,
        }
    pid = friend.get('persona_id')
    current = daily_schedules.get_current(db,pid,now=now) if pid else None
    if not current or current['kind'] != 'sleep':
        return {
            'state':'awake',
            'next_wake_at':None,
            'wake_until':None,
            'wake_phase':'none',
            'wake_count':0,
            'low_willingness':False,
            'wake_turns':0,
            'insomnia_turns_target':turns_target,
            'wake_started_at':None,
            'insomnia_recorded':False,
        }
    owner = str(friend.get('owner_user_id') or current_user_id())
    sleep_start = str(current['start_at'])
    end = datetime.fromisoformat(current['end_at']).timestamp()
    wake_count_row = db.conn.execute(
        'SELECT COUNT(*) FROM wake_events WHERE user_id=? AND friend_id=? AND sleep_start=?',
        (owner, friend['id'], sleep_start),
    ).fetchone()
    wake_count = int(wake_count_row[0] or 0) if wake_count_row else 0
    low_willingness = wake_count > _low_willingness_threshold()

    row = db.conn.execute(
        'SELECT started,touched,wake_started,phase,window_turns,insomnia_at,active_wake_event_id '
        'FROM sleep_chat_wakes WHERE user_id=? AND friend_id=? AND sleep_start=?',
        (owner, friend['id'], sleep_start),
    ).fetchone()
    if not row:
        return {
            'state':'waiting_sleep',
            'next_wake_at':current['end_at'],
            'wake_until':None,
            'sleep_start':sleep_start,
            'wake_phase':'none',
            'wake_count':wake_count,
            'low_willingness':low_willingness,
            'wake_turns':0,
            'insomnia_turns_target':turns_target,
            'wake_started_at':None,
            'insomnia_recorded':False,
        }

    _started, touched, wake_started, phase, window_turns, _insomnia_at, active_evt = _wake_row_fields(row)
    fatigue_sec = _fatigue_seconds()
    idle_sec = _insomnia_idle_seconds()
    if phase == 'insomnia':
        until = min(touched + idle_sec, end)
    else:
        until = min(wake_started + fatigue_sec, end)
    is_awake = now.timestamp() < until
    if phase == 'fatigued' and now.timestamp() <= until:
        # Match touch()'s inclusive 60s fatigue boundary so status() and chat admission agree.
        is_awake = True
    insomnia_row = db.conn.execute(
        'SELECT 1 FROM sleep_insomnia_events WHERE user_id=? AND friend_id=? AND sleep_start=? LIMIT 1',
        (owner, friend['id'], sleep_start),
    ).fetchone()
    insomnia_recorded = (phase == 'insomnia') or (insomnia_row is not None)
    return {
        'state':'awake' if is_awake else 'waiting_sleep',
        'next_wake_at':current['end_at'],
        'wake_until':datetime.fromtimestamp(until,timezone.utc).isoformat() if until else None,
        'sleep_start':sleep_start,
        'wake_phase':phase if is_awake else 'none',
        'wake_count':wake_count,
        'low_willingness':low_willingness,
        'wake_turns':window_turns,
        'insomnia_turns_target':turns_target,
        'wake_started_at':datetime.fromtimestamp(wake_started,timezone.utc).isoformat() if wake_started > 0 else None,
        'insomnia_recorded':insomnia_recorded,
    }


def status(db, friend, *, now=None):
    ensure_schema(db)
    daily_schedules.ensure_schema(db)
    with db._lock:
        return _status_unlocked(db, friend, now=now)


def record_wake_event(
    db,
    friend: dict,
    *,
    user_id: str | None = None,
    trigger: str = 'chat_button',
    request_id: str = '',
    now: datetime | None = None,
) -> dict:
    """Atomically validate sleep state, create/refresh wake lease, and persist wake_events."""
    ensure_schema(db)
    daily_schedules.ensure_schema(db)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    owner = str(friend.get('owner_user_id') or current_user_id())
    uid = str(user_id or current_user_id())
    if owner != uid:
        raise PermissionError('forbidden')
    req_id = str(request_id or '').strip()[:120]
    trig = str(trigger or 'chat_button').strip()[:40] or 'chat_button'
    pid = str(friend.get('persona_id') or '').strip()

    apply_low_willingness = False
    result_payload: dict
    with db._lock, db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        if req_id:
            existing = db.conn.execute(
                'SELECT * FROM wake_events WHERE user_id=? AND request_id=? LIMIT 1',
                (uid, req_id),
            ).fetchone()
            if existing:
                return {
                    'woken': True,
                    'idempotent': True,
                    'event': dict(existing),
                    'state': _status_unlocked(db, friend, now=now),
                }
        state = _status_unlocked(db, friend, now=now)
        if state.get('state') != 'waiting_sleep' or not state.get('sleep_start'):
            return {
                'woken': False,
                'idempotent': False,
                'event': None,
                'state': state,
            }
        tz_name = _effective_friend_timezone(db, friend)
        try:
            local_str = now.astimezone(ZoneInfo(tz_name)).strftime('%Y-%m-%d %H:%M')
        except Exception:
            tz_name = 'UTC'
            local_str = now.strftime('%Y-%m-%d %H:%M')
        event_id = 'we_' + uuid.uuid4().hex[:20]
        reply_status = 'call_active' if trig == 'call' else 'pending'
        created_at = now.isoformat()
        now_ts = now.timestamp()
        # Preserve the initial started timestamp for the same sleep interval, reset the fatigue window.
        db.conn.execute(
            'INSERT INTO sleep_chat_wakes('
            'user_id,friend_id,sleep_start,started,touched,wake_started,phase,window_turns,insomnia_at,active_wake_event_id'
            ') VALUES(?,?,?,?,?,?,?,?,?,?) '
            'ON CONFLICT(user_id,friend_id,sleep_start) DO UPDATE SET '
            'touched=excluded.touched,'
            'wake_started=excluded.wake_started,'
            'phase=excluded.phase,'
            'window_turns=0,'
            'insomnia_at=0,'
            'active_wake_event_id=excluded.active_wake_event_id',
            (owner, friend['id'], state['sleep_start'], now_ts, now_ts, now_ts, 'fatigued', 0, 0, event_id),
        )
        db.conn.execute(
            'INSERT INTO wake_events(id,user_id,persona_id,friend_id,created_at,timezone,local_time,sleep_start,trigger,request_id,reply_message_id,reply_status) '
            'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (event_id, uid, pid, friend['id'], created_at, tz_name, local_str, state['sleep_start'], trig, req_id, '', reply_status),
        )
        event_row = db.conn.execute('SELECT * FROM wake_events WHERE id=?', (event_id,)).fetchone()
        new_state = _status_unlocked(db, friend, now=now)
        apply_low_willingness = bool(new_state.get('low_willingness'))
        result_payload = {
            'woken': True,
            'idempotent': False,
            'event': dict(event_row),
            'state': new_state,
        }
    if apply_low_willingness:
        _apply_low_willingness_emotion(db, friend, uid, now)
    return result_payload


def get_wake_event(db, event_id: str, *, user_id: str) -> dict | None:
    ensure_schema(db)
    with db._lock:
        row = db.conn.execute(
            'SELECT * FROM wake_events WHERE id=? AND user_id=? LIMIT 1',
            (str(event_id or ''), str(user_id or '')),
        ).fetchone()
    return dict(row) if row else None


def update_wake_event_reply(db, event_id: str, *, reply_status: str, reply_message_id: str = '') -> dict | None:
    ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute(
            'UPDATE wake_events SET reply_status=?, reply_message_id=? WHERE id=?',
            (str(reply_status), str(reply_message_id or ''), str(event_id)),
        )
        row = db.conn.execute('SELECT * FROM wake_events WHERE id=? LIMIT 1', (str(event_id),)).fetchone()
    return dict(row) if row else None


def wake_prompt_context(
    db,
    friend: dict,
    *,
    user_id: str | None = None,
    now: datetime | None = None,
    active_event_id: str | None = None,
    is_first_reply: bool | None = None,
) -> dict | None:
    """Compute [Wake event] prompt context ONLY when penpal was woken during sleep."""
    if db is None or not isinstance(friend, dict) or not friend.get('id'):
        return None
    ensure_schema(db)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    uid = str(user_id or friend.get('owner_user_id') or current_user_id())
    pid = str(friend.get('persona_id') or '').strip()

    state = status(db, friend, now=now)
    sleep_start = str(state.get('sleep_start') or '')
    if not active_event_id:
        # Naturally awake or still asleep: do not inject wake-event grumpiness.
        if not sleep_start or state.get('state') != 'awake':
            return None

    window_cutoff = (now - timedelta(hours=_recent_wake_window_hours())).isoformat()
    with db._lock:
        if pid:
            rows = db.conn.execute(
                'SELECT * FROM wake_events WHERE user_id=? AND (persona_id=? OR friend_id=?) '
                'ORDER BY created_at ASC, rowid ASC',
                (uid, pid, friend['id']),
            ).fetchall()
        else:
            rows = db.conn.execute(
                'SELECT * FROM wake_events WHERE user_id=? AND friend_id=? '
                'ORDER BY created_at ASC, rowid ASC',
                (uid, friend['id']),
            ).fetchall()
    events = [dict(r) for r in rows]
    if not events:
        return None

    target = None
    if active_event_id:
        target = next((e for e in events if e['id'] == active_event_id), None)
    if target is None:
        matching_sleep = [e for e in events if sleep_start and e.get('sleep_start') == sleep_start]
        if not matching_sleep:
            return None
        target = matching_sleep[-1]

    target_sleep_start = str(target.get('sleep_start') or sleep_start)
    current_sleep_count = sum(1 for e in events if e.get('sleep_start') == target_sleep_start)
    recent_events = [
        e for e in events
        if str(e.get('created_at') or '') >= window_cutoff or e.get('sleep_start') == target_sleep_start
    ]
    recent_count = max(current_sleep_count, len(recent_events))

    target_idx = next((i for i, e in enumerate(events) if e['id'] == target['id']), len(events) - 1)
    previous_event = events[target_idx - 1] if target_idx > 0 else None
    previous_local_time = str(previous_event.get('local_time') or '') if previous_event else '无'

    if is_first_reply is None:
        first_flag = str(target.get('reply_status') or '') in ('pending', 'failed', 'call_active')
    else:
        first_flag = bool(is_first_reply)

    insomnia_local_time = ''
    with db._lock:
        ins_row = db.conn.execute(
            'SELECT local_time FROM sleep_insomnia_events WHERE user_id=? AND friend_id=? AND sleep_start=? ORDER BY created_at DESC LIMIT 1',
            (uid, friend['id'], target_sleep_start),
        ).fetchone()
        if ins_row:
            insomnia_local_time = str(ins_row['local_time'] or '')

    return {
        'event_id': target['id'],
        'timezone': str(target.get('timezone') or 'UTC'),
        'local_time': str(target.get('local_time') or ''),
        'sleep_start': target_sleep_start,
        'current_sleep_count': current_sleep_count,
        'recent_count': recent_count,
        'previous_wake_local_time': previous_local_time,
        'is_first_reply': first_flag,
        'trigger': str(target.get('trigger') or 'chat_button'),
        'wake_phase': str(state.get('wake_phase') or 'none'),
        'wake_turns': int(state.get('wake_turns') or 0),
        'low_willingness': bool(state.get('low_willingness')),
        'insomnia_recorded': bool(state.get('insomnia_recorded') or insomnia_local_time),
        'insomnia_local_time': insomnia_local_time,
    }


def wake(db,friend,*,now=None,trigger='chat_button',request_id=''):
    now=now or datetime.now(timezone.utc)
    owner=str(friend.get('owner_user_id') or current_user_id())
    res=record_wake_event(db,friend,user_id=owner,trigger=trigger,request_id=request_id,now=now)
    return res['state']


def touch(db,friend,*,now=None,count_turn:bool=True):
    ensure_schema(db)
    daily_schedules.ensure_schema(db)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_ts = now.timestamp()
    owner = str(friend.get('owner_user_id') or current_user_id())
    pid = str(friend.get('persona_id') or '').strip()
    fatigue_sec = _fatigue_seconds()
    insomnia_turns_target = _insomnia_turns()
    promoted_info: dict | None = None
    # Read state BEFORE acquiring db._lock (tests may monkeypatch sleep_chat.status,
    # and status() acquires db._lock internally).
    pre_state = status(db, friend, now=now)
    sleep_start = str(pre_state.get('sleep_start') or '')
    if not sleep_start:
        return pre_state
    if pre_state.get('state') != 'awake':
        # Allow the inclusive boundary turn at exactly wake_started + fatigue_sec to promote.
        if not (count_turn and pre_state.get('wake_started_at')):
            return pre_state
    with db._lock, db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        state = _status_unlocked(db, friend, now=now)
        sleep_start = str(state.get('sleep_start') or '')
        if not sleep_start:
            return state
        row = db.conn.execute(
            'SELECT started,touched,wake_started,phase,window_turns,insomnia_at,active_wake_event_id '
            'FROM sleep_chat_wakes WHERE user_id=? AND friend_id=? AND sleep_start=?',
            (owner, friend['id'], sleep_start),
        ).fetchone()
        if not row:
            return state
        _started, _touched, wake_started, phase, window_turns, _insomnia_at, active_evt = _wake_row_fields(row)
        if phase == 'insomnia':
            if state['state'] == 'awake':
                db.conn.execute(
                    'UPDATE sleep_chat_wakes SET touched=? WHERE user_id=? AND friend_id=? AND sleep_start=?',
                    (now_ts, owner, friend['id'], sleep_start),
                )
        elif phase == 'fatigued':
            # Inclusive 60s boundary allows the 5th turn at exactly wake_started + fatigue_sec.
            if now_ts <= wake_started + fatigue_sec:
                next_turns = window_turns + (1 if count_turn else 0)
                if count_turn and next_turns >= insomnia_turns_target:
                    tz_name = _effective_friend_timezone(db, friend)
                    try:
                        local_dt = now.astimezone(ZoneInfo(tz_name))
                    except Exception:
                        tz_name = 'UTC'
                        local_dt = now
                    local_str = local_dt.strftime('%Y-%m-%d %H:%M')
                    local_day_str = local_dt.strftime('%Y-%m-%d')
                    insomnia_id = 'sie_' + uuid.uuid4().hex[:20]
                    summary = f'{local_str} 连续聊满{next_turns}轮以上，彻底清醒睡不着了'
                    db.conn.execute(
                        'UPDATE sleep_chat_wakes SET touched=?, phase=?, window_turns=?, insomnia_at=? '
                        'WHERE user_id=? AND friend_id=? AND sleep_start=?',
                        (now_ts, 'insomnia', next_turns, now_ts, owner, friend['id'], sleep_start),
                    )
                    db.conn.execute(
                        'INSERT OR IGNORE INTO sleep_insomnia_events('
                        'id,user_id,persona_id,friend_id,sleep_start,wake_event_id,created_at,timezone,local_time,turns_in_window,summary'
                        ') VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                        (insomnia_id, owner, pid, friend['id'], sleep_start, active_evt, now.isoformat(), tz_name, local_str, next_turns, summary),
                    )
                    promoted_info = {
                        'uid': owner,
                        'pid': pid,
                        'sleep_start': sleep_start,
                        'wake_event_id': active_evt,
                        'insomnia_event_id': insomnia_id,
                        'tz_name': tz_name,
                        'local_str': local_str,
                        'local_day_str': local_day_str,
                        'turns': next_turns,
                    }
                else:
                    db.conn.execute(
                        'UPDATE sleep_chat_wakes SET touched=?, window_turns=? '
                        'WHERE user_id=? AND friend_id=? AND sleep_start=?',
                        (now_ts, next_turns, owner, friend['id'], sleep_start),
                    )
        final_state = _status_unlocked(db, friend, now=now)
    if promoted_info is not None:
        _record_exclusive_penpal_insomnia_life_event(db, **promoted_info, now=now)
    return final_state


def enqueue(db,friend,message):
    ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute('INSERT OR IGNORE INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',
            (message['id'],friend.get('owner_user_id') or current_user_id(),friend['id'],time.time()))


def record(db,friend,text,*,client_message_id,msg_type='text',audio_path=None,image_path='',duration_ms=0,context=None):
    if not client_message_id:
        raise ValueError('client_message_id_required')
    ensure_schema(db)
    owner=friend.get('owner_user_id') or current_user_id()
    with db._lock,db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        existing=db.conn.execute('SELECT * FROM messages WHERE friend_id=? AND client_message_id=?',(friend['id'],client_message_id)).fetchone()
        if existing:
            linked=db.conn.execute("SELECT 1 FROM messages WHERE friend_id=? AND sender='friend' AND reply_to_message_id=?",(friend['id'],existing['id'])).fetchone()
            if not linked:
                db.conn.execute('INSERT OR IGNORE INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',(existing['id'],owner,friend['id'],time.time()))
            return db._row_to_dict(existing,'messages')
        mid=uuid.uuid4().hex
        db.conn.execute("INSERT INTO messages(id,friend_id,sender,transcript,msg_type,audio_path,image_path,duration_ms,context,client_message_id,is_read,created_at) VALUES(?,?,'user',?,?,?,?,?,?,?,1,?)",
            (mid,friend['id'],text,msg_type,audio_path,image_path,duration_ms,context,client_message_id,datetime.now(timezone.utc).isoformat()))
        db.conn.execute('INSERT INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',(mid,owner,friend['id'],time.time()))
        db.conn.execute('UPDATE friends SET last_interaction_at=? WHERE id=?',(datetime.now(timezone.utc).isoformat(),friend['id']))
        from app.v2.social import closeness_level
        turns=db.count_turns(friend['id'])
        db.conn.execute('UPDATE friends SET total_turns=?,closeness_level=? WHERE id=?',(turns,closeness_level(turns),friend['id']))
        return db._row_to_dict(db.conn.execute('SELECT * FROM messages WHERE id=?',(mid,)).fetchone(),'messages')


def claim(db,friend):
    ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        row=db.conn.execute("SELECT * FROM sleep_chat_batches WHERE friend_id=? AND state<>'done' ORDER BY created LIMIT 1",(friend['id'],)).fetchone()
        if row:
            if row['lease_until']>time.time():return None
            batch=dict(row)
        else:
            ids=[r[0] for r in db.conn.execute("SELECT message_id FROM sleep_chat_queue WHERE friend_id=? AND batch_id='' ORDER BY created,message_id LIMIT 20",(friend['id'],))]
            if not ids:return None
            batch={'id':'sb_'+uuid.uuid4().hex,'user_id':friend.get('owner_user_id') or current_user_id(),'friend_id':friend['id'],'message_ids':json.dumps(ids),'reply_text':'','generation':''}
            db.conn.execute('INSERT INTO sleep_chat_batches(id,user_id,friend_id,message_ids,created) VALUES(?,?,?,?,?)',
                (batch['id'],batch['user_id'],batch['friend_id'],batch['message_ids'],time.time()))
            db.conn.executemany('UPDATE sleep_chat_queue SET batch_id=? WHERE message_id=?',[(batch['id'],mid) for mid in ids])
        db.conn.execute("UPDATE sleep_chat_batches SET state='processing',lease_until=? WHERE id=?",(time.time()+300,batch['id']))
        batch['message_ids']=json.loads(batch['message_ids'])
        return batch


def release(db,bid):
    with db._lock,db.conn:
        db.conn.execute("UPDATE sleep_chat_batches SET state='pending',lease_until=0 WHERE id=? AND state<>'done'",(bid,))


def complete(db,bid):
    with db._lock,db.conn:
        db.conn.execute("UPDATE sleep_chat_batches SET state='done',lease_until=0,reply_text='',generation='' WHERE id=?",(bid,))


def pending(db,friend):
    ensure_schema(db)
    with db._lock:
        return bool(db.conn.execute("SELECT 1 FROM sleep_chat_queue q LEFT JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.friend_id=? AND (q.batch_id='' OR b.state<>'done') LIMIT 1",(friend['id'],)).fetchone())


async def drain(chat,friend,*,admitted=False):
    """One admitted batch; persisted reply linkage repairs post-delivery crashes."""
    db=chat.db
    if not admitted and status(db,friend)['state']=='waiting_sleep':return []
    batch=await asyncio.to_thread(claim,db,friend)
    if not batch:return []
    try:
        messages=[await asyncio.to_thread(db.get_message,mid) for mid in batch['message_ids']]
        messages=[m for m in messages if m]
        if not messages:
            await asyncio.to_thread(complete,db,batch['id']);return []
        anchor=messages[-1]
        friend=await asyncio.to_thread(db.get_friend,friend['id'])
        existing=await asyncio.to_thread(db.get_message_by_client_id,friend['id'],'sleep-reply:'+batch['id'])
        replies=[existing] if existing else []
        if not replies:
            text='\n'.join(m.get('transcript','') for m in messages)
            with db._lock:
                rows=db.conn.execute("SELECT * FROM messages WHERE friend_id=? AND msg_type NOT IN ('ad','call_summary') AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 30",(friend['id'],messages[0]['id'])).fetchall()
                history=[db._row_to_dict(row,'messages') for row in reversed(rows)]
            reply=batch['reply_text']
            from app.v2.chat_service import _GeneratedReply
            if reply and batch.get('generation'):
                from app.v3.quality_engine import GenerationResult
                payload=json.loads(batch['generation'])
                reply=_GeneratedReply(reply,result=GenerationResult(**payload['result']),context=payload['context'])
            if not reply:
                reviews=await asyncio.to_thread(db.pick_review_expressions,2)
                referral=await chat._maybe_refer(friend)
                images=[m for m in messages if m.get('image_path')]
                if images:
                    reply=await chat._llm_reply_with_image(friend,text,history,reviews,[m['image_path'] for m in images])
                else:
                    reply=await chat._llm_reply(friend,text,history,reviews)
                if referral:
                    from app.v2.social import referral_line
                    combined=f"{reply} {referral_line(friend,referral['name'])}".strip()
                    reply=_GeneratedReply(combined,result=reply.result,context=reply.context) if isinstance(reply,_GeneratedReply) else combined
                    await chat._notify_referral(friend,referral)
                with db._lock,db.conn:
                    from dataclasses import asdict
                    generation=json.dumps({'result':asdict(reply.result),'context':{k:reply.context[k] for k in ('persona','persona_id','user_id') if k in reply.context}},default=str,ensure_ascii=False) if isinstance(reply,_GeneratedReply) else ''
                    db.conn.execute('UPDATE sleep_chat_batches SET reply_text=?,generation=? WHERE id=?',(str(reply),generation,batch['id']))
            from app.v2.chat_service import split_emotion
            kwargs={'generation':reply} if isinstance(reply,_GeneratedReply) else {}
            message=await chat.store_friend_voice(friend,*split_emotion(reply),reply_to=anchor['id'],delivery_key='sleep-reply:'+batch['id'],**kwargs)
            await asyncio.to_thread(chat._commit_delivered_reply,reply,message)
            replies=[message]
        # Claim noncritical post-delivery work once. Message progression itself
        # is already transactional at record time, never repeated on recovery.
        with db._lock,db.conn:
            hooks=db.conn.execute('UPDATE sleep_chat_batches SET hooks_done=1 WHERE id=? AND hooks_done=0',(batch['id'],)).rowcount
        if hooks:
            chat._schedule_memory(friend['id'])
            for message in messages:
                chat.spawn_bg(chat._expression_mastery_worker(message.get('transcript','')))
                if os.getenv('SE_CHAT_AUTO_SUGGESTIONS','0').lower() in ('1','true','yes'):
                    from app.v2.chat_service import _language_of
                    chat.spawn_bg(chat._suggestion_worker(message['id'],friend,message.get('transcript',''),_language_of(friend)))
            try:
                await chat._maybe_ad_message(friend,'\n'.join(m.get('transcript','') for m in messages))
            except Exception:log.exception('sleep batch ad skipped')
        await asyncio.to_thread(complete,db,batch['id'])
        return replies
    except BaseException:
        await asyncio.to_thread(release,db,batch['id'])
        raise


def replies_for(db,friend,message_id):
    with db._lock:
        row=db.conn.execute('SELECT b.message_ids FROM sleep_chat_queue q JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.message_id=?',(message_id,)).fetchone()
        anchor=json.loads(row[0])[-1] if row else message_id
        rows=db.conn.execute("SELECT * FROM messages WHERE friend_id=? AND sender='friend' AND reply_to_message_id=? ORDER BY rowid",(friend['id'],anchor)).fetchall()
        return [db._row_to_dict(r,'messages') for r in rows]


async def run_worker(services):
    ensure_schema(services.db)
    cursor=''
    while True:
        try:
            with services.db._lock:
                rows=services.db.conn.execute("SELECT DISTINCT q.user_id,q.friend_id FROM sleep_chat_queue q JOIN friends f ON f.id=q.friend_id AND f.owner_user_id=q.user_id LEFT JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.friend_id>? AND (q.batch_id='' OR b.state<>'done') ORDER BY q.friend_id LIMIT 100",(cursor,)).fetchall()
                cursor=rows[-1]['friend_id'] if rows else ''
            for row in rows:
                token=set_current_user(row['user_id'])
                try:
                    friend=await asyncio.to_thread(services.db.get_friend,row['friend_id'])
                    if friend and status(services.db,friend)['state']=='awake':
                        from app.v3 import teen
                        teen.enforce(services.db,row['user_id'],feature='chat')
                        async with services.chat.foreground_turn(row['user_id'],row['friend_id']):
                            await drain(services.chat,friend)
                except asyncio.CancelledError:raise
                except Exception:
                    log.exception('sleep batch will retry')
                finally:reset_current_user(token)
        except asyncio.CancelledError:raise
        except Exception:log.exception('sleep worker tick failed')
        await asyncio.sleep(10)
