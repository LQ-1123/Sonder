"""Shared atomic request decisions for V2 friends and V3 social notifications."""
from datetime import datetime, timezone
import json
import uuid


def sync_events(db, user_id: str, persona_id: str, status: str, *, remove=False) -> None:
    """Called under the DB transaction; consume every copy of this request."""
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    clause = "" if remove else " AND status='pending'"
    changed = db.conn.execute(
        "UPDATE social_events SET status=?,is_read=1,processed_at=COALESCE(processed_at,?)"
        " WHERE user_id=? AND persona_id=? AND event_type='friend_request'" + clause,
        (status, now, user_id, persona_id),
    ).rowcount
    if db.conn.execute("SELECT 1 FROM sqlite_master WHERE name='client_events'").fetchone():
        db.conn.execute(
            "UPDATE client_events SET is_read=1,push_status='suppressed' WHERE user_id=?"
            " AND id IN (SELECT 'social:'||id FROM social_events WHERE user_id=?"
            " AND persona_id=? AND event_type='friend_request' AND status<>'pending')",
            (user_id, user_id, persona_id),
        )
        if changed:
            # Refresh all connected clients without sending another push/banner.
            db.conn.execute(
                "INSERT INTO client_events (id,user_id,type,payload,created_at,is_read,push_status)"
                " VALUES (?,?,?,?,?,1,'suppressed')",
                ("friendship:" + uuid.uuid4().hex, user_id,
                 "friend_removed" if remove else "request_" + status,
                 json.dumps({"persona_id": persona_id, "status": status}), now),
            )


def decide_friend(db, user_id: str, friend_id: str, *, accept: bool) -> dict | None:
    """First terminal decision wins, including calls referring to a deleted row."""
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS legacy_friend_decisions (user_id TEXT NOT NULL, friend_id TEXT NOT NULL, "
                        "persona_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, PRIMARY KEY(user_id,friend_id))")
        has_v3 = db.conn.execute("SELECT 1 FROM sqlite_master WHERE name='friendships'").fetchone()
        relation = db.conn.execute(
            "SELECT * FROM friendships WHERE user_id=? AND friend_id=?", (user_id, friend_id)
        ).fetchone() if has_v3 else None
        friend = db.conn.execute(
            "SELECT * FROM friends WHERE id=? AND owner_user_id=?", (friend_id, user_id)
        ).fetchone()
        legacy = db.conn.execute("SELECT * FROM legacy_friend_decisions WHERE user_id=? AND friend_id=?", (user_id, friend_id)).fetchone()
        if not relation and not friend and not legacy:
            return None
        previous = str(relation["status"]) if relation else str(legacy["status"]) if legacy else ("accepted" if friend["status"] == "active" else "pending")
        status = previous if previous in ("accepted", "declined") else ("accepted" if accept else "declined")
        # Removed friends must never be recreated by replaying an old notification.
        if status == "accepted" and not friend:
            status = "declined"
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        if relation:
            db.conn.execute("UPDATE friendships SET status=?,updated_at=? WHERE id=?", (status, now, relation["id"]))
            sync_events(db, user_id, str(relation["persona_id"]), status)
        else:
            persona_id = str(dict(friend or legacy).get("persona_id") or "")
            db.conn.execute("INSERT INTO legacy_friend_decisions VALUES (?,?,?,?) ON CONFLICT(user_id,friend_id) DO UPDATE SET status=excluded.status",
                            (user_id, friend_id, persona_id, status))
            if persona_id and has_v3:
                sync_events(db, user_id, persona_id, status)
        if status == "accepted":
            db.conn.execute("UPDATE friends SET status='active' WHERE id=?", (friend_id,))
        elif friend:
            db.conn.execute("UPDATE friends SET referred_by_friend_id=NULL WHERE referred_by_friend_id=?", (friend_id,))
            db.conn.execute("DELETE FROM friends WHERE id=?", (friend_id,))
        return {"status": status, "friend_id": friend_id if status == "accepted" else ""}
