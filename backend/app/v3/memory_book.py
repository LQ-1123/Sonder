"""Sonder v2 Stage 1 · F4 记忆本「TA 眼里的你」按条管理与防回写引擎。

核心设计：
1. 每条记忆有稳定 ``id``、``category``、可选单槽位 ``slot_key``、``source``（auto / user）与 ``user_edited`` 标记；
2. 删除后写入 ``user_memory_tombstones``：**绝不保存被删原文**，仅保存不可逆规范化 SHA-256 哈希
   （``content_hash`` + 跨分类 ``text_hash``）及 ``message_cutoff`` / ``deleted_at`` 栅栏；
3. 删除/修改同步清理所有副本：``user_profiles.fact_sheet``、``friends.shared_episodes``、
   ``friends.open_loops``、``admin_memory_projections``、``character_facts``/``character_life_threads``、
   以及 ``background_jobs`` 里待发送的 followup；
4. 后台 ``MemoryManager.after_turn`` 写回前统一经过 :func:`ingest_extraction`：
   - 命中永久墓碑（精确哈希或去日期跨分类文本哈希）的条目直接丢弃；
   - 在途并发栅栏：提炼开始早于删除/修改时刻或 ``max_msg_rowid <= message_cutoff`` 的旧批次无法写回被删槽位/分类；
   - 用户手动修改（``user_edited=1``）的条目与单槽字段不被自动提炼覆盖。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sqlite3
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.logging_utils import get_logger
from app.v3 import memory_projection
from app.v3.calls import require_user
from app.v3.identity import reset_current_user, set_current_user

log = get_logger(__name__)

router = APIRouter(prefix="/api/v3/memories", tags=["memories"])

DDL = """
CREATE TABLE IF NOT EXISTS user_memory_items (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    category TEXT NOT NULL,
    slot_key TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    follow_up_after TEXT NOT NULL DEFAULT '',
    loop_status TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'auto',
    user_edited INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    source_message_rowid INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_umi_owner ON user_memory_items(user_id, friend_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_umi_hash ON user_memory_items(user_id, friend_id, content_hash);

CREATE TABLE IF NOT EXISTS user_memory_tombstones (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    category TEXT NOT NULL,
    slot_key TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    message_cutoff INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_umt_owner ON user_memory_tombstones(user_id, friend_id, text_hash);
CREATE INDEX IF NOT EXISTS idx_umt_slot ON user_memory_tombstones(user_id, friend_id, slot_key);
"""

VALID_CATEGORIES = frozenset({"profile", "interest", "weakness", "recent_event", "episode", "open_loop"})
PROFILE_SLOTS = frozenset({"profile:nickname", "profile:city", "profile:major_or_job", "profile:routine"})
_DATE_PREFIX_RE = re.compile(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s*[:：\-—]?\s*")
_NON_WORD_RE = re.compile(r"[\s\W_]+", re.UNICODE)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def is_sqlite_db(db: Any) -> bool:
    return db is not None and getattr(db, "_conn", None) is not None


def ensure_schema(db: Any) -> None:
    if not is_sqlite_db(db):
        return
    if getattr(db, "_memory_book_schema_ready", False):
        return
    with db._lock, db.conn:
        db.conn.executescript(DDL)
    db._memory_book_schema_ready = True


def normalize_text(text: str) -> str:
    """规范化文本用于脱敏哈希比较（去首部日期前缀、NFKC、小写、去标点与多余空白）。"""
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    raw = _DATE_PREFIX_RE.sub("", raw).strip()
    compact = _NON_WORD_RE.sub("", raw.casefold())
    return compact or raw.casefold()


def text_hash(text: str) -> str:
    norm = normalize_text(text)
    return hashlib.sha256(f"mb:txt:v1:{norm}".encode("utf-8")).hexdigest()


def content_hash(category: str, slot_key: str, text: str) -> str:
    norm = normalize_text(text)
    return hashlib.sha256(f"mb:item:v1:{category}|{slot_key}|{norm}".encode("utf-8")).hexdigest()


def _max_message_rowid(db: Any, friend_id: str) -> int:
    if not is_sqlite_db(db) or not friend_id:
        return 0
    try:
        row = db.conn.execute(
            "SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE friend_id=?",
            (friend_id,),
        ).fetchone()
        return int(row[0] or 0) if row else 0
    except sqlite3.Error:
        return 0


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (name,),
    ).fetchone() is not None


def resolve_friend_for_user(db: Any, user_id: str, friend_id: str = "") -> dict[str, Any]:
    """校验并返回归属当前用户的笔友/好友；越权或不存在抛 KeyError。"""
    if not is_sqlite_db(db) or not user_id:
        raise KeyError("friend_not_found")
    ensure_schema(db)
    with db._lock:
        if friend_id:
            row = db.conn.execute(
                "SELECT * FROM friends WHERE id=? AND owner_user_id=?",
                (friend_id, user_id),
            ).fetchone()
            if row is None:
                raise KeyError(friend_id)
            return db._row_to_dict(row, "friends")

        # 优先取已锁定笔友
        if _table_exists(db.conn, "user_penpals"):
            p = db.conn.execute(
                "SELECT friend_id FROM user_penpals WHERE user_id=?",
                (user_id,),
            ).fetchone()
            if p is not None:
                row = db.conn.execute(
                    "SELECT * FROM friends WHERE id=? AND owner_user_id=?",
                    (p["friend_id"], user_id),
                ).fetchone()
                if row is not None:
                    return db._row_to_dict(row, "friends")

        row = db.conn.execute(
            "SELECT * FROM friends WHERE owner_user_id=? AND status='active' "
            "ORDER BY last_interaction_at DESC, created_at DESC LIMIT 1",
            (user_id,),
        ).fetchone()
        if row is None:
            raise KeyError("no_penpal")
        return db._row_to_dict(row, "friends")


def _insert_item_row(
    conn: sqlite3.Connection,
    *,
    user_id: str,
    friend_id: str,
    category: str,
    slot_key: str,
    content: str,
    source: str,
    user_edited: int,
    follow_up_after: str = "",
    loop_status: str = "",
    source_message_rowid: int = 0,
    now_iso: str = "",
) -> dict[str, Any]:
    now = now_iso or _now_iso()
    item_id = f"mem_{uuid.uuid4().hex[:16]}"
    c_hash = content_hash(category, slot_key, content)
    t_hash = text_hash(content)
    conn.execute(
        """
        INSERT INTO user_memory_items(
            id, user_id, friend_id, category, slot_key, content,
            follow_up_after, loop_status, source, user_edited,
            content_hash, text_hash, source_message_rowid, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            item_id, user_id, friend_id, category, slot_key, content,
            follow_up_after, loop_status, source, int(user_edited),
            c_hash, t_hash, int(source_message_rowid), now, now,
        ),
    )
    return {
        "id": item_id,
        "user_id": user_id,
        "friend_id": friend_id,
        "category": category,
        "slot_key": slot_key,
        "content": content,
        "follow_up_after": follow_up_after,
        "loop_status": loop_status,
        "source": source,
        "user_edited": bool(user_edited),
        "created_at": now,
        "updated_at": now,
    }


def _row_public(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
    d = dict(row)
    return {
        "id": str(d["id"]),
        "friend_id": str(d["friend_id"]),
        "category": str(d["category"]),
        "slot_key": str(d.get("slot_key") or ""),
        "content": str(d["content"]),
        "follow_up_after": str(d.get("follow_up_after") or ""),
        "loop_status": str(d.get("loop_status") or ""),
        "source": str(d.get("source") or "auto"),
        "user_edited": bool(d.get("user_edited")),
        "created_at": str(d.get("created_at") or ""),
        "updated_at": str(d.get("updated_at") or ""),
    }


def hydrate_if_empty(db: Any, user_id: str, friend: dict[str, Any]) -> None:
    """若记忆本和墓碑均为空，非破坏性地从现有 fact_sheet/episodes/loops 初始化一次按条视图。"""
    if not is_sqlite_db(db):
        return
    ensure_schema(db)
    friend_id = str(friend.get("id") or "")
    if not friend_id:
        return
    with db._lock:
        has_items = db.conn.execute(
            "SELECT 1 FROM user_memory_items WHERE user_id=? AND friend_id=? LIMIT 1",
            (user_id, friend_id),
        ).fetchone()
        has_tombs = db.conn.execute(
            "SELECT 1 FROM user_memory_tombstones WHERE user_id=? AND friend_id=? LIMIT 1",
            (user_id, friend_id),
        ).fetchone()
        if has_items or has_tombs:
            return

        tok = set_current_user(user_id)
        try:
            profile = db.get_profile() or {}
        finally:
            reset_current_user(tok)

        fact = profile.get("fact_sheet") if isinstance(profile.get("fact_sheet"), dict) else {}
        f_profile = fact.get("profile") if isinstance(fact.get("profile"), dict) else {}
        now_iso = _now_iso()
        cutoff = _max_message_rowid(db, friend_id)

        with db.conn:
            for key in ("nickname", "city", "major_or_job", "routine"):
                val = str(f_profile.get(key) or "").strip()
                if not val or (key == "nickname" and val.lower() in {"traveler", "user", "我"}):
                    continue
                _insert_item_row(
                    db.conn,
                    user_id=user_id,
                    friend_id=friend_id,
                    category="profile",
                    slot_key=f"profile:{key}",
                    content=val[:200],
                    source="auto",
                    user_edited=0,
                    source_message_rowid=cutoff,
                    now_iso=now_iso,
                )
            for interest in (fact.get("interests") or []):
                val = str(interest or "").strip()
                if val:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="interest",
                        slot_key="",
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=cutoff,
                        now_iso=now_iso,
                    )
            lang_prof = fact.get("language_profile") if isinstance(fact.get("language_profile"), dict) else {}
            for weak in (lang_prof.get("weaknesses") or []):
                val = str(weak or "").strip()
                if val:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="weakness",
                        slot_key="",
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=cutoff,
                        now_iso=now_iso,
                    )
            for ev in (fact.get("recent_events") or []):
                val = str(ev or "").strip()
                if val:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="recent_event",
                        slot_key="",
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=cutoff,
                        now_iso=now_iso,
                    )
            for ep in (friend.get("shared_episodes") or []):
                val = str(ep or "").strip()
                if val:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="episode",
                        slot_key="",
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=cutoff,
                        now_iso=now_iso,
                    )
            for lp in (friend.get("open_loops") or []):
                if not isinstance(lp, dict):
                    continue
                val = str(lp.get("event") or "").strip()
                if val:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="open_loop",
                        slot_key="",
                        content=val[:200],
                        follow_up_after=str(lp.get("follow_up_after") or ""),
                        loop_status=str(lp.get("status") or "pending"),
                        source="auto",
                        user_edited=0,
                        source_message_rowid=cutoff,
                        now_iso=now_iso,
                    )


def sync_projected_copies(db: Any, user_id: str, friend_id: str) -> dict[str, Any]:
    """把当前有效的 user_memory_items 同步投影到 fact_sheet / shared_episodes / open_loops。"""
    if not is_sqlite_db(db):
        return {}
    ensure_schema(db)
    with db._lock:
        rows = [
            dict(r)
            for r in db.conn.execute(
                "SELECT * FROM user_memory_items WHERE user_id=? AND friend_id=? "
                "ORDER BY rowid ASC",
                (user_id, friend_id),
            ).fetchall()
        ]
        tok = set_current_user(user_id)
        try:
            profile = db.get_profile() or {}
            old_fact = profile.get("fact_sheet") if isinstance(profile.get("fact_sheet"), dict) else {}
            old_prof = old_fact.get("profile") if isinstance(old_fact.get("profile"), dict) else {}
            old_lang = old_fact.get("language_profile") if isinstance(old_fact.get("language_profile"), dict) else {}

            new_profile: dict[str, Any] = {
                "nickname": "",
                "city": "",
                "major_or_job": "",
                "routine": "",
            }
            # 保留用户资料页主动填写的扩展字段（不属记忆本范畴）
            for keep_key in ("gender", "level", "spoken_languages"):
                if old_prof.get(keep_key):
                    new_profile[keep_key] = old_prof[keep_key]

            interests: list[str] = []
            weaknesses: list[str] = []
            recent_events: list[str] = []
            episodes: list[str] = []
            loops: list[dict[str, str]] = []

            for item in rows:
                cat = item["category"]
                slot = item["slot_key"]
                text = str(item["content"] or "").strip()
                if not text:
                    continue
                if cat == "profile" and slot.startswith("profile:"):
                    field_name = slot.split(":", 1)[1]
                    if field_name in ("nickname", "city", "major_or_job", "routine"):
                        new_profile[field_name] = text[:80]
                elif cat == "interest":
                    interests.append(text[:60])
                elif cat == "weakness":
                    weaknesses.append(text[:80])
                elif cat == "recent_event":
                    recent_events.append(text[:120])
                elif cat == "episode":
                    episodes.append(text[:140])
                elif cat == "open_loop":
                    default_due = (datetime.now(timezone.utc) + timedelta(days=3)).isoformat(timespec="seconds")
                    loops.append({
                        "event": text[:120],
                        "follow_up_after": str(item.get("follow_up_after") or default_due),
                        "status": str(item.get("loop_status") or "pending"),
                    })

            new_lang: dict[str, Any] = {
                "target": str(old_lang.get("target") or "en"),
                "weaknesses": weaknesses[:6],
            }
            if old_lang.get("levels"):
                new_lang["levels"] = old_lang["levels"]

            new_fact: dict[str, Any] = {
                "profile": new_profile,
                "interests": interests[:12],
                "language_profile": new_lang,
                "recent_events": recent_events[-8:],
            }
            if old_fact.get("communication_preference"):
                new_fact["communication_preference"] = old_fact["communication_preference"]

            db.update_profile(fact_sheet=new_fact)
            try:
                updated_friend = db.update_friend(
                    friend_id,
                    shared_episodes=episodes[-8:],
                    open_loops=loops[-12:],
                )
            except KeyError:
                updated_friend = None
            return {
                "fact_sheet": new_fact,
                "shared_episodes": episodes[-8:],
                "open_loops": loops[-12:],
                "friend": updated_friend,
            }
        finally:
            reset_current_user(tok)


def _scrub_derived_copies(
    db: Any,
    *,
    user_id: str,
    friend_id: str,
    persona_id: str,
    old_text_hash: str,
    old_category: str,
) -> None:
    """清除 admin_memory_projections、character_facts/threads 与排队 followup 中的关联副本。"""
    if not is_sqlite_db(db):
        return
    try:
        memory_projection.clear_friend(db, friend_id)
    except Exception:
        log.debug("memory_projection clear skipped", exc_info=True)

    with db._lock, db.conn:
        if persona_id and _table_exists(db.conn, "character_facts"):
            rows = db.conn.execute(
                "SELECT id, value FROM character_facts WHERE persona_id=? AND user_id=?",
                (persona_id, user_id),
            ).fetchall()
            for r in rows:
                if text_hash(str(r["value"] or "")) == old_text_hash:
                    db.conn.execute("DELETE FROM character_facts WHERE id=?", (r["id"],))
        if persona_id and _table_exists(db.conn, "character_life_threads"):
            rows = db.conn.execute(
                "SELECT id, title, summary FROM character_life_threads WHERE persona_id=? AND user_id=?",
                (persona_id, user_id),
            ).fetchall()
            for r in rows:
                if (
                    text_hash(str(r["title"] or "")) == old_text_hash
                    or text_hash(str(r["summary"] or "")) == old_text_hash
                ):
                    db.conn.execute("DELETE FROM character_life_threads WHERE id=?", (r["id"],))
        if old_category == "open_loop" and _table_exists(db.conn, "background_jobs"):
            rows = db.conn.execute(
                "SELECT id, payload FROM background_jobs WHERE kind='followup' AND status IN ('queued','pending','running')",
            ).fetchall()
            for r in rows:
                try:
                    payload = json.loads(str(r["payload"] or "{}"))
                except (ValueError, TypeError):
                    continue
                if str(payload.get("user_id") or "") == user_id and str(payload.get("friend_id") or "") == friend_id:
                    if text_hash(str(payload.get("event") or "")) == old_text_hash:
                        db.conn.execute("DELETE FROM background_jobs WHERE id=?", (r["id"],))


def list_items(db: Any, user_id: str, friend_id: str = "") -> dict[str, Any]:
    ensure_schema(db)
    try:
        friend = resolve_friend_for_user(db, user_id, friend_id)
    except KeyError:
        if friend_id:
            raise
        return {"friend_id": "", "friend_name": "", "items": [], "tombstone_count": 0}

    fid = str(friend["id"])
    hydrate_if_empty(db, user_id, friend)
    with db._lock:
        rows = db.conn.execute(
            "SELECT * FROM user_memory_items WHERE user_id=? AND friend_id=? "
            "ORDER BY updated_at DESC, id DESC",
            (user_id, fid),
        ).fetchall()
        t_count = db.conn.execute(
            "SELECT COUNT(*) FROM user_memory_tombstones WHERE user_id=? AND friend_id=?",
            (user_id, fid),
        ).fetchone()[0]
    return {
        "friend_id": fid,
        "friend_name": str(friend.get("name") or ""),
        "items": [_row_public(r) for r in rows],
        "tombstone_count": int(t_count or 0),
    }


def create_item(
    db: Any,
    user_id: str,
    *,
    friend_id: str = "",
    category: str,
    content: str,
    slot_key: str = "",
    follow_up_after: str = "",
) -> dict[str, Any]:
    ensure_schema(db)
    cat = str(category or "").strip()
    if cat not in VALID_CATEGORIES:
        raise ValueError("不支持的记忆分类")
    text = " ".join(str(content or "").split()).strip()
    if not text:
        raise ValueError("记忆内容不能为空")
    if len(text) > 200:
        raise ValueError("单条记忆最多 200 个字符")

    slot = str(slot_key or "").strip()
    if cat == "profile":
        if slot and slot not in PROFILE_SLOTS:
            raise ValueError("不支持的基本情况字段")
        if not slot:
            slot = "profile:routine"
    else:
        slot = ""

    friend = resolve_friend_for_user(db, user_id, friend_id)
    fid = str(friend["id"])
    hydrate_if_empty(db, user_id, friend)

    c_hash = content_hash(cat, slot, text)
    t_hash = text_hash(text)
    now_iso = _now_iso()
    cutoff = _max_message_rowid(db, fid)

    with db._lock, db.conn:
        # 用户主动添加同内容 → 清除该精确墓碑
        db.conn.execute(
            "DELETE FROM user_memory_tombstones WHERE user_id=? AND friend_id=? AND (content_hash=? OR text_hash=?)",
            (user_id, fid, c_hash, t_hash),
        )
        if slot:
            existing = db.conn.execute(
                "SELECT id FROM user_memory_items WHERE user_id=? AND friend_id=? AND slot_key=?",
                (user_id, fid, slot),
            ).fetchone()
            if existing is not None:
                db.conn.execute(
                    """
                    UPDATE user_memory_items
                    SET content=?, source='user', user_edited=1, content_hash=?, text_hash=?,
                        updated_at=?
                    WHERE id=?
                    """,
                    (text, c_hash, t_hash, now_iso, existing["id"]),
                )
                row = db.conn.execute("SELECT * FROM user_memory_items WHERE id=?", (existing["id"],)).fetchone()
                item = _row_public(row)
            else:
                item = _insert_item_row(
                    db.conn,
                    user_id=user_id,
                    friend_id=fid,
                    category=cat,
                    slot_key=slot,
                    content=text,
                    source="user",
                    user_edited=1,
                    source_message_rowid=cutoff,
                    now_iso=now_iso,
                )
        else:
            existing = db.conn.execute(
                "SELECT id FROM user_memory_items WHERE user_id=? AND friend_id=? AND content_hash=?",
                (user_id, fid, c_hash),
            ).fetchone()
            if existing is not None:
                db.conn.execute(
                    "UPDATE user_memory_items SET content=?, source='user', user_edited=1, updated_at=? WHERE id=?",
                    (text, now_iso, existing["id"]),
                )
                row = db.conn.execute("SELECT * FROM user_memory_items WHERE id=?", (existing["id"],)).fetchone()
                item = _row_public(row)
            else:
                due = follow_up_after.strip()
                if cat == "open_loop" and not due:
                    due = (datetime.now(timezone.utc) + timedelta(days=3)).isoformat(timespec="seconds")
                item = _insert_item_row(
                    db.conn,
                    user_id=user_id,
                    friend_id=fid,
                    category=cat,
                    slot_key="",
                    content=text,
                    follow_up_after=due if cat == "open_loop" else "",
                    loop_status="pending" if cat == "open_loop" else "",
                    source="user",
                    user_edited=1,
                    source_message_rowid=cutoff,
                    now_iso=now_iso,
                )

    sync_projected_copies(db, user_id, fid)
    return {"item": item}


def update_item(
    db: Any,
    user_id: str,
    item_id: str,
    *,
    content: str,
    follow_up_after: str | None = None,
    loop_status: str | None = None,
) -> dict[str, Any]:
    ensure_schema(db)
    text = " ".join(str(content or "").split()).strip()
    if not text:
        raise ValueError("记忆内容不能为空")
    if len(text) > 200:
        raise ValueError("单条记忆最多 200 个字符")

    with db._lock:
        existing = db.conn.execute(
            "SELECT * FROM user_memory_items WHERE id=? AND user_id=?",
            (item_id, user_id),
        ).fetchone()
        if existing is None:
            raise KeyError(item_id)
        old = dict(existing)
        fid = str(old["friend_id"])
        f_row = db.conn.execute(
            "SELECT persona_id FROM friends WHERE id=? AND owner_user_id=?",
            (fid, user_id),
        ).fetchone()
        persona_id = str(f_row["persona_id"] or "") if f_row else ""

        new_c_hash = content_hash(old["category"], old["slot_key"], text)
        new_t_hash = text_hash(text)
        now_iso = _now_iso()
        cutoff = _max_message_rowid(db, fid)

        with db.conn:
            # 若内容发生变化，给旧的错误内容写入脱敏墓碑（无原文），防止自动提炼再次写回旧内容
            if new_t_hash != old["text_hash"]:
                db.conn.execute(
                    """
                    INSERT INTO user_memory_tombstones(
                        id, user_id, friend_id, category, slot_key,
                        content_hash, text_hash, message_cutoff, deleted_at
                    ) VALUES (?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        f"tmb_{uuid.uuid4().hex[:16]}",
                        user_id,
                        fid,
                        old["category"],
                        old["slot_key"],
                        old["content_hash"],
                        old["text_hash"],
                        cutoff,
                        now_iso,
                    ),
                )
            # 清除与新内容匹配的旧墓碑（用户显式改成了这个新值）
            db.conn.execute(
                "DELETE FROM user_memory_tombstones WHERE user_id=? AND friend_id=? AND (content_hash=? OR text_hash=?)",
                (user_id, fid, new_c_hash, new_t_hash),
            )
            next_due = old["follow_up_after"] if follow_up_after is None else str(follow_up_after).strip()
            next_status = old["loop_status"] if loop_status is None else str(loop_status).strip()
            db.conn.execute(
                """
                UPDATE user_memory_items
                SET content=?, follow_up_after=?, loop_status=?,
                    source='user', user_edited=1,
                    content_hash=?, text_hash=?, updated_at=?
                WHERE id=? AND user_id=?
                """,
                (text, next_due, next_status, new_c_hash, new_t_hash, now_iso, item_id, user_id),
            )
            updated = db.conn.execute("SELECT * FROM user_memory_items WHERE id=?", (item_id,)).fetchone()

    sync_projected_copies(db, user_id, fid)
    if new_t_hash != old["text_hash"]:
        _scrub_derived_copies(
            db,
            user_id=user_id,
            friend_id=fid,
            persona_id=persona_id,
            old_text_hash=str(old["text_hash"]),
            old_category=str(old["category"]),
        )
    return {"item": _row_public(updated)}


def delete_item(db: Any, user_id: str, item_id: str) -> dict[str, Any]:
    """删除单条记忆：写入无原文哈希墓碑，彻底清除主表与全部派生副本。"""
    ensure_schema(db)
    with db._lock:
        existing = db.conn.execute(
            "SELECT * FROM user_memory_items WHERE id=? AND user_id=?",
            (item_id, user_id),
        ).fetchone()
        if existing is None:
            raise KeyError(item_id)
        old = dict(existing)
        fid = str(old["friend_id"])
        f_row = db.conn.execute(
            "SELECT persona_id FROM friends WHERE id=? AND owner_user_id=?",
            (fid, user_id),
        ).fetchone()
        persona_id = str(f_row["persona_id"] or "") if f_row else ""

        now_iso = _now_iso()
        cutoff = _max_message_rowid(db, fid)

        with db.conn:
            db.conn.execute(
                """
                INSERT INTO user_memory_tombstones(
                    id, user_id, friend_id, category, slot_key,
                    content_hash, text_hash, message_cutoff, deleted_at
                ) VALUES (?,?,?,?,?,?,?,?,?)
                """,
                (
                    f"tmb_{uuid.uuid4().hex[:16]}",
                    user_id,
                    fid,
                    old["category"],
                    old["slot_key"],
                    old["content_hash"],
                    old["text_hash"],
                    cutoff,
                    now_iso,
                ),
            )
            db.conn.execute(
                "DELETE FROM user_memory_items WHERE id=? AND user_id=?",
                (item_id, user_id),
            )

    sync_projected_copies(db, user_id, fid)
    _scrub_derived_copies(
        db,
        user_id=user_id,
        friend_id=fid,
        persona_id=persona_id,
        old_text_hash=str(old["text_hash"]),
        old_category=str(old["category"]),
    )
    return {"ok": True, "deleted_id": item_id, "friend_id": fid}


def ingest_extraction(
    db: Any,
    *,
    user_id: str,
    friend_id: str,
    fact_delta: dict[str, Any],
    episodes_added: list[str],
    loops_added: list[dict[str, Any]],
    max_msg_rowid: int,
    started_at: str,
) -> dict[str, Any]:
    """过滤并落盘后台提炼结果，拦截已删除墓碑、并发在途旧提炼与用户手改条目。"""
    ensure_schema(db)
    with db._lock:
        f_row = db.conn.execute(
            "SELECT * FROM friends WHERE id=? AND owner_user_id=?",
            (friend_id, user_id),
        ).fetchone()
        if f_row is not None:
            hydrate_if_empty(db, user_id, db._row_to_dict(f_row, "friends"))

        tombstones = [
            dict(r)
            for r in db.conn.execute(
                "SELECT * FROM user_memory_tombstones WHERE user_id=? AND friend_id=?",
                (user_id, friend_id),
            ).fetchall()
        ]
        active_items = [
            dict(r)
            for r in db.conn.execute(
                "SELECT * FROM user_memory_items WHERE user_id=? AND friend_id=?",
                (user_id, friend_id),
            ).fetchall()
        ]

        tomb_content_hashes = {str(t["content_hash"]) for t in tombstones}
        tomb_text_hashes = {str(t["text_hash"]) for t in tombstones}
        edited_slots = {
            str(it["slot_key"]): it
            for it in active_items
            if int(it.get("user_edited") or 0) == 1 and str(it.get("slot_key") or "")
        }
        active_by_slot = {
            str(it["slot_key"]): it
            for it in active_items
            if str(it.get("slot_key") or "")
        }
        active_text_hashes = {str(it["text_hash"]) for it in active_items}

        def _blocked(cat: str, slot: str, text: str) -> bool:
            c_h = content_hash(cat, slot, text)
            t_h = text_hash(text)
            if c_h in tomb_content_hashes or t_h in tomb_text_hashes:
                return True
            for tomb in tombstones:
                # 在途并发栅栏：提炼读取的消息未越过删除截止线，或删除发生于本次提炼开始之后
                race_hit = (
                    (max_msg_rowid > 0 and int(tomb.get("message_cutoff") or 0) >= max_msg_rowid)
                    or (started_at and str(tomb.get("deleted_at") or "") >= started_at)
                )
                if not race_hit:
                    continue
                if slot and str(tomb.get("slot_key") or "") == slot:
                    return True
                if not slot and str(tomb.get("category") or "") == cat:
                    return True
            if slot and slot in edited_slots:
                return True
            return False

        now_iso = _now_iso()
        accepted_fact_profile: dict[str, str] = {}
        accepted_interests: list[str] = []
        accepted_weaknesses: list[str] = []
        accepted_events: list[str] = []
        accepted_episodes: list[str] = []
        accepted_loops: list[dict[str, Any]] = []

        raw_prof = fact_delta.get("profile") if isinstance(fact_delta.get("profile"), dict) else {}
        raw_lang = fact_delta.get("language_profile") if isinstance(fact_delta.get("language_profile"), dict) else {}

        with db.conn:
            for key in ("nickname", "city", "major_or_job", "routine"):
                val = str(raw_prof.get(key) or "").strip()
                if not val or (key == "nickname" and val.lower() in {"traveler", "user", "我"}):
                    continue
                slot = f"profile:{key}"
                if _blocked("profile", slot, val):
                    continue
                accepted_fact_profile[key] = val
                c_h = content_hash("profile", slot, val)
                t_h = text_hash(val)
                if slot in active_by_slot:
                    cur = active_by_slot[slot]
                    if int(cur.get("user_edited") or 0) == 0 and cur["content_hash"] != c_h:
                        db.conn.execute(
                            "UPDATE user_memory_items SET content=?, content_hash=?, text_hash=?, "
                            "source_message_rowid=?, updated_at=? WHERE id=?",
                            (val[:200], c_h, t_h, max_msg_rowid, now_iso, cur["id"]),
                        )
                else:
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category="profile",
                        slot_key=slot,
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=max_msg_rowid,
                        now_iso=now_iso,
                    )

            for cat, raw_list, bucket in (
                ("interest", fact_delta.get("interests") or [], accepted_interests),
                ("weakness", raw_lang.get("weaknesses") or [], accepted_weaknesses),
                ("recent_event", fact_delta.get("recent_events") or [], accepted_events),
                ("episode", episodes_added or [], accepted_episodes),
            ):
                for raw_val in raw_list:
                    val = str(raw_val or "").strip()
                    if not val:
                        continue
                    if _blocked(cat, "", val):
                        continue
                    bucket.append(val)
                    t_h = text_hash(val)
                    if t_h in active_text_hashes:
                        continue
                    active_text_hashes.add(t_h)
                    _insert_item_row(
                        db.conn,
                        user_id=user_id,
                        friend_id=friend_id,
                        category=cat,
                        slot_key="",
                        content=val[:200],
                        source="auto",
                        user_edited=0,
                        source_message_rowid=max_msg_rowid,
                        now_iso=now_iso,
                    )

            for raw_loop in (loops_added or []):
                if not isinstance(raw_loop, dict):
                    continue
                val = str(raw_loop.get("event") or "").strip()
                if not val:
                    continue
                if _blocked("open_loop", "", val):
                    continue
                accepted_loops.append(raw_loop)
                t_h = text_hash(val)
                if t_h in active_text_hashes:
                    continue
                active_text_hashes.add(t_h)
                _insert_item_row(
                    db.conn,
                    user_id=user_id,
                    friend_id=friend_id,
                    category="open_loop",
                    slot_key="",
                    content=val[:200],
                    follow_up_after=str(raw_loop.get("follow_up_after") or ""),
                    loop_status=str(raw_loop.get("status") or "pending"),
                    source="auto",
                    user_edited=0,
                    source_message_rowid=max_msg_rowid,
                    now_iso=now_iso,
                )

    projected = sync_projected_copies(db, user_id, friend_id)
    filtered_delta = {
        "profile": accepted_fact_profile,
        "interests": accepted_interests,
        "language_profile": {"target": str(raw_lang.get("target") or "en"), "weaknesses": accepted_weaknesses},
        "recent_events": accepted_events,
    }
    return {
        **projected,
        "filtered_fact_delta": filtered_delta,
        "filtered_episodes": accepted_episodes,
        "filtered_loops": accepted_loops,
    }


# --------------------------------------------------------------------------- #
# REST API
# --------------------------------------------------------------------------- #
class MemoryCreateBody(BaseModel):
    friend_id: str = Field(default="")
    category: str = Field(min_length=1, max_length=32)
    slot_key: str = Field(default="", max_length=40)
    content: str = Field(min_length=1, max_length=200)
    follow_up_after: str = Field(default="", max_length=64)


class MemoryUpdateBody(BaseModel):
    content: str = Field(min_length=1, max_length=200)
    follow_up_after: str | None = Field(default=None, max_length=64)
    loop_status: str | None = Field(default=None, max_length=24)


@router.get("")
async def api_list_memories(
    request: Request,
    friend_id: str = Query(default=""),
) -> dict[str, Any]:
    user_id = await require_user(request)
    try:
        return await asyncio.to_thread(list_items, request.app.state.v2.db, user_id, friend_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="笔友不存在") from None


@router.post("")
async def api_create_memory(body: MemoryCreateBody, request: Request) -> dict[str, Any]:
    user_id = await require_user(request)
    try:
        return await asyncio.to_thread(
            create_item,
            request.app.state.v2.db,
            user_id,
            friend_id=body.friend_id,
            category=body.category,
            content=body.content,
            slot_key=body.slot_key,
            follow_up_after=body.follow_up_after,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="笔友不存在") from None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


@router.patch("/{item_id}")
async def api_update_memory(item_id: str, body: MemoryUpdateBody, request: Request) -> dict[str, Any]:
    user_id = await require_user(request)
    try:
        return await asyncio.to_thread(
            update_item,
            request.app.state.v2.db,
            user_id,
            item_id,
            content=body.content,
            follow_up_after=body.follow_up_after,
            loop_status=body.loop_status,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="记忆条目不存在") from None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


@router.delete("/{item_id}")
async def api_delete_memory(item_id: str, request: Request) -> dict[str, Any]:
    user_id = await require_user(request)
    try:
        return await asyncio.to_thread(delete_item, request.app.state.v2.db, user_id, item_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="记忆条目不存在") from None
