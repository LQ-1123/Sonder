"""Content-free, account-level engagement evidence. All stored times are UTC."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from app.v3 import account_deletion

SHANGHAI = ZoneInfo("Asia/Shanghai")
DDL = """
CREATE TABLE IF NOT EXISTS engagement_actions (
 user_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, created_at REAL NOT NULL,
 PRIMARY KEY(user_id,kind,source_id));
CREATE INDEX IF NOT EXISTS idx_engagement_actions_time ON engagement_actions(user_id,created_at);
CREATE TABLE IF NOT EXISTS engagement_intervals (
 user_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, started_at REAL NOT NULL,
 ended_at REAL NOT NULL, voice INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id,kind,source_id));
CREATE INDEX IF NOT EXISTS idx_engagement_intervals_time ON engagement_intervals(user_id,ended_at);
CREATE TABLE IF NOT EXISTS engagement_devices (
 user_id TEXT NOT NULL, device_hash TEXT NOT NULL, platform TEXT NOT NULL,
 app_version TEXT NOT NULL, notification_permission TEXT NOT NULL, updated_at REAL NOT NULL,
 PRIMARY KEY(user_id,device_hash));
CREATE TABLE IF NOT EXISTS engagement_feed_sessions (
 user_id TEXT NOT NULL, session_id TEXT NOT NULL, last_seen REAL NOT NULL, sequence INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id,session_id));
CREATE TABLE IF NOT EXISTS engagement_profile_fields (
 user_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
 PRIMARY KEY(user_id,field));
"""


def ensure_schema(db):
    if getattr(db, "_engagement_schema_ready", False):
        return
    with db._lock, db.conn:
        db.conn.executescript(DDL)
    account_deletion.ensure_schema(db)
    db._engagement_schema_ready = True


def record_action(db, user_id, kind, source_id, *, now=None):
    if kind not in ("chat", "comment") or not source_id:
        raise ValueError("Invalid engagement evidence")
    ensure_schema(db)
    with db._lock, db.conn:
        if account_deletion.is_deleted(db, user_id):
            return False
        return bool(db.conn.execute("INSERT OR IGNORE INTO engagement_actions VALUES(?,?,?,?)",
                    (user_id, kind, str(source_id)[:200], (now or datetime.now(timezone.utc)).timestamp())).rowcount)


def record_interval(db, user_id, kind, source_id, start, end, *, voice=False):
    if kind not in ("feed", "call") or not source_id or end < start:
        raise ValueError("Invalid engagement interval")
    ensure_schema(db)
    with db._lock, db.conn:
        if account_deletion.is_deleted(db, user_id):
            return False
        return bool(db.conn.execute("INSERT OR IGNORE INTO engagement_intervals VALUES(?,?,?,?,?,?)",
                    (user_id, kind, str(source_id)[:200], start.timestamp(), end.timestamp(), int(voice))).rowcount)


def feed_tick(db, user_id, session_id, *, active, now=None):
    """Credit only server-timed visible heartbeats; long gaps never count as reading."""
    ensure_schema(db)
    moment = now or datetime.now(timezone.utc)
    today = moment.astimezone(SHANGHAI).date()
    boundary = datetime.combine(today, datetime.min.time(), SHANGHAI).timestamp()
    def qualified():
        spans = db.conn.execute("SELECT started_at,ended_at FROM engagement_intervals WHERE user_id=? AND kind='feed' AND ended_at>?",
                                (user_id, boundary)).fetchall()
        return _union_seconds([(max(boundary, r[0]), r[1]) for r in spans]) >= 30
    with db._lock, db.conn:
        if account_deletion.is_deleted(db, user_id):
            return {"qualified": False, "day": str(today)}
        row = db.conn.execute("SELECT * FROM engagement_feed_sessions WHERE user_id=? AND session_id=?",
                              (user_id, session_id)).fetchone()
        if row and 0 < moment.timestamp() - row["last_seen"] <= 20:
            # Coalesce a contiguous visit rather than persisting one row per heartbeat.
            prefix = "feed:" + hashlib.sha256(session_id.encode()).hexdigest() + ":"
            previous = db.conn.execute("SELECT source_id FROM engagement_intervals WHERE user_id=? AND kind='feed' "
                                        "AND substr(source_id,1,?)=? AND ended_at=? LIMIT 1",
                                        (user_id,len(prefix),prefix,row["last_seen"])).fetchone()
            if previous:
                db.conn.execute("UPDATE engagement_intervals SET ended_at=? WHERE user_id=? AND kind='feed' AND source_id=?",
                                (moment.timestamp(),user_id,previous[0]))
            else:
                db.conn.execute("INSERT OR IGNORE INTO engagement_intervals VALUES(?, 'feed',?,?,?,0)",
                                (user_id,prefix+str(row["last_seen"]),row["last_seen"],moment.timestamp()))
        if active:
            db.conn.execute("INSERT INTO engagement_feed_sessions VALUES(?,?,?,1) ON CONFLICT(user_id,session_id) "
                            "DO UPDATE SET last_seen=excluded.last_seen,sequence=sequence+1", (user_id, session_id, moment.timestamp()))
        else:
            db.conn.execute("DELETE FROM engagement_feed_sessions WHERE user_id=? AND session_id=?", (user_id, session_id))
        return {"qualified": qualified(), "day": str(today)}


def save_device(db, user_id, device_id, *, platform="unknown", app_version="unknown", notification_permission="unknown"):
    if platform not in ("android", "ios", "web", "unknown") or notification_permission not in ("granted", "denied", "default", "unknown"):
        raise ValueError("Invalid telemetry value")
    if not re.fullmatch(r"[A-Za-z0-9._+() -]{1,60}", app_version):
        raise ValueError("Invalid version")
    ensure_schema(db)
    digest = hashlib.sha256(str(device_id).encode()).hexdigest()
    with db._lock, db.conn:
        if account_deletion.is_deleted(db, user_id):
            return
        db.conn.execute("INSERT INTO engagement_devices VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,device_hash) "
                        "DO UPDATE SET platform=excluded.platform,app_version=excluded.app_version,"
                        "notification_permission=excluded.notification_permission,updated_at=excluded.updated_at",
                        (user_id, digest, platform, app_version, notification_permission, datetime.now(timezone.utc).timestamp()))


def save_profile_fields(db, user_id, **fields):
    """Explicit profile-form values only; never infer demographics from private memories."""
    ensure_schema(db)
    with db._lock, db.conn:
        if account_deletion.is_deleted(db, user_id):
            return
        for key, value in fields.items():
            if key in {"interests","spoken_languages"} and isinstance(value,list):
                normalized=list(dict.fromkeys(str(item)[:60] for item in value if isinstance(item,str)))[:8]
                db.conn.execute("INSERT INTO engagement_profile_fields VALUES(?,?,?,'self_reported') ON CONFLICT(user_id,field) DO UPDATE SET value=excluded.value,source=excluded.source",
                                (user_id,key,json.dumps(normalized,ensure_ascii=False)))
                continue
            if key in ("city", "major_or_job", "gender", "level") and value is not None:
                db.conn.execute("INSERT INTO engagement_profile_fields VALUES(?,?,?,'self_reported') "
                                "ON CONFLICT(user_id,field) DO UPDATE SET value=excluded.value,source=excluded.source",
                                (user_id, key, str(value)[:60]))


def profile_fields(db, user_id):
    ensure_schema(db)
    with db._lock:
        return {r["field"]: r["value"] for r in db.conn.execute("SELECT field,value FROM engagement_profile_fields WHERE user_id=?", (user_id,))}


def _union_seconds(spans):
    total = 0
    edge = float("-inf")
    for start, end in sorted(spans):
        total += max(0, end - max(edge, start))
        edge = max(edge, end)
    return round(total, 3)


def user_rollup(db, user_id, *, now=None):
    ensure_schema(db)
    today = (now or datetime.now(timezone.utc)).astimezone(SHANGHAI).date()
    first = datetime.combine(today - timedelta(days=29), datetime.min.time(), SHANGHAI).timestamp()
    last = datetime.combine(today + timedelta(days=1), datetime.min.time(), SHANGHAI).timestamp()
    with db._lock:
        actions = db.conn.execute("SELECT * FROM engagement_actions WHERE user_id=? AND created_at>=? AND created_at<?",
                                 (user_id, first, last)).fetchall()
        intervals = db.conn.execute("SELECT * FROM engagement_intervals WHERE user_id=? AND ended_at>? AND started_at<?",
                                   (user_id, first, last)).fetchall()
        devices = [dict(r) for r in db.conn.execute("SELECT platform,app_version,notification_permission,updated_at FROM engagement_devices "
                                                  "WHERE user_id=? ORDER BY updated_at DESC", (user_id,)).fetchall()]
    days = {}
    def day(date):
        return days.setdefault(str(date), {"date": str(date), "chat_turns": 0, "comments": 0, "feed": [], "call": []})
    for row in actions:
        item = day(datetime.fromtimestamp(row["created_at"], SHANGHAI).date())
        item["chat_turns" if row["kind"] == "chat" else "comments"] += 1
    for row in intervals:
        if row["kind"] == "call" and not row["voice"]:
            continue
        start, end = max(first, row["started_at"]), min(last, row["ended_at"])
        while start < end:
            date = datetime.fromtimestamp(start, SHANGHAI).date()
            boundary = datetime.combine(date + timedelta(days=1), datetime.min.time(), SHANGHAI).timestamp()
            until = min(end, boundary)
            day(date)[row["kind"]].append((start, until))
            start = until
    result = []
    for item in sorted(days.values(), key=lambda d: d["date"], reverse=True):
        item["feed_seconds"] = _union_seconds(item.pop("feed"))
        item["call_seconds"] = _union_seconds(item.pop("call"))
        item["effective"] = bool(item["chat_turns"] or item["comments"] or item["feed_seconds"] >= 30 or item["call_seconds"] >= 30)
        result.append(item)
    return {"timezone": "Asia/Shanghai", "as_of": str(today), "days": result, "devices": devices,
            "effective_days_30": sum(d["effective"] for d in result),
            "effective_days_7": sum(d["effective"] for d in result if d["date"] >= str(today - timedelta(days=6)))}
