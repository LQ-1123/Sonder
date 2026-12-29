"""M2 单一笔友一次性捏人、锁定事务、旧入口拦截与 F5 AI 标识测试。"""

from __future__ import annotations

import concurrent.futures
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.v2.audio_store import AudioStore
from app.v2.chat_service import ChatService
from app.v2.db import DB
from app.v2.media_store import MediaStore
from app.v2.memory import MemoryManager
from app.v2.router import router as v2_router
from app.v2.services import V2Services
from app.v2.spawner import PersonaSpawner
from app.v3 import account_deletion, accounts, penpal, prompt_composer
from app.v3.client_api import ensure_client_schema, router as client_router
from app.v3.media_access import ensure_media_schema
from app.v3.router import router as v3_router
from app.v3.schema import ensure_schema
from app.v3.security import register_user
from app.v3.service import V3Service
from app.voice.stt_config import STTConfigStore


class _DummyLLM:
    uses_mock = True

    def health(self) -> dict:
        return {"configured": False, "model": "mock", "mock": True}

    async def stream_chat(self, messages, **kwargs):
        yield "Hi!"

    async def complete_json(self, *args, **kwargs):
        return "{}"


class _DummySTT:
    backend_name = "mock"

    async def transcribe(self, *args, **kwargs):
        return SimpleNamespace(text="hello", language="en", latency_ms=1.0, backend="mock")


class _FailVoice:
    async def synth_to_wav(self, *args, **kwargs):
        raise AssertionError("创建笔友时不应触发 TTS 合成")


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    db = DB(str(tmp_path / "m2.db"))
    db.init()
    ensure_schema(db, seed=False)
    ensure_client_schema(db)
    accounts.ensure_accounts_schema(db)
    ensure_media_schema(db)
    penpal.ensure_schema(db)

    audio = AudioStore(str(tmp_path / "audio"))
    media = MediaStore(str(tmp_path / "media"))
    engines = SimpleNamespace(
        llm=_DummyLLM(),
        stt=_DummySTT(),
        stt_config=STTConfigStore(str(tmp_path)),
        settings=SimpleNamespace(data_path=str(tmp_path)),
    )
    memory = MemoryManager(db, engines.llm)
    voice = _FailVoice()
    spawner = PersonaSpawner(db, engines.llm)
    chat = ChatService(engines, db, memory, voice, spawner, audio, media, memory_idle_s=0)
    services = V2Services(
        db=db,
        engines=engines,
        audio=audio,
        memory=memory,
        voice=voice,
        spawner=spawner,
        chat=chat,
        data_dir=str(tmp_path),
        media=media,
    )
    v3_svc = V3Service(db, engines, str(tmp_path))

    app = FastAPI()
    app.state.v2 = services
    app.state.v3 = v3_svc
    app.state.engines = engines
    app.include_router(v2_router)
    app.include_router(v3_router)
    app.include_router(client_router)
    app.include_router(penpal.router)

    user = register_user(db, "dev_m2_user_1", "Lin")
    headers = {"X-User-Id": user["user_id"], "X-User-Token": user["token"]}
    with TestClient(app) as http:
        yield SimpleNamespace(http=http, db=db, user=user, headers=headers, tmp_path=tmp_path)
    db.close()


def _valid_draft(**overrides) -> dict:
    base = {
        "nickname": "Lukas",
        "country": "Germany",
        "city": "Berlin",
        "language": "de",
        "personality": "冷静直接、带点冷幽默",
        "occupation": "建筑设计师",
        "age": 27,
        "gender": "male",
        "interests": ["咖啡", "骑行"],
        "voice_preference": "warm_male",
        "request_id": "req-create-001",
    }
    base.update(overrides)
    return base


def test_preview_validates_resolves_timezone_and_never_writes_db(env):
    resp = env.http.post("/api/v3/penpal/preview", json=_valid_draft(), headers=env.headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["valid"] is True
    pv = data["preview"]
    assert pv["timezone"] == "Europe/Berlin"
    assert pv["is_ai"] is True
    assert pv["sample_opening"]
    # 预览绝不消耗机会或写库
    assert penpal.get_lock_row(env.db, env.user["user_id"]) is None
    assert env.db.conn.execute("SELECT COUNT(*) FROM friends").fetchone()[0] == 0


def test_unknown_city_requires_explicit_timezone_and_underage_rejected_without_consuming_chance(env):
    # 未知城市未选时区 → 422 timezone_required（绝不静默 UTC）
    bad_tz = env.http.post(
        "/api/v3/penpal/preview",
        json=_valid_draft(city="SmallvilleNowhere", country="Atlantis", timezone=""),
        headers=env.headers,
    )
    assert bad_tz.status_code == 422
    assert bad_tz.json()["code"] == "timezone_required"
    assert bad_tz.json()["field"] == "timezone"

    # 显式补全有效 IANA 时区后通过预览
    ok_tz = env.http.post(
        "/api/v3/penpal/preview",
        json=_valid_draft(city="SmallvilleNowhere", country="Atlantis", timezone="Europe/Berlin"),
        headers=env.headers,
    )
    assert ok_tz.status_code == 200
    assert ok_tz.json()["preview"]["timezone"] == "Europe/Berlin"

    # 未成年笔友被拒绝且不消耗机会
    underage = env.http.post(
        "/api/v3/penpal",
        json=_valid_draft(age=16),
        headers=env.headers,
    )
    assert underage.status_code == 422
    assert underage.json()["field"] == "age"
    assert penpal.get_lock_row(env.db, env.user["user_id"]) is None


def test_create_and_lock_awake_and_sleeping_modes_with_f5_notice(env):
    # 柏林中午 12:00 UTC (13:00 CET) 清醒时段：应有系统 AI 说明 + 笔友文字开场（0 TTS）
    awake_time = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
    res_awake = penpal.create_and_lock(env.db, env.user["user_id"], _valid_draft(), now=awake_time)
    assert res_awake["created"] is True
    assert res_awake["locked"] is True
    assert res_awake["sleeping_on_create"] is False
    fid = res_awake["penpal"]["friend_id"]
    pid = res_awake["penpal"]["persona_id"]

    # persona 是私有笔友状态，不混入广场 active
    p_row = env.db.conn.execute("SELECT status, timezone, voice_preference FROM personas WHERE id=?", (pid,)).fetchone()
    assert p_row["status"] == "private_penpal"
    assert p_row["timezone"] == "Europe/Berlin"
    assert p_row["voice_preference"] == "warm_male"

    # 当日作息已初始化
    sched = env.db.conn.execute("SELECT COUNT(*) FROM role_daily_schedules WHERE persona_id=?", (pid,)).fetchone()[0]
    assert sched == 1

    # 消息包含系统 AI 说明 + 1 条纯文字开场（audio_path 为空）
    msgs = [dict(r) for r in env.db.conn.execute("SELECT * FROM messages WHERE friend_id=? ORDER BY created_at", (fid,))]
    assert len(msgs) == 2
    assert msgs[0]["sender"] == "system" and msgs[0]["msg_type"] == "system"
    assert "AI" in msgs[0]["transcript"]
    assert msgs[1]["sender"] == "friend" and msgs[1]["msg_type"] == "text" and not msgs[1]["audio_path"]

    # 另一位用户在柏林凌晨 02:00 UTC (03:00 CET 睡眠时段) 创建：仅写系统 AI 说明，不发开场回复
    u2 = register_user(env.db, "dev_m2_user_2", "Mei")
    sleep_time = datetime(2026, 12, 29, 2, 0, tzinfo=timezone.utc)
    res_sleep = penpal.create_and_lock(env.db, u2["user_id"], _valid_draft(request_id="req-u2"), now=sleep_time)
    assert res_sleep["sleeping_on_create"] is True
    msgs2 = [dict(r) for r in env.db.conn.execute("SELECT * FROM messages WHERE friend_id=?", (res_sleep["penpal"]["friend_id"],))]
    assert len(msgs2) == 1
    assert msgs2[0]["sender"] == "system" and "AI" in msgs2[0]["transcript"]


def test_lock_idempotency_concurrency_and_bootstrap(env):
    # 首次创建成功
    r1 = env.http.post("/api/v3/penpal", json=_valid_draft(request_id="idem-1"), headers=env.headers)
    assert r1.status_code == 200, r1.text
    fid = r1.json()["penpal"]["friend_id"]

    # 相同 request_id 重放 → 200 幂等返回同一笔友
    r_replay = env.http.post("/api/v3/penpal", json=_valid_draft(request_id="idem-1"), headers=env.headers)
    assert r_replay.status_code == 200
    assert r_replay.json()["idempotent"] is True
    assert r_replay.json()["penpal"]["friend_id"] == fid

    # 新请求企图创建第二位笔友 → 409 Conflict
    r2 = env.http.post("/api/v3/penpal", json=_valid_draft(nickname="Second", request_id="idem-2"), headers=env.headers)
    assert r2.status_code == 409

    # 并发 5 个线程同时对新用户发起创建 → 严格只成功 1 次，其余 4 次被锁定拦截
    u_conc = register_user(env.db, "dev_m2_conc", "Conc")

    def _try_create(idx: int) -> str:
        try:
            penpal.create_and_lock(env.db, u_conc["user_id"], _valid_draft(nickname=f"P{idx}", request_id=f"c-{idx}"))
            return "created"
        except penpal.PenpalLockedError:
            return "locked"

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        outcomes = list(pool.map(_try_create, range(5)))
    assert outcomes.count("created") == 1
    assert outcomes.count("locked") == 4

    # bootstrap 返回 penpal 锁定信息、空 requests，且只包含锁定的笔友
    boot = env.http.get("/api/v3/client/bootstrap", headers=env.headers)
    assert boot.status_code == 200
    bdata = boot.json()
    assert bdata["penpal"]["locked"] is True
    assert bdata["penpal"]["friend_id"] == fid
    assert bdata["requests"] == []
    assert [f["id"] for f in bdata["friends"]] == [fid]


def test_legacy_multi_friend_and_delete_routes_blocked_in_single_penpal_mode(env):
    created = env.http.post("/api/v3/penpal", json=_valid_draft(), headers=env.headers).json()
    fid = created["penpal"]["friend_id"]
    pid = created["penpal"]["persona_id"]

    blocked = [
        env.http.post("/api/v2/friends/discover", json={}, headers=env.headers),
        env.http.post(f"/api/v2/friends/{fid}/accept", headers=env.headers),
        env.http.post(f"/api/v2/friends/{fid}/decline", headers=env.headers),
        env.http.delete(f"/api/v2/friends/{fid}", headers=env.headers),
        env.http.patch(f"/api/v2/friends/{fid}/voice", json={"archetype_id": "en_uk"}, headers=env.headers),
        env.http.post(f"/api/v3/personas/{pid}/friend", json={}, headers=env.headers),
        env.http.delete(f"/api/v3/personas/{pid}/friend", headers=env.headers),
        env.http.post("/api/v3/events/ev-1/accept", headers=env.headers),
        env.http.post("/api/v3/events/ev-1/decline", headers=env.headers),
    ]
    for resp in blocked:
        assert resp.status_code == 403, f"{resp.request.method} {resp.request.url} -> {resp.status_code} {resp.text}"


def test_f5_prompts_honest_ai_penpal_identity_without_evasive_disclaimers():
    friend = {"name": "Lukas", "city": "Berlin", "nationality": "Germany", "reply_language": "de"}
    text_prompt = prompt_composer.compose_prompt(None, friend, user_text="Are you AI?").text
    call_prompt = prompt_composer.compose_call_prompt(None, friend, transcript="Are you AI?").text
    for prompt in (text_prompt, call_prompt):
        assert "AI foreign pen pal" in prompt
        assert "Never deny being AI" in prompt
        assert "otherwise no identity disclaimers" not in prompt
        assert "Don't announce AI identity unprompted" not in prompt


def test_account_deletion_erases_user_penpal_and_private_persona(env):
    account_deletion.ensure_schema(env.db)
    created = penpal.create_and_lock(env.db, env.user["user_id"], _valid_draft())
    uid = env.user["user_id"]
    pid = created["penpal"]["persona_id"]
    fid = created["penpal"]["friend_id"]

    with env.db._lock, env.db.conn:
        env.db.conn.execute("INSERT INTO account_deleted_friends VALUES (?,?)", (fid, uid))
        account_deletion._erase_rows(env.db, uid)

    assert env.db.conn.execute("SELECT COUNT(*) FROM user_penpals WHERE user_id=?", (uid,)).fetchone()[0] == 0
    assert env.db.conn.execute("SELECT COUNT(*) FROM personas WHERE id=?", (pid,)).fetchone()[0] == 0
    assert env.db.conn.execute("SELECT COUNT(*) FROM friends WHERE id=?", (fid,)).fetchone()[0] == 0
