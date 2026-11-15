"""Minimal keyed email matching for active reviewed bans; never store plaintext email."""
from __future__ import annotations

import hashlib
import hmac
import os
import sqlite3
import time


def ensure(conn) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS account_email_bans (email_digest TEXT PRIMARY KEY, "
                 "case_id TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, expires_at REAL NOT NULL DEFAULT 0)")


def _keys() -> list[bytes]:
    key = os.getenv("SE_ACCOUNT_GUARD_SECRET") or os.getenv("SE_EMAIL_CODE_SECRET", "")
    keys = [key, *os.getenv("SE_ACCOUNT_GUARD_PREVIOUS_SECRETS", "").split(",")]
    return [value.strip().encode() for value in keys if len(value.strip().encode()) >= 32]


def digests(email: str) -> list[str]:
    normalized = str(email).strip().lower().encode()
    return [hmac.new(key, b"sonder-email-ban-v1\0" + normalized, hashlib.sha256).hexdigest() for key in _keys()]


def is_banned(conn, email: str) -> bool:
    values = digests(email)
    if not values:
        # A configured ban must not silently stop matching when a key is lost.
        try:
            if conn.execute("SELECT 1 FROM account_email_bans WHERE expires_at=0 OR expires_at>? LIMIT 1", (time.time(),)).fetchone():
                raise PermissionError("账号风控配置不可用，请联系管理员")
        except sqlite3.OperationalError as exc:
            if "no such table" not in str(exc):
                raise
        return False
    try:
        return conn.execute(f"SELECT 1 FROM account_email_bans WHERE email_digest IN ({','.join('?' for _ in values)}) "
                            "AND (expires_at=0 OR expires_at>?) LIMIT 1", (*values, time.time())).fetchone() is not None
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):
            raise
        return False


def ban(conn, email: str, case_id: str, *, expires_at: float = 0) -> None:
    values = digests(email)
    if not values:
        raise ValueError("封禁需要至少32字节的 SE_ACCOUNT_GUARD_SECRET 或 SE_EMAIL_CODE_SECRET")
    ensure(conn)
    conn.execute("INSERT INTO account_email_bans VALUES (?,?,?,?) ON CONFLICT(email_digest) "
                 "DO UPDATE SET case_id=excluded.case_id, expires_at=excluded.expires_at",
                 (values[0], case_id, time.time(), expires_at))


def unban(conn, email: str) -> None:
    ensure(conn)
    for value in digests(email):
        conn.execute("DELETE FROM account_email_bans WHERE email_digest=?", (value,))
