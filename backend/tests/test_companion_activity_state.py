"""Tests for companion activity pulse store, status sync, and prompt injection."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.v2.audio_store import AudioStore
from app.v2.db import DB
from app.v2.media_store import MediaStore
from app.v2.memory import MemoryManager
from app.v2.router import router as v2_router
from app.v2.services import V2Services
from app.v2.spawner import PersonaSpawner
from app.v3 import accounts, client_api, daily_schedules, penpal, prompt_composer, sleep_chat
from app.v3.identity import reset_current_user, set_current_user
from app.v3.router import router as v3_router
from app.v3.schema import ensure_schema as ensure_v3_schema
from app.v3.service import V3Service


class _DummyLLM:
    uses_mock = True

    async def stream_chat(self, *_args, **_kwargs):
        yield "ok"

    async def complete_json(self, *_args, **_kwargs):
        return {}


class _DummyChat:
    def is_replying(self, _fid: str) -> bool:
        return False

    def replying_started_at(self, _fid: str):
        return None


def _build_env(tmp_path: Path, monkeypatch, *, sleep_enabled: str = "0"):
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    monkeypatch.setenv("SE_SLEEP_CHAT_ENABLED", sleep_enabled)
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")

    db = DB(str(tmp_path / "activity.db"))
    db.init()
    ensure_v3_schema(db, seed=False)
    accounts.ensure_accounts_schema(db)
    penpal.ensure_schema(db)
    sleep_chat.ensure_schema(db)
    daily_schedules.ensure_schema(db)
    client_api.ensure_client_schema(db)

    fake_llm = _DummyLLM()
    engines = SimpleNamespace(
        llm=fake_llm,
        tts=None,
        stt=None,
        settings=SimpleNamespace(data_path=str(tmp_path)),
    )
    services = V2Services(
        db=db,
        engines=engines,
        audio=AudioStore(str(tmp_path / "audio")),
        memory=MemoryManager(db, fake_llm),
        voice=SimpleNamespace(),
        spawner=PersonaSpawner(db, fake_llm),
        chat=_DummyChat(),
        data_dir=str(tmp_path),
        media=MediaStore(str(tmp_path / "media")),
    )
    app = FastAPI()
    app.state.v2 = services
    app.state.v3 = V3Service(db, engines, data_dir=str(tmp_path))
    app.include_router(v2_router)
    app.include_router(v3_router)
    app.include_router(client_api.router)

    client = TestClient(app)
    u1 = client.post("/api/v3/auth/register", json={"device_key": "act-owner-device-1"}).json()
    u2 = client.post("/api/v3/auth/register", json={"device_key": "act-other-device-2"}).json()
    h1 = {"X-User-Id": u1["user_id"], "X-User-Token": u1["token"]}
    h2 = {"X-User-Id": u2["user_id"], "X-User-Token": u2["token"]}
    return SimpleNamespace(db=db, client=client, services=services, u1=u1, u2=u2, h1=h1, h2=h2)


def test_pulse_store_ttl_and_clear():
    from app.v3 import companion_activity

    assert companion_activity.DEFAULT_MICRO_TTL_SECONDS == 120.0
    assert companion_activity.DEFAULT_OVERRIDE_TTL_SECONDS == 300.0

    uid, fid, other_uid = "u_ttl_1", "f_ttl_1", "u_ttl_2"
    companion_activity.clear_friends([fid])
    try:
        t0 = 1_700_000_000.0
        rec = companion_activity.record_pulse(
            uid,
            fid,
            micro_action="tea",
            override_activity="gaming",
            now=t0,
        )
        assert rec["micro_action"]["kind"] == "tea"
        assert rec["micro_action"]["label"] == "刚端起热茶抿了一口"
        assert rec["micro_action"]["active"] is True
        assert rec["micro_action"]["updated_at"] == t0
        assert rec["override_activity"]["activity"] == "gaming"
        assert rec["override_activity"]["updated_at"] == t0

        # Before 120s: both channels present
        before_micro_exp = companion_activity.get_recent(uid, fid, now=t0 + 119.0)
        assert before_micro_exp["micro_action"] is not None
        assert before_micro_exp["override_activity"] is not None

        # At 120s: micro_action expired, override_activity still alive
        at_micro_exp = companion_activity.get_recent(uid, fid, now=t0 + 120.0)
        assert at_micro_exp["micro_action"] is None
        assert at_micro_exp["override_activity"]["activity"] == "gaming"

        # Before 300s: override still alive; at 300s: expired
        assert companion_activity.get_recent(uid, fid, now=t0 + 299.0)["override_activity"] is not None
        assert companion_activity.get_recent(uid, fid, now=t0 + 300.0) == {
            "micro_action": None,
            "override_activity": None,
        }

        # Re-record both and verify independent channel updates + explicit None clear
        companion_activity.record_pulse(uid, fid, micro_action="relaxing", now=t0)
        companion_activity.record_pulse(uid, fid, override_activity="drawing", now=t0)
        both = companion_activity.get_recent(uid, fid, now=t0 + 1.0)
        assert both["micro_action"]["kind"] == "relaxing"
        assert both["micro_action"]["label"] == "刚后靠舒展了一下，看了看窗外"
        assert both["override_activity"]["activity"] == "drawing"

        cleared_micro = companion_activity.record_pulse(uid, fid, micro_action=None, now=t0 + 2.0)
        assert cleared_micro["micro_action"] is None
        assert cleared_micro["override_activity"]["activity"] == "drawing"

        cleared_override = companion_activity.record_pulse(uid, fid, override_activity=None, now=t0 + 3.0)
        assert cleared_override["micro_action"] is None
        assert cleared_override["override_activity"] is None

        # Invalid kinds / activities raise ValueError
        with pytest.raises(ValueError):
            companion_activity.record_pulse(uid, fid, micro_action="dancing", now=t0)
        with pytest.raises(ValueError):
            companion_activity.record_pulse(uid, fid, override_activity="tea", now=t0)

        # clear_friends removes all user entries for that friend_id
        companion_activity.record_pulse(uid, fid, micro_action="tea", now=t0)
        companion_activity.record_pulse(other_uid, fid, override_activity="reading", now=t0)
        companion_activity.clear_friends([fid])
        assert companion_activity.get_recent(uid, fid, now=t0)["micro_action"] is None
        assert companion_activity.get_recent(other_uid, fid, now=t0)["override_activity"] is None
    finally:
        companion_activity.clear_friends([fid])


def test_activity_pulse_route_ownership_and_status_sync(tmp_path, monkeypatch):
    from app.v3 import companion_activity

    env = _build_env(tmp_path, monkeypatch, sleep_enabled="0")
    fid = ""
    try:
        # Daytime in Asia/Shanghai (10:30 CST = 02:30 UTC)
        daytime_utc = datetime(2026, 12, 31, 2, 30, tzinfo=timezone.utc)
        res = penpal.quick_start_companion(
            env.db, env.u1["user_id"], gender="female", request_id="act-qs-1", now=daytime_utc
        )
        fid = res["penpal"]["friend_id"]

        # Non-owner is rejected with 403/404 and does not pollute state
        bad = env.client.post(
            f"/api/v2/friends/{fid}/activity-pulse",
            headers=env.h2,
            json={"micro_action": "tea", "override_activity": "gaming"},
        )
        assert bad.status_code in (403, 404)
        assert companion_activity.get_recent(env.u1["user_id"], fid) == {
            "micro_action": None,
            "override_activity": None,
        }

        # Missing friend returns 404
        missing = env.client.post(
            "/api/v2/friends/does-not-exist/activity-pulse",
            headers=env.h1,
            json={"micro_action": "tea"},
        )
        assert missing.status_code == 404

        # Invalid payload returns 422
        invalid = env.client.post(
            f"/api/v2/friends/{fid}/activity-pulse",
            headers=env.h1,
            json={"override_activity": "tea"},
        )
        assert invalid.status_code == 422

        # Owner posts micro_action + override_activity
        ok = env.client.post(
            f"/api/v2/friends/{fid}/activity-pulse",
            headers=env.h1,
            json={"micro_action": "tea", "override_activity": "drawing"},
        )
        assert ok.status_code == 200, ok.text
        body = ok.json()
        assert body["ok"] is True
        assert body["micro_action"]["kind"] == "tea"
        assert body["override_activity"]["activity"] == "drawing"

        # GET /status returns schedule + pulse even when SE_SLEEP_CHAT_ENABLED=0
        status_resp = env.client.get(f"/api/v2/friends/{fid}/status", headers=env.h1)
        assert status_resp.status_code == 200, status_resp.text
        st = status_resp.json()
        assert "schedule_activity" in st
        assert "next_schedule_activity" in st
        assert st["schedule_activity"] is not None
        assert st["schedule_activity"]["activity"] in daily_schedules.ALLOWED_SCHEDULE_ACTIVITIES
        assert st["micro_action"]["kind"] == "tea"
        assert st["override_activity"]["activity"] == "drawing"

        # Clearing only override keeps micro_action
        clr = env.client.post(
            f"/api/v2/friends/{fid}/activity-pulse",
            headers=env.h1,
            json={"override_activity": None},
        )
        assert clr.status_code == 200
        assert clr.json()["override_activity"] is None
        assert clr.json()["micro_action"]["kind"] == "tea"

        # reset_user_companion clears pulse cache for removed friend
        penpal.reset_user_companion(env.db, env.u1["user_id"])
        assert companion_activity.get_recent(env.u1["user_id"], fid) == {
            "micro_action": None,
            "override_activity": None,
        }
    finally:
        if fid:
            companion_activity.clear_friends([fid])
        env.db.close()


def test_prompt_composer_injects_schedule_and_micro_action_and_handles_db_none(tmp_path, monkeypatch):
    from app.v3 import companion_activity

    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    db = DB(str(tmp_path / "prompt.db"))
    db.init()
    ensure_v3_schema(db, seed=False)
    penpal.ensure_schema(db)
    daily_schedules.ensure_schema(db)

    uid = "u_prompt_act"
    fid = ""
    try:
        # 1. db=None must succeed cleanly without crashing
        bare_friend = {
            "id": "f_bare",
            "name": "桑妮薇娅",
            "archetype_id": "companion_female",
            "language": "zh",
            "reply_language": "zh",
            "timezone": "Asia/Shanghai",
            "total_turns": 1,
            "closeness_level": 1,
        }
        bare_prompt = prompt_composer.compose_prompt(None, bare_friend, user_text="你在干嘛？")
        assert "[Current scene" in bare_prompt.text

        # 2. Living companion with DB schedule + micro-action
        now_utc = datetime.now(timezone.utc)
        res = penpal.quick_start_companion(
            db, uid, gender="female", request_id="p-qs-1", now=now_utc
        )
        fid = res["penpal"]["friend_id"]
        pid = res["penpal"]["persona_id"]
        tok = set_current_user(uid)
        try:
            friend = db.get_friend(fid, owner_user_id=uid)
        finally:
            reset_current_user(tok)

        local_day = now_utc.astimezone(ZoneInfo("Asia/Shanghai")).date().isoformat()
        t_prev = now_utc - timedelta(hours=3)
        t_cur_start = now_utc - timedelta(minutes=30)
        t_cur_end = now_utc + timedelta(minutes=45)
        t_next_end = now_utc + timedelta(hours=2)
        t_sleep_end = now_utc + timedelta(hours=9)
        entries = [
            {
                "id": "se_s0",
                "kind": "sleep",
                "activity": "sleep",
                "title": "休息",
                "start_at": t_prev.isoformat(),
                "end_at": t_cur_start.isoformat(),
            },
            {
                "id": "se_c1",
                "kind": "leisure",
                "activity": "drawing",
                "title": "在素描本上画窗外光影",
                "start_at": t_cur_start.isoformat(),
                "end_at": t_cur_end.isoformat(),
            },
            {
                "id": "se_n1",
                "kind": "leisure",
                "activity": "reading",
                "title": "翻一会儿散文集",
                "start_at": t_cur_end.isoformat(),
                "end_at": t_next_end.isoformat(),
            },
            {
                "id": "se_s1",
                "kind": "sleep",
                "activity": "sleep",
                "title": "休息",
                "start_at": t_next_end.isoformat(),
                "end_at": t_sleep_end.isoformat(),
            },
        ]
        with db._lock, db.conn:
            db.conn.execute(
                "INSERT OR REPLACE INTO role_daily_schedules(persona_id, local_date, timezone, entries, source, generated_at, revision) "
                "VALUES (?,?,?,?,?,?,1)",
                (pid, local_day, "Asia/Shanghai", json.dumps(entries, ensure_ascii=False), "test", now_utc.isoformat()),
            )

        companion_activity.record_pulse(uid, fid, micro_action="tea", label="刚端起热茶抿了一口")
        composed = prompt_composer.compose_prompt(db, friend, user_text="你在干嘛呀？")
        scenario_mod = composed.module("scenario")
        assert scenario_mod is not None
        stext = scenario_mod.text
        assert "在素描本上画窗外光影" in stext
        assert "刚端起热茶抿了一口" in stext
        assert "翻一会儿散文集" in stext
        assert "不要像背诵日程表一样报时" in stext

        # 3. Override activity takes precedence over schedule
        companion_activity.record_pulse(uid, fid, override_activity="gaming", override_label="打两局掌机")
        composed_ov = prompt_composer.compose_prompt(db, friend, user_text="现在呢？")
        ov_text = composed_ov.module("scenario").text
        assert "打两局掌机" in ov_text
        assert "玩掌机" in ov_text
        assert "在素描本上画窗外光影" not in ov_text
        assert "翻一会儿散文集" in ov_text

        # 4. Sleep block injects desk-nap note when no override
        companion_activity.record_pulse(uid, fid, micro_action=None, override_activity=None)
        sleep_entries = [
            {
                "id": "se_sleep_now",
                "kind": "sleep",
                "activity": "sleep",
                "title": "休息",
                "start_at": t_cur_start.isoformat(),
                "end_at": t_cur_end.isoformat(),
            },
            {
                "id": "se_after",
                "kind": "leisure",
                "activity": "laptop",
                "title": "整理这周拍的窗景照片",
                "start_at": t_cur_end.isoformat(),
                "end_at": t_next_end.isoformat(),
            },
        ]
        with db._lock, db.conn:
            db.conn.execute(
                "UPDATE role_daily_schedules SET entries=? WHERE persona_id=? AND local_date=?",
                (json.dumps(sleep_entries, ensure_ascii=False), pid, local_day),
            )
        composed_sleep = prompt_composer.compose_prompt(db, friend, user_text="睡了吗？")
        sleep_text = composed_sleep.module("scenario").text
        assert "原本在书桌边犯困小憩" in sleep_text
    finally:
        if fid:
            companion_activity.clear_friends([fid])
        db.close()
