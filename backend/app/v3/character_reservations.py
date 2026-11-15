"""Short-lived claims on speech details, never canonical character memories."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any


def _moment(value: Any = None) -> datetime:
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    value = value if isinstance(value, datetime) else datetime.now(timezone.utc)
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="seconds")


def ensure_tables(db: Any) -> None:
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS character_detail_reservations ("
                        "reservation_id TEXT NOT NULL,persona_id TEXT NOT NULL,user_id TEXT NOT NULL DEFAULT '',"
                        "key TEXT NOT NULL,value TEXT NOT NULL,scope TEXT NOT NULL,expires_at TEXT NOT NULL,"
                        "PRIMARY KEY(reservation_id,key,scope))")
        db.conn.execute("CREATE INDEX IF NOT EXISTS idx_character_reservations_live "
                        "ON character_detail_reservations(persona_id,expires_at)")


def reserve_details(db: Any, persona: dict, proposed: list, *, reservation_id: str,
                    user_id: str = "", now: Any = None) -> bool:
    from app.v3.character_memory import validate_details

    if not proposed:
        return True
    if db is None or not reservation_id:
        return False
    ensure_tables(db)
    moment = _moment(now)
    with db._lock, db.conn:
        if not db.conn.in_transaction:
            db.conn.execute("BEGIN IMMEDIATE")
        db.conn.execute("DELETE FROM character_detail_reservations WHERE expires_at<=?", (_iso(moment),))
        accepted = validate_details(db, persona, proposed, user_id=user_id, now=moment,
                                    reservation_id=reservation_id)
        if len(accepted) != len(proposed):
            return False
        existing = [dict(row) for row in db.conn.execute(
            "SELECT persona_id,user_id,key,value,scope FROM character_detail_reservations WHERE reservation_id=?",
            (reservation_id,)).fetchall()]
        if any(old["persona_id"] != str(persona.get("id") or persona.get("persona_id") or "") for old in existing):
            return False
        if any(old["key"] == item["key"] and old["scope"] == item["scope"]
               and (old["value"] != item["value"] or old["user_id"] != item["user_id"])
               for old in existing for item in accepted):
            return False
        for item in accepted:
            db.conn.execute("INSERT OR IGNORE INTO character_detail_reservations "
                            "(reservation_id,persona_id,user_id,key,value,scope,expires_at) VALUES (?,?,?,?,?,?,?)",
                            (reservation_id, item["persona_id"], item["user_id"], item["key"], item["value"],
                             item["scope"], _iso(moment + timedelta(seconds=90))))
    return True


def release_details(db: Any, reservation_id: str) -> None:
    if db is None or not reservation_id:
        return
    with db._lock, db.conn:
        db.conn.execute("DELETE FROM character_detail_reservations WHERE reservation_id=?", (reservation_id,))
