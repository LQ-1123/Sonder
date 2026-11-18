"""Shared transactional penalties for human and independent automatic review."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import sqlite3
import time
from typing import Any

from app.v3 import accounts, email_guard, system_notices

CATEGORIES = {"sexual", "violence", "gambling", "drugs", "harassment", "endpoint_abuse", "spam", "other"}


def inspect_public_post(db: Any, user_id: str, post_id: str, text: str) -> None:
    """Persist the full canonical input for contextual automatic adjudication."""
    from app.v3.automatic_moderation import enqueue
    enqueue(db,user_id,'public_post',post_id,text)
    patterns={"sexual":r"(?:色情服务|裸聊|sex service|explicit sexual)","violence":r"(?:杀了你|kill you|伤害他人)",
              "gambling":r"(?:赌博平台|下注链接|betting link)","drugs":r"(?:出售毒品|buy cocaine|sell meth)",
              "harassment":r"(?:去死|hate you|辱骂)","spam":r"(?:免费领取.*点击|click.*free money)"}
    for category,pattern in patterns.items():
        if re.search(pattern,text,re.I):
            record_signal(db,user_id,category,"public_post:"+post_id)


def ensure_schema(db: Any) -> None:
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS risk_signals (user_id TEXT NOT NULL,category TEXT NOT NULL,source_hash TEXT NOT NULL,created_at REAL NOT NULL,PRIMARY KEY(user_id,category,source_hash))")
        db.conn.execute("CREATE TABLE IF NOT EXISTS moderation_cases (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,category TEXT NOT NULL,"
                        "evidence_type TEXT NOT NULL,evidence_ref TEXT NOT NULL,incident_key TEXT NOT NULL,evidence TEXT NOT NULL,"
                        "status TEXT NOT NULL DEFAULT 'pending',strike INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL DEFAULT '',"
                        "handled_by TEXT NOT NULL DEFAULT '',created_at REAL NOT NULL,updated_at REAL NOT NULL,UNIQUE(user_id,incident_key))")
        db.conn.execute("CREATE TABLE IF NOT EXISTS moderation_actions (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,case_id TEXT NOT NULL,"
                        "action TEXT NOT NULL,reason TEXT NOT NULL,actor TEXT NOT NULL,created_at REAL NOT NULL)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS moderation_mail_outbox (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,case_id TEXT NOT NULL,"
                        "status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt REAL NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT '')")
        db.conn.execute("CREATE TABLE IF NOT EXISTS moderation_appeals (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,case_id TEXT NOT NULL,"
                        "message TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',resolution TEXT NOT NULL DEFAULT '',created_at REAL NOT NULL)")
        email_guard.ensure(db.conn)
    from app.v3.account_deletion import ensure_schema as ensure_fences
    ensure_fences(db)


def record_signal(db: Any, user_id: str, category: str, source_ref: str) -> None:
    if category not in CATEGORIES or not user_id or user_id == "local":
        return
    from app.v3.account_deletion import is_deleted
    if is_deleted(db, user_id):
        return
    ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute("INSERT OR IGNORE INTO risk_signals VALUES (?,?,?,?)", (user_id, category, hashlib.sha256(source_ref.encode()).hexdigest(), time.time()))


def user_risk(db: Any, user_id: str) -> dict:
    ensure_schema(db)
    with db._lock:
        return {"signals": [{"category": r[0], "count": r[1], "last_seen": r[2]} for r in db.conn.execute(
                    "SELECT category,COUNT(*),MAX(created_at) FROM risk_signals WHERE user_id=? GROUP BY category", (user_id,))],
                "confirmed_cases": db.conn.execute("SELECT COUNT(*) FROM moderation_cases WHERE user_id=? AND status='confirmed'", (user_id,)).fetchone()[0]}


def create_case(db: Any, user_id: str, *, category: str, evidence_type: str, evidence_ref: str, evidence: dict | None = None) -> dict:
    ensure_schema(db)
    if category not in CATEGORIES or evidence_type not in {"public_post", "report", "technical"} or not evidence_ref.strip():
        raise ValueError("需要允许查看的公开、主动举报或技术证据；私聊风险提示不能用于处罚")
    with db._lock, db.conn:
        if not accounts.account_for_user(db, user_id):
            raise ValueError("账号不存在")
        incident = evidence_type + ":" + evidence_ref[:200]
        if evidence_type == "public_post":
            post = db.conn.execute("SELECT content,media FROM user_posts WHERE id=? AND user_id=? AND visibility='public'", (evidence_ref, user_id)).fetchone()
            if not post:
                raise ValueError("公开动态不存在或不属于该用户")
            saved = {"content": post[0], "media": post[1]}
            incident = "post:" + evidence_ref
        elif evidence_type == "report":
            report = db.conn.execute("SELECT * FROM v3_reports WHERE id=?", (evidence_ref,)).fetchone()
            if not report:
                raise ValueError("举报不存在")
            if report["target_type"] == "user" and report["target_id"] == user_id:
                pass
            elif report["target_type"] == "post" and db.conn.execute("SELECT 1 FROM user_posts WHERE id=? AND user_id=?", (report["target_id"], user_id)).fetchone():
                incident = "post:" + report["target_id"]
            else:
                raise ValueError("举报不能证明该账号的违规行为")
            saved = {"detail": report["detail"], "category": report["category"], "target_type": report["target_type"], "target_id": report["target_id"]}
        else:
            allowed = {"requests", "window_seconds", "denials", "invalid_tokens", "rate_limit_hits"}
            saved = {key: value for key, value in (evidence or {}).items() if key in allowed and isinstance(value, (int,float)) and not isinstance(value,bool) and 0 <= value <= 10**9}
            if not saved or saved.get("window_seconds", 0) <= 0:
                raise ValueError("技术证据需要可核查的计数和时间窗口")
        if evidence_type == "report" and report["target_type"] == "user":
            canonical = str((evidence or {}).get("incident_ref") or "").strip()
            if not canonical or len(canonical)>160:
                raise ValueError("用户举报需填写经核查的独立事件编号；同一事件的多份举报共用编号")
            incident = canonical if re.match(r'^(?:post|comment|message|technical):[^\s]+$',canonical) else "incident:"+canonical
        ident, now = "case_" + secrets.token_hex(12), time.time()
        db.conn.execute("INSERT OR IGNORE INTO moderation_cases(id,user_id,category,evidence_type,evidence_ref,incident_key,evidence,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                        (ident, user_id, category, evidence_type, evidence_ref[:200], incident, json.dumps(saved, ensure_ascii=False), now, now))
        row = db.conn.execute("SELECT * FROM moderation_cases WHERE user_id=? AND incident_key=?", (user_id, incident)).fetchone()
    return dict(row)


def review_case(db: Any, case_id: str, action: str, *, reason: str, actor: str) -> dict:
    ensure_schema(db)
    if action not in {"confirm", "dismiss", "reverse"} or not reason.strip():
        raise ValueError("处理动作和说明不能为空")
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        row = db.conn.execute("SELECT * FROM moderation_cases WHERE id=?", (case_id,)).fetchone()
        if not row:
            raise ValueError("案件不存在")
        if action == "confirm" and row["status"] == "confirmed":
            return dict(row)
        if action in {"confirm", "dismiss"} and row["status"] != "pending" or action == "reverse" and row["status"] != "confirmed":
            raise ValueError("案件状态已变更，请刷新")
        uid, now = row["user_id"], time.time()
        account = accounts.account_for_user(db, uid)
        if not account:
            raise ValueError("账号已注销或不可用")
        count = db.conn.execute("SELECT COUNT(*) FROM moderation_cases WHERE user_id=? AND status='confirmed'", (uid,)).fetchone()[0]
        strike = count + 1 if action == "confirm" else int(row["strike"])
        status = {"confirm": "confirmed", "dismiss": "dismissed", "reverse": "reversed"}[action]
        db.conn.execute("UPDATE moderation_cases SET status=?,strike=?,reason=?,handled_by=?,updated_at=? WHERE id=?", (status,strike,reason[:500],actor[:64],now,case_id))
        db.conn.execute("INSERT INTO moderation_actions VALUES (?,?,?,?,?,?,?)", (secrets.token_hex(12),uid,case_id,action,reason[:500],actor[:64],now))
        if action == "confirm":
            if strike == 1:
                source = "自动规则与独立核验" if actor.startswith('auto:') else "人工复核"
                system_notices.create(db.conn, uid, key=case_id, title="账号使用提醒", message=f"经{source}发现不符合平台规则的行为，这是第一次提醒。如有异议可向平台申诉。", reference=case_id)
            elif strike == 2:
                db.conn.execute("INSERT OR IGNORE INTO moderation_mail_outbox(id,user_id,case_id) VALUES (?,?,?)", ("warning:"+case_id,uid,case_id))
            elif strike >= 3:
                email_guard.ban(db.conn, account["email"], case_id)
                db.conn.execute("UPDATE v3_accounts SET status='banned',updated_at=? WHERE user_id=?", (accounts._now(),uid))
                db.conn.execute("UPDATE v3_sessions SET revoked_at=? WHERE user_id=? AND revoked_at=''", (accounts._now(),uid))
                if "client_devices" in {r[0] for r in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}:
                    db.conn.execute("DELETE FROM client_devices WHERE user_id=?", (uid,))
        elif action == "reverse":
            db.conn.execute("UPDATE moderation_mail_outbox SET status='cancelled' WHERE case_id=? AND id LIKE 'warning:%' AND status<>'sent'", (case_id,))
            remaining = count - 1
            if remaining < 3:
                email_guard.unban(db.conn, account["email"])
                db.conn.execute("UPDATE v3_accounts SET status='active',updated_at=? WHERE user_id=? AND status='banned'", (accounts._now(),uid))
            pending_appeals=db.conn.execute("SELECT id FROM moderation_appeals WHERE case_id=? AND status='pending'",(case_id,)).fetchall()
            db.conn.execute("UPDATE moderation_appeals SET status='resolved',resolution=? WHERE case_id=? AND status='pending'", (reason[:500],case_id))
            for appeal in pending_appeals:
                db.conn.execute("INSERT OR IGNORE INTO moderation_mail_outbox(id,user_id,case_id) VALUES (?,?,?)",("appeal:"+appeal[0],uid,case_id))
            system_notices.create(db.conn, uid, key="reverse:"+case_id, title="申诉处理结果", message="复核后已撤销该次处罚。请重新登录查看账号状态。", reference=case_id)
        result = dict(db.conn.execute("SELECT * FROM moderation_cases WHERE id=?", (case_id,)).fetchone())
    from app.v3 import wakeups
    wakeups.notify([uid])
    if email_guard._keys():
        from pathlib import Path
        from app.v3.account_deletion import export_ledger
        export_ledger(db, Path(db.path).resolve().parent / "account-deletion-ledger.json")
    return result


def list_cases(db: Any, *, status: str = "", user_id: str = "", limit: int = 100) -> list[dict]:
    ensure_schema(db)
    with db._lock:
        return [dict(row) for row in db.conn.execute("SELECT * FROM moderation_cases WHERE (?='' OR status=?) AND (?='' OR user_id=?) ORDER BY created_at DESC LIMIT ?", (status,status,user_id,user_id,max(1,min(limit,200))))]


def request_appeal_proof(db: Any, email: str, ip: str) -> dict:
    """Email proof works for banned accounts, without restoring a login session."""
    from app.v3 import email_codes
    from datetime import datetime, timedelta, timezone
    email = accounts.validate_email(email)
    ensure_schema(db)
    key = email_codes._secret()
    import hmac
    ip_hash = hmac.new(key, ("appeal-rate:"+ip).encode(), hashlib.sha256).hexdigest()
    now = time.time()
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS moderation_proof_requests(ip_hash TEXT NOT NULL,created_at REAL NOT NULL)")
        db.conn.execute("BEGIN IMMEDIATE")
        db.conn.execute("DELETE FROM moderation_proof_requests WHERE created_at<?", (now-86400,))
        if db.conn.execute("SELECT COUNT(*) FROM moderation_proof_requests WHERE ip_hash=? AND created_at>?", (ip_hash,now-3600)).fetchone()[0] >= 10:
            raise ValueError("请求过于频繁，请稍后重试")
        db.conn.execute("INSERT INTO moderation_proof_requests VALUES (?,?)", (ip_hash,now))
        account = db.conn.execute("SELECT user_id,email FROM v3_accounts WHERE email=?", (email,)).fetchone()
        token = ""
        if account:
            cutoff = (datetime.now(timezone.utc)-timedelta(hours=1)).isoformat(timespec="seconds")
            count = db.conn.execute("SELECT COUNT(*) FROM v3_email_tokens WHERE user_id=? AND purpose='moderation_appeal' AND created_at>?", (account[0],cutoff)).fetchone()[0]
            if count < 3:
                token = accounts._new_token(32)
                db.conn.execute("INSERT INTO v3_email_tokens VALUES (?,?,?, ?,?,'',?)", ("appeal_"+secrets.token_hex(12),account[0],"moderation_appeal",accounts._hash_token(token),accounts._iso_after(minutes=10),accounts._now()))
    if token:
        try:
            sent = accounts._send_mail(email,"Sonder 账号申诉验证", "申诉凭据："+token+"\n10分钟内有效，仅用于提交申诉，不会解除封禁或登录账号。")
        except Exception:
            sent = False
        if not sent:
            with db._lock, db.conn:
                db.conn.execute("UPDATE v3_email_tokens SET used_at=? WHERE token_hash=?", (accounts._now(),accounts._hash_token(token)))
    return {"ok": True, "message": "如账号存在且未超过发送限制，申诉凭据将发送到该邮箱。"}


def submit_appeal(db: Any, token: str, message: str, *, case_id: str = "") -> dict:
    ensure_schema(db)
    if not 1 <= len(message.strip()) <= 1000:
        raise ValueError("请填写1000字以内的申诉说明")
    with db._lock, db.conn:
        db.conn.execute("BEGIN IMMEDIATE")
        proof = db.conn.execute("SELECT * FROM v3_email_tokens WHERE token_hash=? AND purpose='moderation_appeal' AND used_at='' AND expires_at>?", (accounts._hash_token(token),accounts._now())).fetchone()
        if not proof:
            raise ValueError("申诉凭据无效或已过期")
        uid = proof["user_id"]
        selected = db.conn.execute("SELECT id FROM moderation_cases WHERE user_id=? AND status='confirmed' AND (?='' OR id=?) ORDER BY created_at DESC LIMIT 1", (uid,case_id,case_id)).fetchone()
        if not selected:
            raise ValueError("没有可申诉的处罚")
        existing = db.conn.execute("SELECT id FROM moderation_appeals WHERE user_id=? AND case_id=? AND status='pending'", (uid,selected[0])).fetchone()
        ident = existing[0] if existing else "appeal_"+secrets.token_hex(12)
        if not existing:
            db.conn.execute("INSERT INTO moderation_appeals(id,user_id,case_id,message,created_at) VALUES (?,?,?,?,?)", (ident,uid,selected[0],message.strip(),time.time()))
        db.conn.execute("UPDATE v3_email_tokens SET used_at=? WHERE id=?", (accounts._now(),proof["id"]))
    return {"ok": True, "appeal_id": ident}


async def mail_worker(db: Any) -> None:
    from app.jobs import run_db_thread
    from app.logging_utils import get_logger
    log = get_logger(__name__)
    while True:
        try:
            await run_db_thread(deliver_one_mail, db)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("moderation_mail_failed kind=%s", type(exc).__name__)
        await asyncio.sleep(10)


def deliver_one_mail(db: Any) -> bool:
    with db._lock, db.conn:
        row = db.conn.execute("SELECT o.*,a.email FROM moderation_mail_outbox o JOIN v3_accounts a ON a.user_id=o.user_id "
                              "JOIN moderation_cases c ON c.id=o.case_id WHERE o.status IN ('pending','sending') AND o.next_attempt<=? "
                              "AND (c.status='confirmed' OR o.id LIKE 'appeal:%') ORDER BY o.next_attempt LIMIT 1", (time.time(),)).fetchone()
        if not row:
            return False
        db.conn.execute("UPDATE moderation_mail_outbox SET status='sending',next_attempt=? WHERE id=?", (time.time()+120,row["id"]))
    sent = False
    try:
        if row["id"].startswith("appeal:"):
            with db._lock:
                reply=db.conn.execute("SELECT resolution FROM moderation_appeals WHERE id=?",(row["id"][7:],)).fetchone()
            sent = bool(reply and accounts._send_mail(row["email"],"Sonder 申诉处理结果",reply[0]+"\n案件编号："+row["case_id"]))
        else:
            with db._lock:
                handled = db.conn.execute('SELECT handled_by FROM moderation_cases WHERE id=?',(row['case_id'],)).fetchone()
            source = '自动规则与独立核验' if handled and handled[0].startswith('auto:') else '人工复核'
            sent = bool(accounts._send_mail(row["email"], "Sonder 账号使用提醒", f"经{source}发现不符合平台规则的行为，这是第二次提醒。如有异议，请在登录页面提交账号申诉。案件编号：" + row["case_id"]))
    except Exception:
        pass
    attempts = row["attempts"] + 1
    with db._lock, db.conn:
        db.conn.execute("UPDATE moderation_mail_outbox SET status=?,attempts=?,next_attempt=?,last_error=? WHERE id=? AND status='sending'",
                        ("sent" if sent else "failed" if attempts >= 5 else "pending", attempts,time.time()+min(3600,60*2**attempts),"" if sent else "mail_unavailable",row["id"]))
    return sent
