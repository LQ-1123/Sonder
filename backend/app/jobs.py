"""Small durable SQLite queue for low-priority background maintenance."""

from __future__ import annotations

import json
import inspect
import asyncio
import sqlite3
import threading
import time
import uuid
import contextlib
from contextvars import ContextVar
from typing import Any, Callable


_background_busy: ContextVar[Callable[[], bool] | None] = ContextVar("background_busy", default=None)
_job_is_current: ContextVar[Callable[[], bool] | None] = ContextVar("job_is_current", default=None)


class JobCancelled(RuntimeError):
    """The current durable claim was cancelled or superseded."""


def check_job_cancelled() -> None:
    check = _job_is_current.get()
    if check is not None and not check():
        raise JobCancelled("job_cancelled")


@contextlib.contextmanager
def background_scope(busy: Callable[[], bool]):
    """Propagate foreground backpressure to each provider call in this task."""
    token = _background_busy.set(busy)
    try:
        yield
    finally:
        _background_busy.reset(token)


async def wait_for_background_capacity() -> None:
    """Pause before claiming provider slots, without cancelling paid requests."""
    check_job_cancelled()
    busy = _background_busy.get()
    while busy is not None and busy():
        check_job_cancelled()
        await asyncio.sleep(0.1)
    check_job_cancelled()


def background_is_busy() -> bool:
    busy = _background_busy.get()
    return bool(busy is not None and busy())


async def run_db_thread(function, *args, **kwargs):
    """Drain a started SQLite stage on cancellation before its owner closes DB."""
    task = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


PERIODIC_JOB_KINDS = ("life_events", "event_posts", "world_collect", "voice_readiness", "audio_warm",
                      "cleanup", "persona_dna", "followups")


class DurableJobQueue:
    def __init__(self, conn: sqlite3.Connection, *, max_attempts: int = 5, lock: Any = None) -> None:
        self.conn = conn
        self.lock = lock if lock is not None else threading.RLock()
        self.max_attempts = max(1, int(max_attempts))
        with self.lock:
            self._initialize()

    def _initialize(self) -> None:
        self.conn.execute(
            "CREATE TABLE IF NOT EXISTS background_jobs ("
            "id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,"
            "dedupe_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'queued',"
            "attempts INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 100,"
            "run_after REAL NOT NULL DEFAULT 0, lease_until REAL NOT NULL DEFAULT 0,"
            "last_error TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, updated_at REAL NOT NULL)"
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_background_jobs_ready "
            "ON background_jobs(status, run_after, priority, created_at)"
        )
        self.conn.execute("CREATE INDEX IF NOT EXISTS idx_background_jobs_done "
                          "ON background_jobs(updated_at) WHERE status='done'")
        if "result" not in {row[1] for row in self.conn.execute("PRAGMA table_info(background_jobs)")}:
            self.conn.execute("ALTER TABLE background_jobs ADD COLUMN result TEXT NOT NULL DEFAULT '{}' ")
        self.conn.commit()

    def get_result(self, job_id: str) -> dict[str, Any]:
        with self.lock:
            row = self.conn.execute("SELECT result FROM background_jobs WHERE id=?", (job_id,)).fetchone()
        return json.loads(row[0]) if row else {}

    @staticmethod
    def _public_result(result: Any) -> dict[str, Any]:
        """Only public generation counters/outcomes; no arbitrary handler output."""
        if not isinstance(result, dict):
            return {}
        import re
        output = {key: result[key] for key in ("drafts", "posts", "events", "paused", "skipped", "failed", "new_events", "images", "missing_images", "source_images")
                  if type(result.get(key)) in (int, bool)}
        if result.get('status') in {'done','pending','failed','paused','skipped'}:output['status']=result['status']
        if result.get('reason') in {'','budget_exhausted','no_new_events','no_evidence','search_disabled','search_configuration',
                'search_unavailable','model_unavailable','daily_quota','auto_disabled','not_due','already_completed','already_running',
                'retry_later','retry_limit','malformed_extraction','collection_failed','feeds_unavailable'}:output['reason']=result['reason']
        outcomes = []
        candidates = result.get("outcomes", result.get("items", []))
        for item in candidates[:100] if isinstance(candidates, list) else []:
            if not isinstance(item, dict): continue
            safe = {}
            for key in ("persona_id", "event_id", "status", "reason", "queue_id"):
                value = str(item.get(key, ""))[:120]
                safe[key] = value if re.fullmatch(r"[A-Za-z0-9_.:/-]*", value) else "see_content_queue"
            outcomes.append(safe)
        if outcomes: output["outcomes"] = outcomes
        return output

    def enqueue(
        self, kind: str, payload: dict[str, Any], *, dedupe_key: str,
        priority: int = 100, run_after: float = 0,
    ) -> str:
        with self.lock:
            return self._enqueue(kind, payload, dedupe_key=dedupe_key, priority=priority, run_after=run_after)

    def _enqueue(
        self, kind: str, payload: dict[str, Any], *, dedupe_key: str,
        priority: int = 100, run_after: float = 0, _commit: bool = True,
    ) -> str:
        now = time.time()
        job_id = uuid.uuid4().hex
        self.conn.execute(
            "INSERT OR IGNORE INTO background_jobs "
            "(id,kind,payload,dedupe_key,priority,run_after,created_at,updated_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (job_id, str(kind), json.dumps(payload, separators=(",", ":")),
             str(dedupe_key), int(priority), float(run_after), now, now),
        )
        if _commit:
            self.conn.commit()
        row = self.conn.execute(
            "SELECT id FROM background_jobs WHERE dedupe_key=?", (str(dedupe_key),)
        ).fetchone()
        return str(row[0])

    def enqueue_many(self, specifications: list[dict[str, Any]]) -> list[str]:
        """Commit all changed periodic slots in one short transaction."""
        with self.lock, self.conn:
            return [self._enqueue(**specification, _commit=False) for specification in specifications]

    def prune_periodic(self, *, now: float | None = None, retain_days: int = 7) -> int:
        """Delete only completed date/numeric periodic slots; retain durable dedupe."""
        cutoff = (time.time() if now is None else float(now)) - max(1, retain_days) * 86400
        placeholders = ",".join("?" for _ in PERIODIC_JOB_KINDS)
        with self.lock, self.conn:
            cursor = self.conn.execute(
                f"DELETE FROM background_jobs WHERE status='done' AND updated_at<? AND ("
                f"(kind IN ({placeholders}) AND dedupe_key LIKE kind||':%' "
                "AND length(dedupe_key)>length(kind)+1 "
                "AND substr(dedupe_key,length(kind)+2) NOT GLOB '*[^0-9]*') OR "
                "(kind='daily_world' AND dedupe_key GLOB 'daily_world:????-??-??'))",
                (cutoff, *PERIODIC_JOB_KINDS),
            )
            return cursor.rowcount

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self.lock:
            cur = self.conn.execute("SELECT * FROM background_jobs WHERE id=?", (job_id,))
            row = cur.fetchone()
            return dict(zip((c[0] for c in cur.description), row)) if row else None

    def _claim(
        self, *, now: float | None = None, active_calls: int = 0,
        call_budget: int = 1, lease_seconds: float = 120,
    ) -> tuple[dict[str, Any], float] | None:
        if int(active_calls) >= int(call_budget):
            return None
        current = time.time() if now is None else float(now)
        with self.lock:
            self.conn.execute("BEGIN IMMEDIATE")
            row = self.conn.execute(
                "SELECT * FROM background_jobs WHERE "
                "((status IN ('queued','retry') AND run_after<=?) OR "
                "(status='running' AND lease_until<=?)) "
                "ORDER BY priority ASC, created_at ASC LIMIT 1", (current, current)
            ).fetchone()
            if row is None:
                self.conn.commit()
                return None
            names = [c[0] for c in self.conn.execute("SELECT * FROM background_jobs LIMIT 0").description]
            job = dict(zip(names, row))
            job["attempts"] = int(job["attempts"]) + 1
            self.conn.execute(
                "UPDATE background_jobs SET status='running', attempts=?, lease_until=?, updated_at=? WHERE id=?",
                (job["attempts"], current + lease_seconds, current, job["id"]),
            )
            self.conn.commit()
        return job, current

    def _finish(self, job: dict[str, Any], current: float, error: Exception | None = None, result: Any = None) -> None:
        with self.lock:
            existing=self.conn.execute("SELECT status,attempts FROM background_jobs WHERE id=?",(job["id"],)).fetchone()
            if not existing or existing[0]!='running' or int(existing[1])!=int(job["attempts"]):
                return
            if error is not None:
                from app.v3.content_budget import BudgetExhausted
                deferred=getattr(error,'defer_until',None)
                if isinstance(error,BudgetExhausted):
                    from datetime import datetime,timedelta,time as day_time
                    from zoneinfo import ZoneInfo
                    zone=ZoneInfo('Asia/Shanghai')
                    local=datetime.fromtimestamp(current,zone)
                    deferred=datetime.combine(local.date()+timedelta(days=1),day_time(0,0,5),zone).timestamp()
                if isinstance(deferred,(int,float)) and deferred>current:
                    self.conn.execute("UPDATE background_jobs SET status='retry',attempts=MAX(0,attempts-1),run_after=?,lease_until=0,last_error=?,updated_at=? WHERE id=?",
                                      (float(deferred),type(error).__name__,current,job['id']))
                    self.conn.commit()
                    return
                attempts = int(job["attempts"])
                terminal = attempts >= self.max_attempts
                delay = min(3600, 2 ** min(attempts, 10))
                self.conn.execute(
                    "UPDATE background_jobs SET status=?,run_after=?,lease_until=0,last_error=?,updated_at=? WHERE id=?",
                    ("failed" if terminal else "retry", current + delay,
                     type(error).__name__, current, job["id"]),
                )
            else:
                self.conn.execute(
                    "UPDATE background_jobs SET status='done',lease_until=0,last_error='',updated_at=?,result=? WHERE id=?",
                    (current, json.dumps(self._public_result(result)) if job["kind"] == "content_generate" else "{}", job["id"]),
                )
            self.conn.commit()

    def cancel(self,job_id: str) -> bool:
        with self.lock,self.conn:
            return bool(self.conn.execute("UPDATE background_jobs SET status='cancelled',lease_until=0,updated_at=? "
                                          "WHERE id=? AND status IN ('queued','retry','running')",(time.time(),job_id)).rowcount)

    def _claim_is_current(self, job: dict[str, Any]) -> bool:
        with self.lock:
            row = self.conn.execute("SELECT status,attempts FROM background_jobs WHERE id=?", (job["id"],)).fetchone()
            return bool(row and row[0] == "running" and int(row[1]) == int(job["attempts"]))

    def retry(self,job_id: str) -> bool:
        with self.lock,self.conn:
            return bool(self.conn.execute("UPDATE background_jobs SET status='queued',attempts=0,run_after=0,lease_until=0,last_error='',updated_at=? "
                                          "WHERE id=? AND status IN ('retry','failed')",(time.time(),job_id)).rowcount)

    async def run_one_async(
        self, handlers: dict[str, Callable[[dict[str, Any]], Any]], *,
        now: float | None = None, active_calls: int = 0, lease_seconds: float = 120,
    ) -> bool:
        """Await one handler without holding the connection lock across network work."""
        await wait_for_background_capacity()
        claim_task = asyncio.create_task(asyncio.to_thread(
            self._claim, now=now, active_calls=active_calls, lease_seconds=lease_seconds))
        try:
            claimed = await asyncio.shield(claim_task)
        except asyncio.CancelledError:
            claimed = await claim_task
            if claimed is not None:
                await self._finish_async(*claimed, RuntimeError("maintenance_interrupted"))
            raise
        if claimed is None:
            return False
        job, current = claimed
        token = _job_is_current.set(lambda: self._claim_is_current(job))
        try:
            check_job_cancelled()
            handler = handlers.get(str(job["kind"]))
            if handler is None:
                raise KeyError(f"No handler registered for job kind {job['kind']}")
            result = handler(json.loads(job["payload"]))
            if inspect.isawaitable(result):
                result = await result
            check_job_cancelled()
        except asyncio.CancelledError:
            await self._finish_async(job, current, RuntimeError("maintenance_interrupted"))
            raise
        except Exception as exc:
            await self._finish_async(job, current, exc)
        else:
            await self._finish_async(job, current, result=result)
        finally:
            _job_is_current.reset(token)
        return True

    async def _finish_async(self, job: dict[str, Any], current: float,
                            error: Exception | None = None, result: Any = None) -> None:
        task = asyncio.create_task(asyncio.to_thread(self._finish, job, current, error, result))
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise

    def run_one(
        self, handlers: dict[str, Callable[[dict[str, Any]], Any]], *,
        now: float | None = None, active_calls: int = 0, call_budget: int = 1,
        lease_seconds: float = 120,
    ) -> bool:
        """Claim and execute one job; background work pauses at the call budget."""
        claimed = self._claim(now=now, active_calls=active_calls, call_budget=call_budget,
                              lease_seconds=lease_seconds)
        if claimed is None:
            return False
        job, current = claimed
        try:
            handler = handlers.get(str(job["kind"]))
            if handler is None:
                raise KeyError(f"No handler registered for job kind {job['kind']}")
            result = handler(json.loads(job["payload"]))
            if inspect.isawaitable(result):
                result.close()
                raise TypeError("Use run_one_async for asynchronous handlers")
        except Exception as exc:
            self._finish(job, current, exc)
        else:
            self._finish(job, current, result=result)
        return True


async def run_due_jobs(
    conn: sqlite3.Connection,
    handlers: dict[str, Callable[[dict[str, Any]], Any]],
    *, active_calls: int = 0, lock: Any = None,
) -> bool:
    """Integration hook for scheduler ticks; handles at most one low-priority job."""
    return await DurableJobQueue(conn, lock=lock).run_one_async(handlers, active_calls=active_calls)
