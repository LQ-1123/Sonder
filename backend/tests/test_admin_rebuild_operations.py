import asyncio
import sqlite3
import threading
from types import SimpleNamespace

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient

from app.admin import audit, auth
from app.jobs import DurableJobQueue


def test_running_cancel_stops_next_stage_without_interrupting_current_request(tmp_path):
    from app.jobs import check_job_cancelled, wait_for_background_capacity
    conn = sqlite3.connect(tmp_path / "queue.db", check_same_thread=False)
    queue = DurableJobQueue(conn)
    ident = queue.enqueue("test", {}, dedupe_key="cancel")
    stages = []

    async def handle(_):
        stages.append("paid_request_completed")
        queue.cancel(ident)
        await wait_for_background_capacity()
        check_job_cancelled()
        stages.append("must_not_publish")

    assert asyncio.run(queue.run_one_async({"test": handle}))
    assert stages == ["paid_request_completed"]
    assert queue.get(ident)["status"] == "cancelled"
    # Context must be reset; cancelling one job must not poison later work.
    check_job_cancelled()
    second = queue.enqueue("test", {}, dedupe_key="after")
    asyncio.run(queue.run_one_async({"test": lambda _: stages.append("next")}))
    assert queue.get(second)["status"] == "done"
    conn.close()


def test_audit_records_actual_business_outcome_operation_and_session_actor(tmp_path, monkeypatch):
    monkeypatch.delenv("SE_ADMIN_PASSWORD", raising=False)
    monkeypatch.delenv("SE_ADMIN_TOKEN", raising=False)
    conn = sqlite3.connect(tmp_path / "audit.db", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    db = SimpleNamespace(conn=conn, _lock=threading.RLock())
    app = FastAPI()
    app.state.v2 = SimpleNamespace(db=db)
    router = auth.AuditedAdminRouter(prefix="/api/admin", dependencies=[Depends(auth.require_admin)])

    @router.post("/release/publish")
    def publish():
        return {"ok": False, "issues": ["Do not persist this private error"]}

    @router.post("/llm/discover-models")
    def discover():
        return {"models": ["test"]}

    app.include_router(router)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        assert client.post("/api/admin/release/publish", json={"api_key": "secret"}).status_code == 200
        assert client.post("/api/admin/llm/discover-models").status_code == 200
    rows = audit.list_audit(db)["items"]
    failed = next(row for row in rows if row["target"].endswith("publish"))
    probe = next(row for row in rows if row["target"].endswith("discover-models"))
    assert failed["result"] == "failed"
    assert failed["operation"] == "mutation"
    assert failed["actor"] == "local:127.0.0.1"
    assert probe["operation"] == "probe" and probe["result"] == "succeeded"
    assert "secret" not in str(rows) and "private error" not in str(rows)
    assert len(rows) == 2
    conn.close()


def test_only_public_generation_results_are_exposed_and_survive_restart(tmp_path):
    path = tmp_path / "result.db"
    conn = sqlite3.connect(path)
    queue = DurableJobQueue(conn)
    ident = queue.enqueue("content_generate", {}, dedupe_key="content:result")
    result = {"drafts": 1, "outcomes": [{"persona_id": "p1", "status": "queued", "reason": "ready"}],
              "private_input": "never expose", "api_key": "never expose"}
    queue.run_one({"content_generate": lambda _: result})
    conn.close()
    conn = sqlite3.connect(path)
    restored = DurableJobQueue(conn).get_result(ident)
    assert restored["drafts"] == 1
    assert restored["outcomes"][0]["persona_id"] == "p1"
    assert "never expose" not in str(restored)
    conn.close()


def test_workbench_counts_effective_use_and_missing_media(tmp_path, monkeypatch):
    from app.v2.db import DB
    from app.v3.schema import ensure_schema
    from app.v3 import accounts, engagement, publisher
    from app.admin.api.overview import admin_workbench
    db = DB(str(tmp_path / "workbench.db")); db.init(); ensure_schema(db, seed=True)
    accounts.ensure_accounts_schema(db); engagement.ensure_schema(db); publisher.ensure(db)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO v3_users(id,device_key,token_hash,display_name,created_at) VALUES('u','d','t','Test','2026-11-16')")
        db.conn.execute("INSERT INTO v3_accounts(user_id,email,password_hash,email_verified_at,created_at,updated_at) VALUES('u','test@example.invalid','x','2026-11-16','2026-11-16','2026-11-16')")
        pid = db.conn.execute("SELECT id FROM personas LIMIT 1").fetchone()[0]
        db.conn.execute("INSERT INTO post_queue(id,persona_id,status) VALUES('q',?,'waiting_media')", (pid,))
    engagement.record_action(db, "u", "chat", "m1")
    request = Request({"type":"http", "method":"GET", "path":"/api/admin/workbench", "headers":[], "app":SimpleNamespace(state=SimpleNamespace(v2=SimpleNamespace(db=db)))})
    value = asyncio.run(admin_workbench(request))
    assert value["effective_today"] == 1
    assert value["attention"]["waiting_media"] == 1
    db.close()
