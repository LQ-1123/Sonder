"""Verified account erasure, durable receipts and SQLite fences against late writes."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sqlite3
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from app.v3 import accounts, email_codes

OWNER_COLUMNS = ("user_id", "owner_user_id", "reporter_user_id", "guardian_user_id", "minor_user_id")
RETAINED = {"account_deletions", "account_deleted_friends", "account_deleted_refs", "account_deletion_files", "account_email_bans"}
_SQL_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_ledger_export_lock=threading.RLock()


def _tables(conn) -> dict[str, set[str]]:
    return {row[0]: {column[1] for column in conn.execute(f'PRAGMA table_info("{row[0]}")')}
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if _SQL_NAME.fullmatch(row[0]) and not row[0].startswith("sqlite_")}


def ensure_schema(db: Any) -> None:
    with db._lock:
        version=db.conn.execute("PRAGMA schema_version").fetchone()[0]
        if getattr(db,"_deletion_fence_schema_version",None)==version:
            return
    from app.v3.character_reservations import ensure_tables
    from app.v3.character_memory import ensure_tables as ensure_memories
    from app.v3.quality_engine import ensure_trace_schema
    from app.v3 import latency_metrics, memory_book, penpal
    ensure_tables(db)
    ensure_memories(db)
    ensure_trace_schema(db)
    latency_metrics.ensure_schema(db)
    penpal.ensure_schema(db)
    memory_book.ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS account_deletion_challenges (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, "
                        "code_hash TEXT NOT NULL, created_at REAL NOT NULL, expires_at REAL NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, "
                        "delivered INTEGER NOT NULL DEFAULT 0, used_at REAL NOT NULL DEFAULT 0, confirmation_hash TEXT NOT NULL DEFAULT '', confirmation_expires REAL NOT NULL DEFAULT 0)")
        db.conn.execute("CREATE INDEX IF NOT EXISTS idx_deletion_challenge_owner ON account_deletion_challenges(user_id,created_at)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS account_deletions (user_id TEXT PRIMARY KEY, receipt_hash TEXT NOT NULL UNIQUE, "
                        "requested_at REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending', completed_at REAL NOT NULL DEFAULT 0, "
                        "last_error TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS account_deleted_friends (friend_id TEXT PRIMARY KEY, user_id TEXT NOT NULL)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS account_deleted_refs (kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY(kind,id))")
        db.conn.execute("CREATE TABLE IF NOT EXISTS account_deletion_files (user_id TEXT NOT NULL, relative_path TEXT NOT NULL, "
                        "PRIMARY KEY(user_id,relative_path))")
        if "next_attempt" not in {row[1] for row in db.conn.execute("PRAGMA table_info(account_deletions)")}:
            db.conn.execute("ALTER TABLE account_deletions ADD COLUMN next_attempt REAL NOT NULL DEFAULT 0")
        # Actual ownership columns only, never textual user_line example dialogue fields.
        for table, columns in _tables(db.conn).items():
            if table in RETAINED:
                continue
            direct = [column for column in OWNER_COLUMNS if column in columns]
            if table == "v3_users":
                direct.append("id")
            for action in ("INSERT", "UPDATE"):
                checks = []
                for image in (("NEW", "OLD") if action == "UPDATE" else ("NEW",)):
                    checks.extend(f'EXISTS(SELECT 1 FROM account_deletions WHERE user_id={image}."{col}")' for col in direct)
                    for col in ("friend_id", "source_friend_id", "referred_by_friend_id"):
                        if col in columns:
                            checks.append(f'EXISTS(SELECT 1 FROM account_deleted_friends WHERE friend_id={image}."{col}")')
                    if table == "friends":
                        checks.append(f'EXISTS(SELECT 1 FROM account_deleted_friends WHERE friend_id={image}.id)')
                    for col in ("post_id", "moment_id", "delivery_id"):
                        if col in columns:
                            checks.append(f'EXISTS(SELECT 1 FROM account_deleted_refs WHERE kind=\'{col}\' AND id={image}."{col}")')
                if not checks:
                    if table != "background_jobs":
                        continue
                if table == "background_jobs":
                    for image in (("NEW", "OLD") if action == "UPDATE" else ("NEW",)):
                        owner = f"CASE WHEN json_valid({image}.payload) THEN json_extract({image}.payload,'$.user_id') END"
                        friend = f"CASE WHEN json_valid({image}.payload) THEN json_extract({image}.payload,'$.friend_id') END"
                        checks.extend([f"EXISTS(SELECT 1 FROM account_deletions WHERE user_id=({owner}))",
                                       f"EXISTS(SELECT 1 FROM account_deleted_friends WHERE friend_id=({friend}))"])
                name = f"deleted_account_v2_{table}_{action.lower()}"
                db.conn.execute(f'CREATE TRIGGER IF NOT EXISTS "{name}" BEFORE {action} ON "{table}" '
                                f'WHEN {" OR ".join(checks)} BEGIN SELECT RAISE(ABORT,\'account_deleted\'); END')
        db._deletion_fence_schema_version=db.conn.execute("PRAGMA schema_version").fetchone()[0]


def is_deleted(db: Any, user_id: str) -> bool:
    try:
        with db._lock:
            return db.conn.execute("SELECT 1 FROM account_deletions WHERE user_id=?", (user_id,)).fetchone() is not None
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):
            raise
        return False


def search_scope_deleted(db: Any, scope: str) -> bool:
    if not str(scope).startswith("chat:"):
        return False
    try:
        with db._lock:
            return db.conn.execute("SELECT 1 FROM account_deletions WHERE substr(?,1,length('chat:'||user_id||':'))='chat:'||user_id||':' LIMIT 1", (scope,)).fetchone() is not None
    except sqlite3.OperationalError as exc:
        if "no such table" not in str(exc):raise
        return False


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _digest(uid: str, challenge: str, code: str) -> str:
    return hmac.new(email_codes._secret(), f"delete-account-v1\n{uid}\n{challenge}\n{code}".encode(), hashlib.sha256).hexdigest()


def request_code(db: Any, user_id: str) -> dict:
    ensure_schema(db)
    account = accounts.account_for_user(db, user_id)
    if not account or account["status"] not in ("active", "banned", "disabled") or is_deleted(db, user_id):
        raise ValueError("账号不可用")
    challenge = "delete_" + secrets.token_urlsafe(24)
    code = f"{secrets.randbelow(1000000):06d}"
    digest, now = _digest(user_id, challenge, code), time.time()
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        recent = db.conn.execute("SELECT COUNT(*),MAX(created_at) FROM account_deletion_challenges WHERE user_id=? AND created_at>?",
                                 (user_id, now - 3600)).fetchone()
        if recent[0] >= 5 or recent[1] and now - recent[1] < 60:
            raise ValueError("请求过于频繁，请稍后再试")
        db.conn.execute("INSERT INTO account_deletion_challenges(id,user_id,code_hash,created_at,expires_at) VALUES (?,?,?,?,?)",
                        (challenge, user_id, digest, now, now + 600))
    try:
        sent = accounts._send_mail(account["email"], "Sonder 注销账号验证码", f"注销验证码：{code}\n10 分钟内有效。此码仅用于注销，不会用于登录。")
    except Exception:
        sent = False
    with db._lock, db.conn:
        db.conn.execute("UPDATE account_deletion_challenges SET delivered=? WHERE id=?", (int(bool(sent)), challenge))
    if not sent:
        raise ValueError("验证码邮件发送失败，请稍后重试")
    return {"challenge_id": challenge, "expires_in": 600, "resend_after": 60}


def request_restricted_code(db:Any,email:str,ip:str)->dict:
    ensure_schema(db)
    email=accounts.validate_email(email)
    ip_digest=hmac.new(email_codes._secret(),("restricted-delete:"+ip).encode(),hashlib.sha256).hexdigest()
    now=time.time()
    with db._lock,db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS deletion_request_limits(ip_hash TEXT NOT NULL,created_at REAL NOT NULL)")
        db.conn.execute("DELETE FROM deletion_request_limits WHERE created_at<?",(now-86400,))
        count=db.conn.execute("SELECT COUNT(*) FROM deletion_request_limits WHERE ip_hash=? AND created_at>?",(ip_digest,now-3600)).fetchone()[0]
        if count>=10:raise ValueError("请求过于频繁，请稍后重试")
        db.conn.execute("INSERT INTO deletion_request_limits VALUES (?,?)",(ip_digest,now))
        row=db.conn.execute("SELECT user_id FROM v3_accounts WHERE email=? AND status IN ('banned','disabled')",(email,)).fetchone()
    if not row:
        return {"challenge_id":"delete_"+secrets.token_urlsafe(24),"expires_in":600,"resend_after":60}
    try:
        return request_code(db,row[0])
    except (ValueError,email_codes.CodeError):
        # Per-account cooldown/delivery must not reveal restricted account existence.
        return {"challenge_id":"delete_"+secrets.token_urlsafe(24),"expires_in":600,"resend_after":60}


def restricted_owner(db:Any,*,challenge_id:str="",confirmation_token:str="")->str:
    ensure_schema(db)
    with db._lock:
        if challenge_id:
            row=db.conn.execute("SELECT c.user_id FROM account_deletion_challenges c JOIN v3_accounts a ON a.user_id=c.user_id "
                                "WHERE c.id=? AND a.status IN ('banned','disabled')",(challenge_id,)).fetchone()
        else:
            row=db.conn.execute("SELECT c.user_id FROM account_deletion_challenges c JOIN v3_accounts a ON a.user_id=c.user_id "
                                "WHERE c.confirmation_hash=? AND c.confirmation_expires>? AND a.status IN ('banned','disabled')",(_hash(confirmation_token),time.time())).fetchone()
    if not row:raise ValueError("注销验证无效或已过期")
    return row[0]


def verify_code(db: Any, user_id: str, challenge_id: str, code: str) -> dict:
    ensure_schema(db)
    confirmation = secrets.token_urlsafe(32)
    error = None
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        row = db.conn.execute("SELECT * FROM account_deletion_challenges WHERE id=? AND user_id=?", (challenge_id, user_id)).fetchone()
        if row is None or not row["delivered"] or row["used_at"] or row["expires_at"] <= time.time() or row["attempts"] >= 5:
            error = "验证码无效或已过期"
        elif not hmac.compare_digest(row["code_hash"], _digest(user_id, challenge_id, str(code))):
            db.conn.execute("UPDATE account_deletion_challenges SET attempts=attempts+1 WHERE id=?", (challenge_id,))
            error = "验证码不正确"
        else:
            db.conn.execute("UPDATE account_deletion_challenges SET used_at=?,confirmation_hash=?,confirmation_expires=? WHERE id=?",
                            (time.time(), _hash(confirmation), time.time() + 300, challenge_id))
    if error:
        raise ValueError(error)
    return {"confirmation_token": confirmation, "expires_in": 300}


def _cancel_jobs(conn, uid: str, friend_ids: set[str]) -> None:
    if "background_jobs" not in _tables(conn):
        return
    for row in conn.execute("SELECT id,payload FROM background_jobs").fetchall():
        try:
            payload = json.loads(row["payload"])
        except (ValueError, TypeError):
            continue
        if isinstance(payload, dict) and (payload.get("user_id") == uid or payload.get("friend_id") in friend_ids):
            conn.execute("DELETE FROM background_jobs WHERE id=?", (row["id"],))


def confirm(db: Any, user_id: str, confirmation_token: str, *, private_call_ids: list[str] | None = None) -> dict:
    ensure_schema(db)
    receipt, now = secrets.token_urlsafe(32), time.time()
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        row = db.conn.execute("SELECT id FROM account_deletion_challenges WHERE user_id=? AND confirmation_hash=? "
                              "AND confirmation_expires>?", (user_id, _hash(confirmation_token), now)).fetchone()
        if row is None or is_deleted(db, user_id):
            raise ValueError("注销确认已失效，请重新验证邮箱")
        account = db.conn.execute("SELECT email FROM v3_accounts WHERE user_id=?", (user_id,)).fetchone()
        if not account:
            raise ValueError("账号不存在")
        # Fence all user writes only after terminal status/session changes in this transaction.
        db.conn.execute("UPDATE v3_accounts SET status='deleting',updated_at=? WHERE user_id=?", (accounts._now(), user_id))
        db.conn.execute("UPDATE v3_sessions SET revoked_at=? WHERE user_id=?", (accounts._now(), user_id))
        db.conn.execute("UPDATE v3_users SET archived_at=?,token_hash='' WHERE id=?", (accounts._now(), user_id))
        tables = _tables(db.conn)
        if "client_devices" in tables:
            db.conn.execute("DELETE FROM client_devices WHERE user_id=?", (user_id,))
        if "client_device_sessions" in tables:
            db.conn.execute("DELETE FROM client_device_sessions WHERE user_id=?", (user_id,))
        friend_ids = {r[0] for r in db.conn.execute("SELECT id FROM friends WHERE owner_user_id=?", (user_id,))}
        _cancel_jobs(db.conn, user_id, friend_ids)
        for parent, kind in (("user_posts", "post_id"), ("user_moments", "moment_id"), ("ads_deliveries", "delivery_id")):
            if parent in tables:
                db.conn.execute(f"INSERT OR IGNORE INTO account_deleted_refs SELECT ?,id,? FROM {parent} WHERE user_id=?", (kind, user_id, user_id))
        # Clear back-references before the ownership fence makes updates impossible.
        if friend_ids:
            marks = ",".join("?" for _ in friend_ids)
            db.conn.execute(f"UPDATE friends SET referred_by_friend_id=NULL WHERE referred_by_friend_id IN ({marks})", tuple(friend_ids))
        if "v3_age_verifications" in tables and "guardian_user_id" in tables["v3_age_verifications"]:
            db.conn.execute("UPDATE v3_age_verifications SET guardian_user_id='' WHERE guardian_user_id=?", (user_id,))
        db.conn.executemany("INSERT OR IGNORE INTO account_deleted_friends VALUES (?,?)", [(fid, user_id) for fid in friend_ids])
        if "media_assets" in tables:
            for asset in db.conn.execute("SELECT kind,filename FROM media_assets WHERE owner_user_id=?", (user_id,)):
                if asset[0] == "public_audio":
                    continue
                base = "uploads" if asset[0] in ("post_image", "chat_image") else "audio" if asset[0] == "audio" else "media"
                db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, f"{base}/{asset[1]}"))
        # Legacy assets may predate ownership registration.
        for fid in friend_ids:
            for message in db.conn.execute("SELECT audio_path,image_path FROM messages WHERE friend_id=?", (fid,)):
                if message[0]:
                    db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, "audio/" + os.path.basename(message[0])))
                if message[1]:
                    db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, "uploads/" + os.path.basename(message[1])))
        if "user_moments" in tables and "image_path" in tables["user_moments"]:
            for image in db.conn.execute("SELECT image_path FROM user_moments WHERE user_id=? AND image_path<>''", (user_id,)):
                db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, "uploads/" + os.path.basename(image[0])))
        for call_id in private_call_ids or []:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", call_id):
                raise ValueError("通话清理标识无效")
            db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, "private_call_audio/" + call_id))
        from app.v3.uploads import user_hash
        db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (user_id, "uploads/" + user_hash(user_id)))
        db.conn.execute("UPDATE account_deletion_challenges SET confirmation_hash='' WHERE user_id=?", (user_id,))
        db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES (?,?,?)", (user_id, _hash(receipt), now))
    from app.v3 import wakeups
    wakeups.notify([user_id])
    export_ledger(db, Path(db.path).resolve().parent / "account-deletion-ledger.json")
    return {"ok": True, "receipt": receipt, "status": "pending", "online_cleanup_hours": 24, "backup_retention_days": 30}


def status(db: Any, receipt: str) -> dict:
    ensure_schema(db)
    with db._lock:
        row = db.conn.execute("SELECT status,requested_at,completed_at FROM account_deletions WHERE receipt_hash=?", (_hash(receipt),)).fetchone()
    if row is None:
        raise ValueError("注销凭据无效")
    return dict(row)


def _erase_rows(db, uid: str) -> None:
    tables = _tables(db.conn)
    if "user_penpals" in tables and "personas" in tables:
        private_personas = [
            row[0]
            for row in db.conn.execute("SELECT persona_id FROM user_penpals WHERE user_id=?", (uid,)).fetchall()
        ]
        for pid in private_personas:
            if "role_daily_schedules" in tables:
                db.conn.execute("DELETE FROM role_daily_schedules WHERE persona_id=?", (pid,))
            if "role_schedule_planning" in tables:
                db.conn.execute("DELETE FROM role_schedule_planning WHERE persona_id=?", (pid,))
            db.conn.execute("DELETE FROM personas WHERE id=? AND status='private_penpal'", (pid,))
    if "friend_message_counts" in tables:
        db.conn.execute("DELETE FROM friend_message_counts WHERE friend_id IN (SELECT friend_id FROM account_deleted_friends WHERE user_id=?)", (uid,))
    if "web_search_cache" in tables:
        prefix="chat:"+uid+":"
        db.conn.execute("DELETE FROM web_search_cache WHERE substr(scope,1,?)=?",(len(prefix),prefix))
    # Delete child rows before their owning user post/friend rows disappear.
    links = [("user_posts", "user_id", "post_id"), ("user_moments", "user_id", "moment_id"),
             ("ads_deliveries", "user_id", "delivery_id"), ("friends", "owner_user_id", "friend_id")]
    for parent, owner, link in links:
        if parent not in tables:
            continue
        for table, columns in tables.items():
            if table not in RETAINED and table != parent and link in columns:
                db.conn.execute(f'DELETE FROM "{table}" WHERE "{link}" IN (SELECT id FROM "{parent}" WHERE "{owner}"=?)', (uid,))
    for table, columns in tables.items():
        if table in RETAINED or table in {"v3_users", "v3_accounts"}:
            continue
        conditions = [f'"{col}"=?' for col in OWNER_COLUMNS if col in columns]
        if conditions:
            db.conn.execute(f'DELETE FROM "{table}" WHERE {" OR ".join(conditions)}', (uid,) * len(conditions))
    account = db.conn.execute("SELECT email FROM v3_accounts WHERE user_id=?", (uid,)).fetchone()
    if account:
        for table, columns in tables.items():
            if table.startswith("v3_email_") and "email" in columns:
                db.conn.execute(f'DELETE FROM "{table}" WHERE email=?', (account[0],))
    db.conn.execute("DELETE FROM v3_accounts WHERE user_id=?", (uid,))
    db.conn.execute("DELETE FROM v3_users WHERE id=?", (uid,))
    # Stored counters must reflect removal of user interactions.
    if "persona_post_likes" in tables:
        db.conn.execute("UPDATE persona_posts SET like_count=(SELECT COUNT(*) FROM persona_post_likes WHERE post_id=persona_posts.id), "
                        "comment_count=(SELECT COUNT(*) FROM persona_post_comments WHERE post_id=persona_posts.id)")


def cleanup(db: Any, data_root: Path | str, *, limit: int = 20) -> dict:
    ensure_schema(db)
    root = Path(data_root).resolve()
    with db._lock:
        pending = db.conn.execute("SELECT user_id FROM account_deletions WHERE status<>'complete' AND next_attempt<=? ORDER BY next_attempt,requested_at LIMIT ?", (time.time(),limit)).fetchall()
    complete = 0
    for item in pending:
        uid = item[0]
        try:
            with db._lock:
                files = [r[0] for r in db.conn.execute("SELECT relative_path FROM account_deletion_files WHERE user_id=?", (uid,))]
            for relative in files:
                raw_path = root / relative
                if raw_path.is_symlink() or any(parent.is_symlink() for parent in raw_path.parents if parent != root and parent.is_relative_to(root)):
                    raise ValueError("symlink_erasure_path")
                path = raw_path.resolve()
                if not path.is_relative_to(root) or path == root or not relative.startswith(("audio/", "uploads/", "media/", "private_call_audio/")):
                    raise ValueError("invalid_erasure_path")
                if path.is_dir():
                    for child in path.rglob("*"):
                        if child.is_symlink():
                            raise ValueError("symlink_erasure_path")
                    if relative.startswith("uploads/"):
                        for child in path.rglob("*"):
                            if child.is_file() and not _shared_file(db, uid, child.name):
                                child.unlink()
                        if not any(path.iterdir()):
                            path.rmdir()
                    else:
                        shutil.rmtree(path)
                else:
                    if not _shared_file(db, uid, path.name):
                        path.unlink(missing_ok=True)
            with db._lock, db.conn:
                friend_ids = {r[0] for r in db.conn.execute("SELECT friend_id FROM account_deleted_friends WHERE user_id=?", (uid,))}
                _cancel_jobs(db.conn, uid, friend_ids)
                _erase_rows(db, uid)
                # File tombstones must travel with restore replay even after physical deletion.
                db.conn.execute("UPDATE account_deletions SET status='complete',completed_at=?,last_error='' WHERE user_id=?", (time.time(), uid))
            complete += 1
        except Exception as exc:
            with db._lock, db.conn:
                db.conn.execute("UPDATE account_deletions SET status='retry',attempts=attempts+1,last_error=?,next_attempt=?+MIN(3600,30*(1 << MIN(attempts,7))) WHERE user_id=?", (type(exc).__name__,time.time(), uid))
    with db._lock:
        remaining=db.conn.execute("SELECT COUNT(*) FROM account_deletions WHERE status<>'complete'").fetchone()[0]
    return {"complete": complete, "pending": remaining}


def _shared_file(db: Any, uid: str, filename: str) -> bool:
    with db._lock:
        tables = _tables(db.conn)
        if db.conn.execute("SELECT 1 FROM messages m JOIN friends f ON f.id=m.friend_id WHERE f.owner_user_id<>? "
                           "AND (m.audio_path=? OR m.image_path=? OR m.audio_path LIKE ? OR m.image_path LIKE ?) LIMIT 1",
                           (uid, filename, filename, "%/" + filename, "%/" + filename)).fetchone():
            return True
        if "media_assets" in tables and db.conn.execute("SELECT 1 FROM media_assets WHERE owner_user_id<>? "
                                                         "AND (filename=? OR filename LIKE ?) LIMIT 1", (uid, filename, "%/" + filename)).fetchone():
            return True
        return bool(db.conn.execute("SELECT 1 FROM persona_posts WHERE media LIKE ? LIMIT 1", ("%" + filename + "%",)).fetchone())


async def erasure_worker(db: Any, data_root: Path | str) -> None:
    """No provider work: erasure progresses even when foreground chat is busy."""
    from app.logging_utils import get_logger
    log = get_logger(__name__)
    from app.jobs import run_db_thread
    while True:
        try:
            await run_db_thread(cleanup, db, data_root, limit=5)
            with db._lock:
                has_deletions = bool(db.conn.execute("SELECT 1 FROM account_deletions LIMIT 1").fetchone())
            if has_deletions:
                await run_db_thread(export_ledger, db, Path(data_root) / "account-deletion-ledger.json")
            with db._lock:
                overdue = db.conn.execute("SELECT COUNT(*) FROM account_deletions WHERE status<>'complete' AND requested_at<?", (time.time() - 86400,)).fetchone()[0]
            if overdue:
                log.error("account_erasure_overdue count=%s", overdue)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.error("account_erasure_worker_failed kind=%s", type(exc).__name__)
        await asyncio.sleep(10)


def export_ledger(db: Any, path: Path | str) -> None:
    with _ledger_export_lock:
        _export_ledger(db,path)


def _export_ledger(db: Any, path: Path | str) -> None:
    """Keep this signed minimal ledger with the latest state, outside restored backups."""
    from app.v3 import email_guard
    with db._lock:
        payload = {
            "version": 1,
            "deletions": [dict(row) for row in db.conn.execute("SELECT user_id,receipt_hash,requested_at FROM account_deletions ORDER BY user_id")],
            "friends": [dict(row) for row in db.conn.execute("SELECT * FROM account_deleted_friends ORDER BY friend_id")],
            "refs": [dict(row) for row in db.conn.execute("SELECT * FROM account_deleted_refs ORDER BY kind,id")],
            "files": [dict(row) for row in db.conn.execute("SELECT * FROM account_deletion_files ORDER BY user_id,relative_path")],
            "bans": [dict(row) for row in db.conn.execute("SELECT * FROM account_email_bans")] if "account_email_bans" in _tables(db.conn) else [],
        }
    key = (email_guard._keys() or [email_codes._secret()])[0]
    serialized = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    signature = hmac.new(key, b"erasure-ledger-v1\0" + serialized, hashlib.sha256).hexdigest()
    target = Path(path); target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=target.parent, delete=False, encoding="utf-8", suffix=".tmp") as stream:
        tmp = Path(stream.name)
        json.dump({"payload": payload, "signature": signature}, stream, ensure_ascii=False)
        stream.flush(); os.fsync(stream.fileno())
    try:
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


def read_ledger(path: Path | str) -> dict:
    from app.v3 import email_guard
    raw = Path(path).read_bytes()
    if len(raw) > 32 * 1024 * 1024:
        raise ValueError("注销清单过大")
    document = json.loads(raw)
    payload = document["payload"]
    serialized = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    keys = email_guard._keys() or [email_codes._secret()]
    if not any(hmac.compare_digest(hmac.new(key, b"erasure-ledger-v1\0" + serialized, hashlib.sha256).hexdigest(), str(document.get("signature", ""))) for key in keys):
        raise ValueError("注销清单签名不正确")
    if payload.get("version") != 1:
        raise ValueError("注销清单版本不支持")
    return payload


def replay_ledger(db: Any, path: Path | str, data_root: Path | str) -> dict:
    """Run offline, before restored backup is permitted to serve traffic or workers."""
    from app.v3 import email_guard
    payload = read_ledger(path)
    ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        tables = _tables(db.conn)
        email_guard.ensure(db.conn)
        previous_banned={row['user_id'] for row in db.conn.execute("SELECT user_id,email FROM v3_accounts WHERE status='banned'").fetchall() if email_guard.is_banned(db.conn,row['email'])}
        db.conn.execute("DELETE FROM account_email_bans")
        for ban in payload.get("bans", []):
            db.conn.execute("INSERT INTO account_email_bans VALUES (?,?,?,?)", (ban["email_digest"], ban["case_id"], ban["created_at"], ban["expires_at"]))
        for account in db.conn.execute("SELECT user_id,email FROM v3_accounts").fetchall():
            if email_guard.is_banned(db.conn,account["email"]) and not is_deleted(db,account["user_id"]):
                db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(account["user_id"],))
                db.conn.execute("UPDATE v3_sessions SET revoked_at=? WHERE user_id=?",(accounts._now(),account["user_id"]))
            elif account['user_id'] in previous_banned and not is_deleted(db,account['user_id']):
                db.conn.execute("UPDATE v3_accounts SET status='active' WHERE user_id=? AND status='banned'",(account['user_id'],))
                db.conn.execute("UPDATE v3_sessions SET revoked_at=? WHERE user_id=?",(accounts._now(),account['user_id']))
        for deletion in payload["deletions"]:
            uid = deletion["user_id"]
            if not is_deleted(db, uid):
                db.conn.execute("UPDATE v3_accounts SET status='deleting' WHERE user_id=?", (uid,))
                db.conn.execute("UPDATE v3_sessions SET revoked_at=? WHERE user_id=?", (accounts._now(), uid))
                db.conn.execute("UPDATE v3_users SET archived_at=?,token_hash='' WHERE id=?", (accounts._now(), uid))
            for fid in db.conn.execute("SELECT id FROM friends WHERE owner_user_id=?", (uid,)).fetchall():
                db.conn.execute("INSERT OR IGNORE INTO account_deleted_friends VALUES (?,?)", (fid[0], uid))
            if "media_assets" in tables:
                for asset in db.conn.execute("SELECT kind,filename FROM media_assets WHERE owner_user_id=?", (uid,)).fetchall():
                    if asset[0] != "public_audio":
                        folder = "audio" if asset[0] == "audio" else "uploads" if asset[0] in ("post_image", "chat_image") else "media"
                        db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (uid, folder + "/" + asset[1]))
            from app.v3.uploads import user_hash
            db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (uid, "uploads/" + user_hash(uid)))
            db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES (?,?,?) "
                            "ON CONFLICT(user_id) DO UPDATE SET status='pending',completed_at=0,next_attempt=0", (uid, deletion["receipt_hash"], deletion["requested_at"]))
        for friend in payload["friends"]:
            db.conn.execute("INSERT OR IGNORE INTO account_deleted_friends VALUES (?,?)", (friend["friend_id"], friend["user_id"]))
        for ref in payload["refs"]:
            db.conn.execute("INSERT OR IGNORE INTO account_deleted_refs VALUES (?,?,?)", (ref["kind"], ref["id"], ref["user_id"]))
        for file in payload["files"]:
            db.conn.execute("INSERT OR IGNORE INTO account_deletion_files VALUES (?,?)", (file["user_id"], file["relative_path"]))
    return cleanup(db, data_root, limit=max(1, len(payload["deletions"])))
