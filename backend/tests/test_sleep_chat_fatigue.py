"""Tests for 60s fatigue window, 5-turn insomnia promotion, low willingness, and event isolation."""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from app.v2.db import DB
from app.v3 import daily_schedules, emotion, penpal, privacy, sleep_chat
from app.v3.identity import reset_current_user, set_current_user
from app.v3.schema import ensure_schema as ensure_v3_schema


def _make_db(tmp_path: Path, monkeypatch) -> DB:
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    monkeypatch.setenv("SE_SLEEP_CHAT_ENABLED", "1")
    monkeypatch.delenv("SE_WAKE_FATIGUE_SECONDS", raising=False)
    monkeypatch.delenv("SE_WAKE_INSOMNIA_TURNS", raising=False)
    monkeypatch.delenv("SE_WAKE_INSOMNIA_IDLE_SECONDS", raising=False)
    monkeypatch.delenv("SE_WAKE_LOW_WILLINGNESS_THRESHOLD", raising=False)

    db = DB(str(tmp_path / "fatigue.db"))
    db.init()
    ensure_v3_schema(db, seed=False)
    penpal.ensure_schema(db)
    privacy.ensure_privacy_schema(db)
    sleep_chat.ensure_schema(db)
    return db


def _create_penpal_friend(db: DB, user_id: str, sleep_utc: datetime):
    draft = {
        "nickname": "Haruto",
        "city": "Tokyo",
        "country": "Japan",
        "timezone": "Asia/Tokyo",
        "language": "ja",
        "personality": "calm",
        "occupation": "designer",
        "age": 26,
        "gender": "male",
        "interests": ["coffee"],
        "bio": "Quiet designer in Tokyo.",
        "request_id": f"req-{user_id}",
    }
    res = penpal.create_and_lock(db, user_id, draft, now=sleep_utc)
    fid = res["penpal"]["friend_id"]
    pid = res["penpal"]["persona_id"]
    friend = db.get_friend(fid, owner_user_id=user_id)
    assert friend is not None
    # Verify Tokyo 01:30 is in a sleep block
    cur = daily_schedules.get_current(db, pid, now=sleep_utc)
    assert cur is not None and cur["kind"] == "sleep"
    return friend, cur


def _create_non_penpal_friend(db: DB, user_id: str, sleep_utc: datetime):
    pid = "p_shared_test"
    now_iso = sleep_utc.isoformat()
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO personas(id, nickname, city, country, timezone, language, occupation, emotion_state, created_at) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (pid, "SharedPeer", "Tokyo", "Japan", "Asia/Tokyo", "en", "writer", json.dumps({"mood": "calm", "energy": 0.72, "stress": 0.25, "social_battery": 0.75, "updated_at": now_iso}), now_iso),
        )
    # Give the shared persona a sleep block covering sleep_utc
    day_end = sleep_utc + timedelta(hours=5)
    day_start = sleep_utc - timedelta(hours=2)
    daily_schedules.ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO role_daily_schedules(persona_id, local_date, timezone, entries, source, generated_at) VALUES(?,?,?,?,?,?)",
            (
                pid,
                "2026-12-30",
                "Asia/Tokyo",
                json.dumps(
                    [
                        {
                            "id": "se_shared_sleep",
                            "kind": "sleep",
                            "title": "Sleeping",
                            "start_at": day_start.isoformat(),
                            "end_at": day_end.isoformat(),
                        }
                    ]
                ),
                "test",
                now_iso,
            ),
        )
    token = set_current_user(user_id)
    try:
        friend = db.create_friend(
            {"name": "SharedPeer", "persona_id": pid, "timezone": "Asia/Tokyo", "owner_user_id": user_id}
        )
    finally:
        reset_current_user(token)
    return friend, pid


def test_fatigue_fixed_60s_window_resleeps_without_5_turns(tmp_path, monkeypatch):
    db = _make_db(tmp_path, monkeypatch)
    try:
        # 2026-12-29 16:30 UTC == 2026-12-30 01:30 JST (sleeping)
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_fatigue_1"
        friend, _ = _create_penpal_friend(db, uid, t0)

        w = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="w1", now=t0)
        assert w["woken"] is True
        expected_until = (t0 + timedelta(seconds=60)).isoformat()
        assert w["state"]["wake_phase"] == "fatigued"
        assert w["state"]["wake_until"] == expected_until
        assert w["state"]["wake_turns"] == 0
        assert w["state"]["insomnia_turns_target"] == 5
        assert w["state"]["insomnia_recorded"] is False

        # 4 turns inside the 60s window must NOT extend wake_until
        for offset in (10, 20, 35, 50):
            st = sleep_chat.touch(db, friend, now=t0 + timedelta(seconds=offset), count_turn=True)
            assert st["wake_phase"] == "fatigued"
            assert st["wake_until"] == expected_until

        s55 = sleep_chat.status(db, friend, now=t0 + timedelta(seconds=55))
        assert s55["state"] == "awake"
        assert s55["wake_phase"] == "fatigued"
        assert s55["wake_turns"] == 4
        assert s55["wake_until"] == expected_until

        # At +60s (inclusive boundary): status() agrees with touch() that the 5th turn is admitted
        s60 = sleep_chat.status(db, friend, now=t0 + timedelta(seconds=60))
        assert s60["state"] == "awake"
        assert s60["wake_phase"] == "fatigued"

        # At +61s without a 5th turn: back to waiting_sleep and late touch must NOT promote
        s61 = sleep_chat.status(db, friend, now=t0 + timedelta(seconds=61))
        assert s61["state"] == "waiting_sleep"
        assert s61["wake_phase"] == "none"
        late = sleep_chat.touch(db, friend, now=t0 + timedelta(seconds=61), count_turn=True)
        assert late["state"] == "waiting_sleep"
        assert late["wake_phase"] == "none"
        assert db.conn.execute("SELECT COUNT(*) FROM sleep_insomnia_events").fetchone()[0] == 0
    finally:
        db.close()


def test_five_turns_within_60s_promotes_to_insomnia_30m_idle_and_records_events(tmp_path, monkeypatch):
    db = _make_db(tmp_path, monkeypatch)
    try:
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_insomnia_1"
        friend, cur = _create_penpal_friend(db, uid, t0)
        sleep_end = datetime.fromisoformat(cur["end_at"])

        sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="w1", now=t0)
        for offset in (5, 15, 30, 45):
            sleep_chat.touch(db, friend, now=t0 + timedelta(seconds=offset), count_turn=True)

        # Exactly at +60s (inclusive boundary) the 5th turn promotes to insomnia
        t_promote = t0 + timedelta(seconds=60)
        promoted = sleep_chat.touch(db, friend, now=t_promote, count_turn=True)
        assert promoted["state"] == "awake"
        assert promoted["wake_phase"] == "insomnia"
        assert promoted["insomnia_recorded"] is True
        assert promoted["wake_until"] == (t_promote + timedelta(seconds=1800)).isoformat()

        # Touching every 20m keeps awake past old 2h cap up until sleep_end
        last_touch = t_promote
        for minutes in (20, 40, 60, 80, 100, 120, 140):
            candidate = t_promote + timedelta(minutes=minutes)
            if candidate >= sleep_end:
                break
            st = sleep_chat.touch(db, friend, now=candidate, count_turn=True)
            assert st["state"] == "awake"
            assert st["wake_phase"] == "insomnia"
            last_touch = candidate

        # 30m idle after last_touch -> back to waiting_sleep (unless already past sleep_end)
        if last_touch + timedelta(minutes=31) < sleep_end:
            idle_st = sleep_chat.status(db, friend, now=last_touch + timedelta(minutes=31))
            assert idle_st["state"] == "waiting_sleep"
            assert idle_st["wake_phase"] == "none"

        # Exactly 1 insomnia event and 1 exclusive penpal persona_events row
        insomnia_rows = db.conn.execute("SELECT * FROM sleep_insomnia_events WHERE friend_id=?", (friend["id"],)).fetchall()
        assert len(insomnia_rows) == 1
        pe_rows = db.conn.execute(
            "SELECT * FROM persona_events WHERE persona_id=? AND source_type='sleep_insomnia'",
            (friend["persona_id"],),
        ).fetchall()
        assert len(pe_rows) == 1
        assert pe_rows[0]["event_status"] == "completed"

        # Friend deletion cascades sleep_insomnia_events
        db.delete_friend(friend["id"])
        assert db.conn.execute("SELECT COUNT(*) FROM sleep_insomnia_events").fetchone()[0] == 0
    finally:
        db.close()


def test_low_willingness_threshold_isolates_emotion_and_non_penpal_events(tmp_path, monkeypatch):
    db = _make_db(tmp_path, monkeypatch)
    try:
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_low_will"
        friend, pid = _create_non_penpal_friend(db, uid, t0)

        before_public_emotion = db.conn.execute(
            "SELECT emotion_state FROM personas WHERE id=?", (pid,)
        ).fetchone()[0]
        base_state = emotion.normalize_state(json.loads(before_public_emotion))

        # Wake #1 & #2: low_willingness stays False
        w1 = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="lw-1", now=t0)
        assert w1["state"]["wake_count"] == 1
        assert w1["state"]["low_willingness"] is False

        t2 = t0 + timedelta(seconds=65)
        w2 = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="lw-2", now=t2)
        assert w2["state"]["wake_count"] == 2
        assert w2["state"]["low_willingness"] is False

        # Wake #3 (> 2 threshold): low_willingness flips True, private emotion drops, public unchanged
        t3 = t2 + timedelta(seconds=65)
        w3 = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="lw-3", now=t3)
        assert w3["state"]["wake_count"] == 3
        assert w3["state"]["low_willingness"] is True

        private_emo = privacy.get_user_persona_emotion(db, uid, pid)
        assert private_emo
        assert private_emo["energy"] == pytest.approx(max(0.0, base_state["energy"] - 0.18), abs=0.002)
        assert private_emo["social_battery"] == pytest.approx(max(0.0, base_state["social_battery"] - 0.22), abs=0.002)
        assert private_emo["stress"] == pytest.approx(min(1.0, base_state["stress"] + 0.10), abs=0.002)

        after_public_emotion = db.conn.execute(
            "SELECT emotion_state FROM personas WHERE id=?", (pid,)
        ).fetchone()[0]
        assert after_public_emotion == before_public_emotion

        # Non-penpal persona promoting to insomnia writes sleep_insomnia_events but NOT persona_events
        for i in range(5):
            sleep_chat.touch(db, friend, now=t3 + timedelta(seconds=5 * (i + 1)), count_turn=True)
        assert db.conn.execute("SELECT COUNT(*) FROM sleep_insomnia_events WHERE friend_id=?", (friend["id"],)).fetchone()[0] == 1
        assert db.conn.execute("SELECT COUNT(*) FROM persona_events WHERE persona_id=? AND source_type='sleep_insomnia'", (pid,)).fetchone()[0] == 0

        # After natural wake (past sleep_end): low_willingness & wake_count reset
        after_sleep = t0 + timedelta(hours=6)
        nat = sleep_chat.status(db, friend, now=after_sleep)
        assert nat["state"] == "awake"
        assert nat["wake_phase"] == "none"
        assert nat["wake_count"] == 0
        assert nat["low_willingness"] is False
    finally:
        db.close()


def test_legacy_sleep_chat_wakes_migration_fallback(tmp_path, monkeypatch):
    db = _make_db(tmp_path, monkeypatch)
    try:
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_legacy"
        friend, cur = _create_penpal_friend(db, uid, t0)

        with db._lock, db.conn:
            db.conn.execute(
                "INSERT INTO sleep_chat_wakes(user_id, friend_id, sleep_start, started, touched, wake_started, phase, window_turns, insomnia_at, active_wake_event_id) "
                "VALUES(?,?,?,?,?,0,'',0,0,'')",
                (uid, friend["id"], cur["start_at"], t0.timestamp(), t0.timestamp()),
            )

        inside = sleep_chat.status(db, friend, now=t0 + timedelta(seconds=20))
        assert inside["state"] == "awake"
        assert inside["wake_phase"] == "fatigued"
        assert inside["wake_until"] == (t0 + timedelta(seconds=60)).isoformat()

        expired = sleep_chat.status(db, friend, now=t0 + timedelta(seconds=65))
        assert expired["state"] == "waiting_sleep"
        assert expired["wake_phase"] == "none"
    finally:
        db.close()


def test_wake_prompt_variants_for_fatigued_insomnia_and_low_willingness(tmp_path, monkeypatch):
    from app.v3 import prompt_composer

    db = _make_db(tmp_path, monkeypatch)
    try:
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_prompt_vars"
        friend, _ = _create_penpal_friend(db, uid, t0)

        w1 = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="pv-1", now=t0)
        real_status = sleep_chat.status
        t_eval = t0 + timedelta(seconds=10)
        monkeypatch.setattr(sleep_chat, "status", lambda d, f, now=None: real_status(d, f, now=t_eval))

        # 1. Fatigued state (text & call)
        for mode in ("text", "call"):
            p = prompt_composer.compose_prompt(
                db, friend, user_text="hey", mode=mode, wake_event_id=w1["event"]["id"], is_first_wake_reply=True
            )
            assert "[Wake event]" in p.text
            assert "very sleepy" in p.text.lower() or "fall back asleep" in p.text.lower()
            assert "Never insult, attack, or guilt-trip" in p.text

        # 2. Low willingness (> 2 wakes) while fatigued
        t2 = t0 + timedelta(seconds=65)
        sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="pv-2", now=t2)
        t3 = t2 + timedelta(seconds=65)
        w3 = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="pv-3", now=t3)
        t_eval = t3 + timedelta(seconds=10)

        for mode in ("text", "call"):
            p_low = prompt_composer.compose_prompt(
                db, friend, user_text="you up?", mode=mode, wake_event_id=w3["event"]["id"], is_first_wake_reply=False
            )
            assert "low" in p_low.text.lower() and "willingness" in p_low.text.lower()
            assert "Never insult, attack, or guilt-trip" in p_low.text

        # 3. Insomnia after 5 turns within 60s
        for i in range(5):
            sleep_chat.touch(db, friend, now=t3 + timedelta(seconds=5 * (i + 1)), count_turn=True)
        t_eval = t3 + timedelta(seconds=30)
        ins_local = db.conn.execute(
            "SELECT local_time FROM sleep_insomnia_events WHERE friend_id=?", (friend["id"],)
        ).fetchone()[0]

        for mode in ("text", "call"):
            p_ins = prompt_composer.compose_prompt(
                db, friend, user_text="still there?", mode=mode, wake_event_id=w3["event"]["id"], is_first_wake_reply=False
            )
            assert "wide awake" in p_ins.text.lower()
            assert "can't fall back asleep" in p_ins.text.lower() or "unable to fall back asleep" in p_ins.text.lower()
            assert ins_local in p_ins.text
            assert "Never insult, attack, or guilt-trip" in p_ins.text
    finally:
        db.close()


def test_single_turn_counting_for_voice_image_and_pending_queue(tmp_path, monkeypatch):
    import asyncio
    from types import SimpleNamespace
    from app.v2.audio_store import AudioStore
    from app.v2.chat_service import ChatService
    from app.v2.media_store import MediaStore
    from app.v2.memory import MemoryManager
    from app.v2.spawner import PersonaSpawner

    db = _make_db(tmp_path, monkeypatch)
    try:
        t0 = datetime(2026, 12, 29, 16, 30, tzinfo=timezone.utc)
        uid = "u_single_count"
        friend, _ = _create_penpal_friend(db, uid, t0)

        class _FakeLLM:
            uses_mock = False
            async def complete(self, *_a, **_kw):
                return "ok"
            async def stream_chat(self, *_a, **_kw):
                yield "ok"

        audio = AudioStore(str(tmp_path / "audio"))
        media = MediaStore(str(tmp_path / "media"))
        fake_llm = _FakeLLM()
        engines = SimpleNamespace(llm=fake_llm, tts=None, stt=None, settings=SimpleNamespace(data_path=str(tmp_path)))
        class _NoVoice:
            async def synth_to_wav(self, *args, **kwargs):
                return None

        chat = ChatService(engines, db, MemoryManager(db, fake_llm), _NoVoice(), PersonaSpawner(db, fake_llm), audio, media, memory_idle_s=0)

        real_touch = sleep_chat.touch
        touch_calls: list[bool] = []
        monkeypatch.setattr(sleep_chat, "touch", lambda d, f, now=None, count_turn=True: (touch_calls.append(count_turn), real_touch(d, f, now=t0 + timedelta(seconds=10), count_turn=count_turn))[1])
        real_status = sleep_chat.status
        monkeypatch.setattr(sleep_chat, "status", lambda d, f, now=None: real_status(d, f, now=now or (t0 + timedelta(seconds=10))))
        monkeypatch.setattr(audio, "decode_upload", lambda *_a, **_kw: {"pcm16": b"pcm", "duration_ms": 200, "audio_filename": "v.wav"})
        monkeypatch.setattr(media, "save_image", lambda *_a, **_kw: "i.jpg")

        async def _fake_transcribe(*_a, **_kw):
            return "hello voice", {"backend": "fake"}

        async def _fake_reply(*_a, **_kw):
            return "hi there"

        monkeypatch.setattr(chat, "_transcribe", _fake_transcribe)
        monkeypatch.setattr(chat, "_llm_reply", _fake_reply)
        monkeypatch.setattr(chat, "_llm_reply_with_image", _fake_reply)
        monkeypatch.setattr(chat, "_moderate_message", lambda *_a, **_kw: asyncio.sleep(0))

        async def _run():
            token = set_current_user(uid)
            try:
                w = sleep_chat.record_wake_event(db, friend, user_id=uid, request_id="sc-1", now=t0)

                # 0. Wake initial grumpy reply does NOT count as a user turn
                touch_calls.clear()
                await chat.generate_wake_reply(friend, wake_event=w["event"])
                assert touch_calls.count(True) == 0

                # 1. One voice turn -> exactly 1 counted touch
                touch_calls.clear()
                await chat.handle_voice(friend["id"], b"bytes", "v.wav", client_message_id="sc-voice-1", sleep_protocol=True)
                assert touch_calls.count(True) == 1

                # 2. One image turn (no pending queue) -> exactly 1 counted touch
                touch_calls.clear()
                await chat.handle_image(friend["id"], b"img", "i.jpg", "image/jpeg", "pic", client_message_id="sc-img-1", sleep_protocol=True)
                assert touch_calls.count(True) == 1

                # 3. One image turn while pending queue exists -> routed to _sleep_turn, still exactly 1 counted touch
                sleep_chat.record(db, friend, "queued note", client_message_id="sc-queued-1")
                touch_calls.clear()
                await chat.handle_image(friend["id"], b"img", "i2.jpg", "image/jpeg", "pic2", client_message_id="sc-img-2", sleep_protocol=True)
                assert touch_calls.count(True) == 1
            finally:
                reset_current_user(token)
                await chat.aclose()

        asyncio.run(_run())
        assert sleep_chat.status(db, friend, now=t0 + timedelta(seconds=15))["wake_turns"] == 3
    finally:
        db.close()
