"""Bounded shared searches, scoped persistent snapshots and honest failure states."""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import sqlite3
import time
import weakref
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit, urlunsplit
from . import config, transports

_locks = weakref.WeakKeyDictionary()
_semaphores = weakref.WeakKeyDictionary()


def utc(value=None):
    if value is None: return datetime.now(timezone.utc)
    if isinstance(value, str): value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None: raise ValueError("Search timestamps require a timezone")
    return value.astimezone(timezone.utc)


def iso(value): return utc(value).isoformat(timespec="seconds")


def public_url(value):
    try:
        parsed = urlsplit(str(value or ""))
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in ("http", "https") or not host or parsed.username or parsed.password: return ""
        if host == "localhost" or host.endswith((".local", ".internal", ".localhost")): return ""
        try:
            if not ipaddress.ip_address(host).is_global: return ""
        except ValueError:
            if "." not in host: return ""
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))[:2048]
    except ValueError: return ""


def clean_sources(rows, now, maximum):
    result, seen = [], set()
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict): continue
        url, text = public_url(row.get("url")), str(row.get("content") or "").strip()[:6000]
        if not url or not text or url in seen: continue
        stamp = row.get("published_at") or ""
        if stamp:
            try:
                if utc(stamp) > now: continue
                stamp = iso(stamp)
            except (ValueError, TypeError): stamp = ""
        seen.add(url)
        result.append({"url": url, "title": str(row.get("title") or "")[:250], "content": text,
                       "published_at": stamp, "observed_at": iso(now),
                       "evidence_kind": str(row.get("evidence_kind") or "search_excerpt")[:40]})
        if len(result) >= maximum: break
    return result


def _cache(db, key, now, *, fresh=True):
    with db._lock:
        row = db.conn.execute("SELECT snapshot,expires_at,created_at FROM web_search_cache WHERE cache_key=?", (key,)).fetchone()
    if not row or utc(row["created_at"]) > now: return None
    if fresh and utc(row["expires_at"]) <= now: return None
    data = json.loads(row["snapshot"])
    data["cached"] = True
    if utc(row["expires_at"]) <= now: data["status"] = "stale"
    return data


def latest_snapshot(db,scope,*,now=None):
    from app.v3.account_deletion import search_scope_deleted
    if search_scope_deleted(db,scope):return None
    config.ensure(db)
    moment=utc(now)
    with db._lock:
        row=db.conn.execute("SELECT snapshot,expires_at,created_at FROM web_search_cache WHERE scope=? AND created_at<=? ORDER BY created_at DESC LIMIT 1",(scope,iso(moment))).fetchone()
    if not row or utc(row["created_at"]) < moment-timedelta(days=7):return None
    data=json.loads(row["snapshot"])
    data["cached"]=True
    if utc(row["expires_at"])<=moment:data["status"]="stale"
    return data


def reserve(db, day, limit):
    with db._lock, db.conn:
        db.conn.execute("INSERT OR IGNORE INTO web_search_usage(day) VALUES(?)", (day,))
        return db.conn.execute("UPDATE web_search_usage SET requests=requests+1 WHERE day=? AND requests<?", (day, limit)).rowcount == 1


async def search(db, llm, query, *, scope, now=None, starts_at=None, ends_at=None, force=False):
    from app.jobs import check_job_cancelled, JobCancelled
    check_job_cancelled()
    moment = utc(now)
    empty = {"status": "disabled", "sources": [], "provider": "", "fetched_at": iso(moment), "cached": False}
    from app.v3.account_deletion import search_scope_deleted
    if await asyncio.to_thread(search_scope_deleted,db,scope):return dict(empty,status='account_deleted')
    try:
        settings = await asyncio.to_thread(config.load, db, secret=True)
    except (ValueError, OSError, sqlite3.Error):
        return dict(empty,status="configuration_unavailable")
    if not settings["enabled"]: return empty
    query = " ".join(str(query or "").split())[:300]
    if not query or not scope: return dict(empty, status="invalid_query")
    start, end = utc(starts_at) if starts_at else None, utc(ends_at) if ends_at else None
    key = hashlib.sha256(json.dumps([scope, query.casefold(), settings["revision"],
                                    iso(start) if start else "", iso(end) if end else ""]).encode()).hexdigest()
    if (start and moment < start) or (end and moment > end):
        old = await asyncio.to_thread(_cache, db, key, moment, fresh=False)
        return dict(old or empty, status="outside_window", network_access=False)
    if not force:
        cached = await asyncio.to_thread(_cache, db, key, moment)
        if cached:
            if await asyncio.to_thread(search_scope_deleted,db,scope):return dict(empty,status='account_deleted')
            return cached
    loop=asyncio.get_running_loop()
    locks = _locks.setdefault(loop, weakref.WeakValueDictionary())
    lock_key = (str(db.path), key)
    lock = locks.get(lock_key)
    if lock is None: lock = asyncio.Lock(); locks[lock_key] = lock
    async with lock:
        if not force:
            cached = await asyncio.to_thread(_cache, db, key, moment)
            if cached:
                if await asyncio.to_thread(search_scope_deleted,db,scope):return dict(empty,status='account_deleted')
                return cached
        sources, provider = [], ""
        failures = []
        semaphore=_semaphores.setdefault(loop,asyncio.Semaphore(4))
        deadline=time.monotonic()+settings["timeout_seconds"]
        try:
            await asyncio.wait_for(semaphore.acquire(),timeout=settings["timeout_seconds"])
        except TimeoutError:return dict(empty,status="unavailable")
        try:
            if not await asyncio.to_thread(reserve, db, moment.date().isoformat(), settings["daily_limit"]):
                return dict(empty, status="budget_exhausted")
            # Search time is one total deadline, not one full timeout per retry.
            bounded_query=f"{query}\nOnly information publicly available as of {iso(moment)}."
            dedicated = transports.search_pool(llm)
            for name in (("websearch",) if dedicated else ("native", "tavily")):
                if await asyncio.to_thread(search_scope_deleted,db,scope):return dict(empty,status='account_deleted')
                if name == "tavily" and not settings.get("fallback_key"): continue
                if name == "native" and not transports.has_native(llm,settings): continue
                remaining=deadline-time.monotonic()
                if remaining<=0:failures.append(name);break
                timeout=min(remaining,settings["timeout_seconds"]*.45) if name=="native" and settings.get("fallback_key") else remaining
                try:
                    async with asyncio.timeout(timeout):
                        from app.v3.content_budget import reserve as reserve_content
                        await asyncio.to_thread(reserve_content, "search")
                        if name == 'websearch':
                            rows = await transports.pooled_search(llm,bounded_query,timeout=timeout,max_results=settings['max_results'],
                                starts_at=iso(start) if start else None, ends_at=iso(min(moment,end)) if end else iso(moment))
                        elif name == "native":
                            rows = await transports.native_search(llm, bounded_query, protocol=settings["native_protocol"], timeout=timeout)
                        else:
                            rows = await transports.fallback_search(bounded_query, key=settings["fallback_key"], timeout=timeout,
                                max_results=settings["max_results"], starts_at=iso(start) if start else None,
                                ends_at=iso(min(moment, end)) if end else iso(moment))
                    check_job_cancelled()
                    sources = clean_sources(rows, moment, settings["max_results"])
                    if sources: provider = name; break
                except __import__('app.v3.content_budget',fromlist=['BudgetExhausted']).BudgetExhausted: raise
                except (asyncio.CancelledError,JobCancelled): raise
                except Exception:
                    failures.append(name)  # Never persist upstream bodies or secret keys.
        finally:
            semaphore.release()
        if not sources:
            old = await asyncio.to_thread(_cache, db, key, moment, fresh=False)
            if old: return dict(old, status="stale", refresh_failed=True)
            return dict(empty, status="unavailable" if failures else "no_evidence")
        result = {"status": "ok", "sources": sources, "provider": provider, "fetched_at": iso(moment), "cached": False}
        def persist():
            check_job_cancelled()
            with db._lock, db.conn:
                if search_scope_deleted(db,scope):return False
                db.conn.execute("INSERT OR REPLACE INTO web_search_cache VALUES(?,?,?,?,?)",
                    (key, scope, json.dumps(result, ensure_ascii=False), iso(moment), iso(moment+timedelta(seconds=settings["cache_seconds"]))))
            return True
        if not await asyncio.to_thread(persist):return dict(empty,status='account_deleted')
        return result
