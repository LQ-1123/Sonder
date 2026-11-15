"""System replies share the existing social notification and push outbox."""
from __future__ import annotations

import json
from datetime import datetime, timezone


def create(conn, user_id: str, *, key: str, title: str, message: str, reference: str = "") -> None:
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn.execute("INSERT OR IGNORE INTO social_events "
                 "(id,user_id,persona_id,event_type,payload,status,is_read,dedupe_key,scheduled_at,created_at,processed_at) "
                 "VALUES (?,?, 'system','system',?,'accepted',0,?,?,?,?)",
                 ("system:" + key, user_id, json.dumps({"title": title[:120], "message": message[:1000], "reference": reference[:200]}, ensure_ascii=False),
                  "system:" + key, now, now, now))


def send(db, user_id: str, *, key: str, title: str, message: str, reference: str = "") -> None:
    from app.v3.account_deletion import is_deleted
    if is_deleted(db, user_id):
        return
    with db._lock, db.conn:
        create(db.conn, user_id, key=key, title=title, message=message, reference=reference)
    from app.v3 import wakeups
    wakeups.notify([user_id])
