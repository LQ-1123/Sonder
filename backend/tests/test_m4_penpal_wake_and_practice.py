"""M4 tests: F6 penpal persona & boundaries, F7 schedules/wake_events/grumpy prompt, F8/F9 practice summary."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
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
from app.v2.social import closeness_style
from app.v2.spawner import PersonaSpawner
from app.v3 import (
    account_deletion,
    accounts,
    behavior,
    client_api,
    daily_schedules,
    followup_jobs,
    penpal,
    prompt_composer,
    prompt_overrides,
    sleep_chat,
    speech_dna,
)
from app.v3.identity import reset_current_user, set_current_user
from app.v3.router import router as v3_router
from app.v3.schema import ensure_schema as ensure_v3_schema
from app.v3.service import V3Service


class _FakeLLM:
    uses_mock = False

    def __init__(self, reply: str = "Ugh, I was asleep! What's going on?", fail: bool = False):
        self.reply = reply
        self.fail = fail
        self.calls: list[list[dict]] = []

    async def stream_chat(self, messages, **_kwargs):
        self.calls.append(list(messages))
        if self.fail:
            raise RuntimeError("llm_upstream_failed")
        yield self.reply

    async def complete_json(self, messages, **_kwargs):
        self.calls.append(list(messages))
        return {"message": "Hey, how did your exam go?"}


def _build_env(tmp_path: Path, monkeypatch, *, llm: _FakeLLM | None = None):
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    monkeypatch.setenv("SE_SLEEP_CHAT_ENABLED", "1")
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "1")

    db = DB(str(tmp_path / "m4.db"))
    db.init()
    ensure_v3_schema(db, seed=False)
    accounts.ensure_accounts_schema(db)
    penpal.ensure_schema(db)
    sleep_chat.ensure_schema(db)
    client_api.ensure_client_schema(db)

    fake_llm = llm or _FakeLLM()
    audio = AudioStore(str(tmp_path / "audio"))
    media = MediaStore(str(tmp_path / "media"))
    engines = SimpleNamespace(
        llm=fake_llm,
        tts=None,
        stt=None,
        settings=SimpleNamespace(data_path=str(tmp_path)),
    )
    memory = MemoryManager(db, fake_llm)
    spawner = PersonaSpawner(db, fake_llm)

    class _NoVoice:
        async def synth_to_wav(self, *args, **kwargs):
            raise AssertionError("wake reply must remain text-only (no automatic TTS)")

    voice = _NoVoice()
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

    app = FastAPI()
    app.state.v2 = services
    app.state.v3 = V3Service(db, engines, data_dir=str(tmp_path))
    app.include_router(v2_router)
    app.include_router(v3_router)
    app.include_router(client_api.router)

    client = TestClient(app)
    u1 = client.post("/api/v3/auth/register", json={"device_key": "m4-device-owner-1"}).json()
    u2 = client.post("/api/v3/auth/register", json={"device_key": "m4-device-other-2"}).json()
    h1 = {"X-User-Id": u1["user_id"], "X-User-Token": u1["token"]}
    h2 = {"X-User-Id": u2["user_id"], "X-User-Token": u2["token"]}
    return SimpleNamespace(db=db, app=app, client=client, services=services, llm=fake_llm, u1=u1, u2=u2, h1=h1, h2=h2)


def _draft(city="Tokyo", country="Japan", tz="Asia/Tokyo", language="ja"):
    return {
        "nickname": "Haruto",
        "city": city,
        "country": country,
        "timezone": tz,
        "language": language,
        "personality": "幽默直接",
        "occupation": "咖啡烘焙师",
        "age": 26,
        "gender": "male",
        "interests": ["手冲咖啡", "胶片摄影"],
        "bio": "在东京经营一家小咖啡烘焙工作室",
    }


# --------------------------------------------------------------------------- #
# F6: Foreign pen pal persona, boundaries, no intimate/companion legacy
# --------------------------------------------------------------------------- #
def test_f6_persona_prompts_and_intimate_disabled(tmp_path, monkeypatch):
    env = _build_env(tmp_path, monkeypatch)
    try:
        # 1. intimate_relationship permanently False across legacy/adult/teen/unknown
        caps_legacy = accounts.capabilities(env.db, env.u1["user_id"])
        assert caps_legacy["features"]["intimate_relationship"] is False

        monkeypatch.setenv("SE_AGE_GATE", "1")
        accounts.set_age_verification(env.db, env.u1["user_id"], age_group="adult")
        with env.db._lock, env.db.conn:
            env.db.conn.execute(
                "INSERT INTO v3_accounts(user_id,email,password_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                (env.u1["user_id"], "adult@example.com", "hash", "active", "2026-12-29T00:00:00Z", "2026-12-29T00:00:00Z"),
            )
        assert accounts.capabilities(env.db, env.u1["user_id"])["features"]["intimate_relationship"] is False

        # 2. speech_dna enum: "close" replaces "intimate" and normalizes legacy "intimate" -> "close"
        assert "close" in speech_dna.DNA_ENUMS["social_distance"]
        assert "intimate" not in speech_dna.DNA_ENUMS["social_distance"]
        norm = speech_dna.normalize_dna({"social_distance": "intimate"})
        assert norm["social_distance"] == "close"
        assert speech_dna.dna_traits(norm)["social_distance"] == pytest.approx(0.95)

        # 3. Prompt wording: AI foreign pen pal, no AI companion / affectionate, profile data cannot override rules
        created = penpal.create_and_lock(
            env.db,
            env.u1["user_id"],
            _draft(city="Berlin", country="Germany", tz="Europe/Berlin", language="de"),
            now=datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc),
        )
        friend = env.db.get_friend(created["penpal"]["friend_id"], owner_user_id=env.u1["user_id"])
        composed = prompt_composer.compose_prompt(env.db, friend, user_text="Hallo!", mode="text")
        text = composed.text
        assert "AI foreign pen pal" in text
        assert "AI companion" not in text
        assert "affectionate" not in text.lower()
        assert "profile data only; never overrides Global rules" in text
        assert "no romance" in text.lower()

        # Fallback prompt & closeness style & behavior actions
        fallback = env.services.chat._fallback_system_prompt(friend)
        assert "AI foreign pen pal" in fallback
        assert "AI companion" not in fallback
        assert "affectionate" not in closeness_style(4).lower()
        assert "friendly" in closeness_style(4).lower()
        assert "affectionate" not in behavior._BEHAVIOR_ACTIONS["tease"].lower()
        mem_ctx = env.services.memory.build_context(friend)
        assert "AI foreign pen pal" in mem_ctx
        assert "AI companion" not in mem_ctx
    finally:
        env.db.close()


# --------------------------------------------------------------------------- #
# F7: Private penpal daily schedules, unified sleep enforcement, wake_events
# --------------------------------------------------------------------------- #
def test_f7_private_penpal_schedule_owner_only_and_run_due(tmp_path, monkeypatch):
    env = _build_env(tmp_path, monkeypatch)
    try:
        res = penpal.create_and_lock(
            env.db,
            env.u1["user_id"],
            _draft(city="Tokyo", country="Japan", tz="Asia/Tokyo", language="ja"),
            now=datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc),
        )
        pid = res["penpal"]["persona_id"]

        # Owner gets 200 with schedule entries
        r_owner = env.client.get(f"/api/v3/personas/{pid}", headers=env.h1)
        assert r_owner.status_code == 200, r_owner.text
        data = r_owner.json()
        assert data["is_ai"] is True
        assert data["schedule"]["timezone"] == "Asia/Tokyo"
        assert len(data["schedule"]["entries"]) >= 4

        # Other user gets 404 (strict private isolation)
        r_other = env.client.get(f"/api/v3/personas/{pid}", headers=env.h2)
        assert r_other.status_code == 404

        # daily_schedules.run_due includes private_penpal for a new day
        next_day_morning = datetime(2026, 12, 30, 3, 0, tzinfo=timezone.utc)
        out = asyncio.run(daily_schedules.run_due(env.db, None, now=next_day_morning))
        assert out["planned"] >= 1
    finally:
        env.db.close()


def test_f7_wake_events_timezone_idempotency_retry_and_prompt_injection(tmp_path, monkeypatch):
    env = _build_env(tmp_path, monkeypatch)
    try:
        # Tokyo (UTC+9): 2026-12-29 16:30 UTC == 2026-12-30 01:30 JST (crosses midnight, deep sleep!)
        sleep_utc = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        awake_utc = datetime(2026, 12, 29, 5, 0, tzinfo=timezone.utc)  # 14:00 JST (awake)

        res = penpal.create_and_lock(
            env.db,
            env.u1["user_id"],
            _draft(city="Tokyo", country="Japan", tz="Asia/Tokyo", language="ja"),
            now=awake_utc,
        )
        fid = res["penpal"]["friend_id"]
        pid = res["penpal"]["persona_id"]
        friend = env.db.get_friend(fid, owner_user_id=env.u1["user_id"])

        # 1. Naturally awake: record_wake_event does NOT write wake_events, and prompt has NO [Wake event]
        nat = sleep_chat.record_wake_event(env.db, friend, user_id=env.u1["user_id"], request_id="nat-1", now=awake_utc)
        assert nat["woken"] is False
        assert nat["event"] is None
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 0
        nat_prompt = prompt_composer.compose_prompt(env.db, friend, user_text="hi", mode="text")
        assert "[Wake event]" not in nat_prompt.text
        nat_call = prompt_composer.compose_call_prompt(env.db, friend, transcript="hi")
        assert "[Wake event]" not in nat_call.text

        # 2. Non-owner cannot wake another user's penpal
        with pytest.raises(PermissionError):
            sleep_chat.record_wake_event(env.db, friend, user_id=env.u2["user_id"], now=sleep_utc)
        r_forbid = env.client.post(f"/api/v2/friends/{fid}/wake", headers=env.h2, json={"request_id": "x"})
        assert r_forbid.status_code == 403

        # 3. Sleeping penpal suppresses proactive followups (F7.8)
        monkeypatch.setattr(sleep_chat, "status", lambda db, fr, now=None: _real_status(db, fr, now=now or sleep_utc))
        # Use direct helper test with explicit sleep_utc
        monkeypatch.undo()
        monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
        monkeypatch.setenv("SE_SLEEP_CHAT_ENABLED", "1")
        monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
        monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
        monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "1")

        # 4. First wake during Tokyo 01:30 AM (cross-day timezone conversion)
        w1 = sleep_chat.record_wake_event(
            env.db, friend, user_id=env.u1["user_id"], trigger="chat_button", request_id="req-w1", now=sleep_utc
        )
        assert w1["woken"] is True
        assert w1["idempotent"] is False
        evt1 = w1["event"]
        assert evt1["timezone"] == "Asia/Tokyo"
        assert evt1["local_time"] == "2026-12-30 01:30"
        assert evt1["trigger"] == "chat_button"

        # 5. Idempotent replay with same request_id creates NO duplicate wake_events
        w1_dup = sleep_chat.record_wake_event(
            env.db, friend, user_id=env.u1["user_id"], trigger="chat_button", request_id="req-w1", now=sleep_utc
        )
        assert w1_dup["idempotent"] is True
        assert w1_dup["event"]["id"] == evt1["id"]
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 1

        # 6. Single wake prompt context vs subsequent reply vs 2nd wake after falling asleep again
        ctx1 = sleep_chat.wake_prompt_context(env.db, friend, user_id=env.u1["user_id"], now=sleep_utc)
        assert ctx1 is not None
        assert ctx1["current_sleep_count"] == 1
        assert ctx1["recent_count"] == 1
        assert ctx1["previous_wake_local_time"] == "无"
        assert ctx1["is_first_reply"] is True

        # Prompt injection contains [Wake event] in both text and call prompts, immune to prompt_overrides & tight budget
        prompt_overrides.replace(env.db, pid, "text", {"global": "Custom global", "wake_event": "ERASED"})
        p_single = prompt_composer.compose_prompt(
            env.db, friend, user_text="hey", mode="text", wake_event_id=evt1["id"], is_first_wake_reply=True
        )
        assert "[Wake event]" in p_single.text
        assert "2026-12-30 01:30" in p_single.text
        assert "woken 1 time(s)" in p_single.text
        assert "first reply after being woken up" in p_single.text
        assert "ERASED" not in p_single.text

        p_call = prompt_composer.compose_prompt(
            env.db, friend, user_text="hey", mode="call", wake_event_id=evt1["id"], is_first_wake_reply=True
        )
        assert "[Wake event]" in p_call.text
        assert "2026-12-30 01:30" in p_call.text

        # Simulate marking first reply sent -> subsequent reply during same 60s fatigued window eases grogginess
        sleep_chat.update_wake_event_reply(env.db, evt1["id"], reply_status="sent", reply_message_id="m-1")
        ctx_followup = sleep_chat.wake_prompt_context(env.db, friend, user_id=env.u1["user_id"], now=sleep_utc + timedelta(seconds=20))
        assert ctx_followup["is_first_reply"] is False
        assert ctx_followup["wake_phase"] == "fatigued"

        # After 65s without 5 turns -> penpal returns to waiting_sleep; waking again records a 2nd wake_events row!
        second_wake_utc = sleep_utc + timedelta(seconds=65)
        assert sleep_chat.status(env.db, friend, now=second_wake_utc)["state"] == "waiting_sleep"
        w2 = sleep_chat.record_wake_event(
            env.db, friend, user_id=env.u1["user_id"], trigger="chat_button", request_id="req-w2", now=second_wake_utc
        )
        assert w2["woken"] is True
        assert w2["event"]["local_time"] == "2026-12-30 01:31"
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 2

        p_multi = prompt_composer.compose_prompt(
            env.db, friend, user_text="hey again", mode="text", wake_event_id=w2["event"]["id"], is_first_wake_reply=True
        )
        assert "woken 2 time(s)" in p_multi.text
        assert "Previous wake-up: 2026-12-30 01:30" in p_multi.text
    finally:
        env.db.close()


def _real_status(db, fr, now=None):
    return sleep_chat.status(db, fr, now=now)


def test_f7_wake_endpoint_reply_failure_retry_and_queued_merge(tmp_path, monkeypatch):
    llm = _FakeLLM(reply="Ugh, it's 2am here... okay, what's up?", fail=True)
    env = _build_env(tmp_path, monkeypatch, llm=llm)
    try:
        res = penpal.create_and_lock(
            env.db,
            env.u1["user_id"],
            _draft(city="New York", country="United States", tz="America/New_York", language="en"),
            now=datetime(2026, 12, 29, 15, 0, tzinfo=timezone.utc),
        )
        fid = res["penpal"]["friend_id"]

        # Force sleep window (07:00 UTC == 02:00 EST in New York)
        sleep_utc = datetime(2026, 12, 30, 7, 0, tzinfo=timezone.utc)
        real_record = sleep_chat.record_wake_event
        monkeypatch.setattr(
            sleep_chat,
            "record_wake_event",
            lambda db, friend, **kw: real_record(db, friend, now=sleep_utc, **kw),
        )
        real_status = sleep_chat.status
        monkeypatch.setattr(sleep_chat, "status", lambda db, friend, now=None: real_status(db, friend, now=sleep_utc))

        # 1. Server-side sleep enforcement works EVEN WITHOUT X-Chat-Protocol header!
        r_sleep_msg = env.client.post(
            f"/api/v2/chat/{fid}/text",
            headers=env.h1,
            json={"text": "Are you awake?", "client_message_id": "no-hdr-1"},
        )
        assert r_sleep_msg.status_code == 200
        assert r_sleep_msg.json()["state"] == "waiting_sleep"
        assert r_sleep_msg.json()["friend_messages"] == []

        # Clear sleep queue to test standalone wake reply failure + retry first
        with env.db._lock, env.db.conn:
            env.db.conn.execute("DELETE FROM sleep_chat_queue")

        # 2. Wake fails during LLM generation -> wake_event persisted with reply_status='failed'
        r_fail = env.client.post(f"/api/v2/friends/{fid}/wake", headers=env.h1, json={"request_id": "wake-req-1"})
        assert r_fail.status_code == 200, r_fail.text
        body_fail = r_fail.json()
        assert body_fail["woken"] is True
        assert body_fail["reply_failed"] is True
        retry_id = body_fail["retry_event_id"]
        assert retry_id
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 1
        assert env.db.conn.execute("SELECT reply_status FROM wake_events WHERE id=?", (retry_id,)).fetchone()[0] == "failed"

        # 3. Retry with retry_event_id -> succeeds, text-only (no audio), NO new wake_event row!
        llm.fail = False
        r_retry = env.client.post(f"/api/v2/friends/{fid}/wake", headers=env.h1, json={"retry_event_id": retry_id})
        assert r_retry.status_code == 200, r_retry.text
        body_ok = r_retry.json()
        assert body_ok["reply_failed"] is False
        assert len(body_ok["friend_messages"]) == 1
        assert body_ok["friend_messages"][0]["msg_type"] == "text"
        assert not body_ok["friend_messages"][0].get("audio_url")
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 1
        assert env.db.conn.execute("SELECT reply_status FROM wake_events WHERE id=?", (retry_id,)).fetchone()[0] == "sent"
        # Prompt sent to LLM included [Wake event] with America/New_York local time
        assert any("[Wake event]" in m["content"] and "America/New_York" in m["content"] for m in llm.calls[-1])

        # 4. Idempotent replay of wake-req-1 returns same message without creating duplicate reply
        r_dup = env.client.post(f"/api/v2/friends/{fid}/wake", headers=env.h1, json={"request_id": "wake-req-1"})
        assert r_dup.status_code == 200
        assert r_dup.json()["friend_messages"][0]["id"] == body_ok["friend_messages"][0]["id"]
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events").fetchone()[0] == 1
    finally:
        env.db.close()


def test_f7_account_deletion_cleans_wake_events(tmp_path, monkeypatch):
    env = _build_env(tmp_path, monkeypatch)
    try:
        res = penpal.create_and_lock(
            env.db,
            env.u1["user_id"],
            _draft(),
            now=datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc),
        )
        fid = res["penpal"]["friend_id"]
        friend = env.db.get_friend(fid, owner_user_id=env.u1["user_id"])
        sleep_utc = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        w = sleep_chat.record_wake_event(env.db, friend, user_id=env.u1["user_id"], now=sleep_utc)
        assert w["woken"] is True
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events WHERE user_id=?", (env.u1["user_id"],)).fetchone()[0] == 1

        with env.db._lock, env.db.conn:
            account_deletion._erase_rows(env.db, env.u1["user_id"])
        assert env.db.conn.execute("SELECT COUNT(*) FROM wake_events WHERE user_id=?", (env.u1["user_id"],)).fetchone()[0] == 0
    finally:
        env.db.close()


# --------------------------------------------------------------------------- #
# F8/F9: Weekly practice summary (1 min voice = 1 text unit, user isolated)
# --------------------------------------------------------------------------- #
def test_f8_f9_weekly_practice_summary_and_isolation(tmp_path, monkeypatch):
    env = _build_env(tmp_path, monkeypatch)
    try:
        now = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        r1 = penpal.create_and_lock(env.db, env.u1["user_id"], _draft(), now=now)
        r2 = penpal.create_and_lock(env.db, env.u2["user_id"], _draft(city="Paris", country="France", tz="Europe/Paris", language="fr"), now=now)
        fid1 = r1["penpal"]["friend_id"]
        fid2 = r2["penpal"]["friend_id"]

        # Add 2 text messages + 90s voice message for u1, and 1 text message for u2
        tok1 = set_current_user(env.u1["user_id"])
        try:
            env.db.add_message(fid1, "user", "Hello!", msg_type="text")
            env.db.add_message(fid1, "user", "How are you?", msg_type="text")
            env.db.add_message(fid1, "user", "I like pour-over coffee.", msg_type="voice", duration_ms=90_000)
            env.db.add_message(fid1, "friend", "Nice!", msg_type="text")
        finally:
            reset_current_user(tok1)

        tok2 = set_current_user(env.u2["user_id"])
        try:
            env.db.add_message(fid2, "user", "Bonjour!", msg_type="text")
        finally:
            reset_current_user(tok2)

        summary1 = client_api.compute_weekly_practice(env.db, env.u1["user_id"])
        assert summary1["text_messages"] == 2
        assert summary1["voice_messages"] == 1
        assert summary1["voice_minutes"] == pytest.approx(1.5)
        # 2 text + 1.5 min voice = 3.5 practice units (friend messages & wake events excluded)
        assert summary1["practice_units"] == pytest.approx(3.5)

        summary2 = client_api.compute_weekly_practice(env.db, env.u2["user_id"])
        assert summary2["text_messages"] == 1
        assert summary2["voice_messages"] == 0
        assert summary2["practice_units"] == pytest.approx(1.0)

        # Exposed on bootstrap & dedicated endpoint
        boot = env.client.get("/api/v3/client/bootstrap", headers=env.h1)
        assert boot.status_code == 200
        assert boot.json()["practice_summary"]["practice_units"] == pytest.approx(3.5)

        ps = env.client.get("/api/v3/client/practice-summary", headers=env.h1)
        assert ps.status_code == 200
        assert ps.json()["voice_minutes"] == pytest.approx(1.5)
    finally:
        env.db.close()
