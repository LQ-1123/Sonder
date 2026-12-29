"""Offline cross-entry regression tests for terminal friendship decisions."""
import asyncio
import importlib
import json
from types import SimpleNamespace

import pytest
from starlette.requests import Request

from app.v2.db import DB
from app.v3.identity import LOCAL_USER_ID
from app.v3.schema import ensure_schema
from app.v3.service import V3Service


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "0")
    db = DB(str(tmp_path / "decisions.db"))
    db.init()
    ensure_schema(db, seed=True)
    service = V3Service(db, SimpleNamespace(llm=None))
    persona = db.conn.execute("SELECT id FROM personas LIMIT 1").fetchone()[0]
    friend_id = service._ensure_request_friend(LOCAL_USER_ID, persona, "hello")["friend_id"]
    for event_id in ("old", "new"):
        with db._lock, db.conn:
            db.conn.execute(
                "INSERT INTO social_events (id,user_id,persona_id,post_id,event_type,payload,status,is_read,dedupe_key,scheduled_at,created_at)"
                " VALUES (?,?,?,'','friend_request',?,'pending',0,?,'2026-01-01','2026-01-01')",
                (event_id, LOCAL_USER_ID, persona, json.dumps({"message": "hello"}), event_id),
            )
    router = importlib.import_module("app.v2.router")
    async def public(_services, friend):
        return friend
    async def greeting(_services, friend):
        return {"id": "greeting", "friend_id": friend["id"]}
    monkeypatch.setattr(router, "_friend_public", public)
    monkeypatch.setattr(router, "_send_icebreaker", greeting)
    monkeypatch.setattr(router, "_message_public", lambda message: message)
    monkeypatch.setattr(router, "_register_message_media", lambda *args, **kwargs: None)
    request = Request({"type": "http", "app": SimpleNamespace(state=SimpleNamespace(v2=SimpleNamespace(db=db)))})
    yield db, service, persona, friend_id, router, request
    db.close()


def statuses(db):
    return [row[0] for row in db.conn.execute("SELECT status FROM social_events ORDER BY id")]


def test_v2_accept_then_v3_decline_preserves_friend_and_syncs_old_notifications(setup):
    db, service, _, fid, router, request = setup
    asyncio.run(router.accept_friend(request, fid))
    result = service.respond_friend_request(LOCAL_USER_ID, "old", accept=False)
    assert result == {"status": "accepted", "friend_id": fid}
    assert db.get_friend(fid)["status"] == "active"
    assert statuses(db) == ["accepted", "accepted"]
    assert service.unread_event_count(LOCAL_USER_ID) == 0


def test_v3_accept_then_v2_decline_is_terminal(setup):
    db, service, _, fid, router, request = setup
    service.respond_friend_request(LOCAL_USER_ID, "new", accept=True)
    result = asyncio.run(router.decline_friend(request, fid))
    assert result["status"] == "accepted"
    assert db.get_friend(fid)["status"] == "active"
    assert statuses(db) == ["accepted", "accepted"]


def test_v2_decline_then_stale_v3_accept_cannot_recreate_friend(setup):
    db, service, _, fid, router, request = setup
    asyncio.run(router.decline_friend(request, fid))
    assert service.respond_friend_request(LOCAL_USER_ID, "old", accept=True)["status"] == "declined"
    assert db.get_friend(fid) is None
    assert statuses(db) == ["declined", "declined"]


def test_legacy_request_without_relationship_keeps_terminal_decision(setup):
    db, service, _, fid, router, request = setup
    with db._lock, db.conn:
        db.conn.execute("DELETE FROM friendships WHERE friend_id=?", (fid,))
    asyncio.run(router.decline_friend(request, fid))
    assert statuses(db) == ["declined", "declined"]
    assert asyncio.run(router.accept_friend(request, fid))["status"] == "declined"
    assert service.respond_friend_request(LOCAL_USER_ID, "old", accept=True)["status"] == "declined"


def test_v3_decline_then_stale_v2_accept_is_idempotent(setup):
    db, service, _, fid, router, request = setup
    service.respond_friend_request(LOCAL_USER_ID, "old", accept=False)
    result = asyncio.run(router.accept_friend(request, fid))
    assert result["status"] == "declined"
    assert db.get_friend(fid) is None


def test_user_removal_invalidates_old_notifications_but_user_can_add_again(setup):
    db, service, persona, fid, _, _ = setup
    service.respond_friend_request(LOCAL_USER_ID, "old", accept=True)
    assert service.remove_friend(LOCAL_USER_ID, persona)
    assert service.respond_friend_request(LOCAL_USER_ID, "old", accept=True)["status"] == "declined"
    assert db.get_friend(fid) is None
    fresh = service.add_friend(LOCAL_USER_ID, persona)
    assert fresh["friend_id"] != fid
    assert db.get_friend(fresh["friend_id"])["status"] == "active"


def test_future_request_cannot_be_accepted_before_due(setup):
    db, service, _, _, _, _ = setup
    with db._lock, db.conn:
        db.conn.execute("UPDATE social_events SET scheduled_at='2999-01-01' WHERE id='old'")
    assert service.respond_friend_request(LOCAL_USER_ID, "old", accept=True) is None


def test_admin_has_no_friend_removal_route():
    from app.admin.api.users import router
    assert not any("DELETE" in route.methods and "/friends/" in route.path for route in router.routes)


def test_already_processed_legacy_notification_reconciles_when_read(setup):
    db, service, _, fid, _, _ = setup
    with db._lock, db.conn:
        db.conn.execute("UPDATE friendships SET status='accepted' WHERE friend_id=?", (fid,))
        db.conn.execute("UPDATE friends SET status='active' WHERE id=?", (fid,))
        db.conn.execute("UPDATE social_events SET processed_at='2026-01-01'")
    service.list_events(LOCAL_USER_ID)
    assert statuses(db) == ["accepted", "accepted"]
    assert service.unread_event_count(LOCAL_USER_ID) == 0


def test_decisions_are_user_scoped(setup):
    from app.v3.friendship_decisions import decide_friend
    db, service, _, fid, _, _ = setup
    assert decide_friend(db, "another-user", fid, accept=False) is None
    assert service.respond_friend_request("another-user", "old", accept=False) is None
    assert db.get_friend(fid)["status"] == "pending_request"


def test_historical_accept_notification_without_relationship_is_not_success(setup):
    db, service, _, fid, _, _ = setup
    with db._lock, db.conn:
        db.conn.execute("UPDATE social_events SET status='accepted'")
        db.conn.execute("DELETE FROM friendships WHERE friend_id=?", (fid,))
        db.conn.execute("DELETE FROM friends WHERE id=?", (fid,))
    assert service.respond_friend_request(LOCAL_USER_ID, "old", accept=True) == {"status": "declined", "friend_id": ""}


def test_opposite_concurrent_decisions_converge_and_emit_one_refresh(setup):
    from concurrent.futures import ThreadPoolExecutor
    from app.v3.client_api import ensure_client_schema
    from app.v3.friendship_decisions import decide_friend
    db, _, _, fid, _, _ = setup
    ensure_client_schema(db)
    with db._lock, db.conn:
        for event_id in ("old", "new"):
            db.conn.execute("INSERT INTO client_events (id,user_id,type,created_at) VALUES (?,?,'friend_request','2026-01-01')",
                            ("social:" + event_id, LOCAL_USER_ID))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda accept: decide_friend(db, LOCAL_USER_ID, fid, accept=accept), [True, False]))
    assert results[0] == results[1]
    rows = db.conn.execute("SELECT is_read,push_status FROM client_events WHERE id LIKE 'social:%'").fetchall()
    assert all(row["is_read"] == 1 and row["push_status"] == "suppressed" for row in rows)
    assert db.conn.execute("SELECT COUNT(*) FROM client_events WHERE type LIKE 'request_%'").fetchone()[0] == 1
