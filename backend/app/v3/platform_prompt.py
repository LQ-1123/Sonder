"""Versioned operator-authored platform rules, separate from per-role DNA."""
from __future__ import annotations

import difflib
import sqlite3
from datetime import datetime, timezone
from typing import Any

MAX_CHARS = 1500


def _ensure(db: Any) -> None:
    db.conn.execute("CREATE TABLE IF NOT EXISTS platform_prompt_versions ("
                    "version INTEGER PRIMARY KEY, text TEXT NOT NULL, created_at TEXT NOT NULL)")


def current(db: Any) -> dict:
    if db is None:
        return {"version": 0, "text": ""}
    try:
        with db._lock:
            row = db.conn.execute("SELECT * FROM platform_prompt_versions ORDER BY version DESC LIMIT 1").fetchone()
        return dict(row) if row else {"version": 0, "text": ""}
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):
            raise
        return {"version": 0, "text": ""}


def save(db: Any, text: str, *, expected_version: int) -> dict:
    if not isinstance(text, str) or len(text.strip()) > MAX_CHARS:
        raise ValueError(f"平台规则最多 {MAX_CHARS} 字")
    with db._lock, db.conn:
        _ensure(db)
        previous = current(db)
        if int(previous["version"]) != expected_version:
            raise ValueError("平台规则版本已更新，请刷新后重试")
        version = expected_version + 1
        db.conn.execute("INSERT INTO platform_prompt_versions VALUES (?,?,?)",
                        (version, text.strip(), datetime.now(timezone.utc).isoformat()))
    return current(db)


def history(db: Any) -> list[dict]:
    try:
        with db._lock:
            return [dict(row) for row in db.conn.execute("SELECT * FROM platform_prompt_versions ORDER BY version DESC LIMIT 100")]
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):
            raise
        return []


def restore(db: Any, version: int, *, expected_version: int) -> dict:
    with db._lock:
        row = db.conn.execute("SELECT text FROM platform_prompt_versions WHERE version=?", (version,)).fetchone()
        if not row:
            raise ValueError("历史版本不存在")
        return save(db, row[0], expected_version=expected_version)


def diff(db: Any, text: str) -> str:
    if not isinstance(text, str) or len(text) > MAX_CHARS:
        raise ValueError("平台规则长度无效")
    return "\n".join(difflib.unified_diff(current(db)["text"].splitlines(), text.splitlines(),
                                          fromfile="current", tofile="draft", lineterm=""))
