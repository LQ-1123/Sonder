"""Persistent Shanghai-day attempt budgets scoped to public world content work."""
from __future__ import annotations

import json
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

_owner=ContextVar("content_budget_owner",default=None)
DEFAULTS={"llm_limit":300,"search_limit":30}


class BudgetExhausted(RuntimeError):
    status_code=429
    def __init__(self,kind):
        self.kind=kind
        super().__init__("content_budget_exhausted:"+kind)


def ensure(db):
    if getattr(db,"_content_budget_ready",False):return
    with db._lock,db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS content_budget_config(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS content_budget_usage(day TEXT NOT NULL,kind TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(day,kind))")
    db._content_budget_ready=True


def settings(db):
    ensure(db)
    with db._lock:
        row=db.conn.execute("SELECT value FROM content_budget_config WHERE id=1").fetchone()
    return {**DEFAULTS,**(json.loads(row[0]) if row else {})}


def configure(db,values):
    existing=settings(db)
    for key,value in values.items():
        if key not in DEFAULTS or not isinstance(value,int) or isinstance(value,bool) or not 1<=value<=100000:
            raise ValueError("后台次数上限必须为1至100000的整数")
        existing[key]=value
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO content_budget_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",(json.dumps(existing),))
    return existing


@contextmanager
def scope(db):
    token=_owner.set(db)
    try:yield
    finally:_owner.reset(token)


def reserve(kind,*,now=None):
    db=_owner.get()
    if db is None:return None
    if kind not in {"llm","search"}:raise ValueError("invalid_content_budget_kind")
    policy=settings(db)
    day=(now or datetime.now(timezone.utc)).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
    with db._lock,db.conn:
        db.conn.execute("INSERT OR IGNORE INTO content_budget_usage(day,kind) VALUES(?,?)",(day,kind))
        changed=db.conn.execute("UPDATE content_budget_usage SET attempts=attempts+1 WHERE day=? AND kind=? AND attempts<?",(day,kind,policy[kind+"_limit"])).rowcount
    if changed!=1:raise BudgetExhausted(kind)


def status(db,*,now=None):
    policy=settings(db)
    day=(now or datetime.now(timezone.utc)).astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
    with db._lock:
        usage={row[0]:row[1] for row in db.conn.execute("SELECT kind,attempts FROM content_budget_usage WHERE day=?",(day,))}
    return {"day":day,"timezone":"Asia/Shanghai",**policy,"llm_used":usage.get("llm",0),"search_used":usage.get("search",0)}
