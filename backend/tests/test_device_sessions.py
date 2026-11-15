"""Push ownership follows the authenticated session, including explicit logout."""
from types import SimpleNamespace
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import accounts
from app.v3.client_api import router, ensure_client_schema
from app.v3.accounts_router import router as auth_router


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "1")
    db = DB(str(tmp_path / "bindings.db")); db.init(); ensure_schema(db, seed=False)
    accounts.ensure_accounts_schema(db); ensure_client_schema(db)
    headers = []
    for uid in ("u_alice", "u_bob"):
        with db._lock, db.conn:
            db.conn.execute("INSERT INTO v3_users(id) VALUES (?)", (uid,))
            db.conn.execute("INSERT INTO v3_accounts(user_id,email,password_hash,email_verified_at,created_at,updated_at) VALUES (?,?,'','verified','','')", (uid, uid + "@example.com"))
        session = accounts.create_session(db, uid)
        headers.append({"X-Session-Token": session["session_token"]})
    app = FastAPI(); app.state.v2 = SimpleNamespace(db=db)
    app.include_router(router); app.include_router(auth_router)
    with TestClient(app) as client:
        yield client, db, headers
    db.close()


def test_account_switch_takes_over_push_binding(env):
    """同一台手机换账号登录（旧账号未登出）：有效会话直接接管推送绑定。

    registration_id 是设备的物理标识，推送通道跟随当前登录会话
    （last-claim-wins）；否则换号后新账号永远 409、后端看不到设备。
    """
    client, db, (alice, bob) = env
    body = {"registration_id": "registration-12345", "platform": "android"}
    assert client.post("/api/v3/client/devices", headers=alice, json=body).status_code == 200
    assert client.post("/api/v3/client/devices", headers=bob, json=body).status_code == 200
    assert db.conn.execute("SELECT user_id FROM client_devices").fetchone()[0] == "u_bob"
    binding = db.conn.execute(
        "SELECT user_id FROM client_device_sessions WHERE registration_id=?",
        ("registration-12345",),
    ).fetchone()
    assert binding[0] == "u_bob"
    # 旧账号在这台手机上重新登录也能拿回推送通道
    assert client.post("/api/v3/client/devices", headers=alice, json=body).status_code == 200
    assert db.conn.execute("SELECT user_id FROM client_devices").fetchone()[0] == "u_alice"


def test_client_telemetry_is_authenticated_allowlisted_and_device_deduplicated(env):
    from app.v3 import engagement
    client, db, (alice, bob) = env
    body = {"device_id": "installation-1234", "platform": "android", "app_version": "4.3.0",
            "notification_permission": "denied", "secret": "NEVER-STORED"}
    assert client.post("/api/v3/client/telemetry", json=body).status_code == 401
    assert client.post("/api/v3/client/telemetry", headers=alice, json=body).status_code == 200
    body["app_version"] = "4.3.1"
    body["notification_permission"] = "granted"
    assert client.post("/api/v3/client/telemetry", headers=alice, json=body).status_code == 200
    result = engagement.user_rollup(db, "u_alice")
    assert len(result["devices"]) == 1 and result["devices"][0]["app_version"] == "4.3.1"
    assert "NEVER-STORED" not in str([dict(row) for row in db.conn.execute("SELECT * FROM engagement_devices")])
    assert engagement.user_rollup(db, "u_bob")["devices"] == []
    body["notification_permission"] = "token"
    assert client.post("/api/v3/client/telemetry", headers=alice, json=body).status_code == 422
    assert client.post("/api/v3/client/engagement/feed", headers=alice, json={"session_id": "feed-session-123", "active": True}).status_code == 200
    assert engagement.user_rollup(db, "u_alice")["effective_days_7"] == 0


def test_logout_releases_binding_for_next_login(env):
    client, db, (alice, bob) = env
    body = {"registration_id": "registration-12345", "platform": "android"}
    assert client.post("/api/v3/client/devices", headers=alice, json=body).status_code == 200
    assert client.post("/api/v3/auth/logout", headers=alice).status_code == 200
    assert client.post("/api/v3/client/devices", headers=bob, json=body).status_code == 200
    assert db.conn.execute("SELECT user_id FROM client_devices").fetchone()[0] == "u_bob"


def test_revoke_all_releases_all_that_accounts_devices(env):
    client, db, (alice, bob) = env
    for number, headers in enumerate((alice, bob)):
        assert client.post("/api/v3/client/devices", headers=headers,
                           json={"registration_id":f"registration-{number}12345"}).status_code == 200
    assert client.post("/api/v3/auth/logout-all", headers=alice).status_code == 200
    rows = db.conn.execute("SELECT user_id FROM client_devices").fetchall()
    assert [r[0] for r in rows] == ["u_bob"]


def test_revoked_event_ticket_cannot_open_a_socket(env):
    from starlette.websockets import WebSocketDisconnect
    client, db, (alice, bob) = env
    ticket = client.post("/api/v3/client/event-ticket", headers=alice).json()["ticket"]
    client.post("/api/v3/auth/logout", headers=alice)
    with client.websocket_connect("/api/v3/client/events") as ws:
        ws.send_json({"type":"auth", "ticket":ticket, "last_sequence":0})
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_account_activity_updates_user_and_session_list_marks_current(env):
    client, db, (alice, bob) = env
    with db._lock, db.conn:
        db.conn.execute("UPDATE v3_users SET last_seen_at='2000-01-01' WHERE id='u_alice'")
    assert client.get("/api/v3/client/preferences", headers=alice).status_code == 200
    assert db.conn.execute("SELECT last_seen_at FROM v3_users WHERE id='u_alice'").fetchone()[0] != "2000-01-01"
    sessions = client.get("/api/v3/auth/sessions", headers=alice).json()["items"]
    assert len(sessions) == 1 and sessions[0]["current"] is True
