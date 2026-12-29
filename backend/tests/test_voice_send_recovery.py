"""Voice retries retain accepted recordings and expose only safe failure metadata."""
from __future__ import annotations

import asyncio
import io
import logging
import wave
from types import SimpleNamespace

import pytest

from backend.tests.test_chat_idempotency import _client
from app.capacity import CapacityError
from app.v3 import quality_engine
from app.voice.stt import Transcript


@pytest.fixture
async def voice_chat(tmp_path):
    _, services, db = _client(tmp_path)
    friend = db.create_friend({"name": "Friend", "reply_language": "en"})

    async def transcribe(*args, **kwargs):
        return Transcript("The original recording.", backend="fixture")

    services.engines.stt = SimpleNamespace(transcribe=transcribe)
    try:
        yield services.chat, friend, db
    finally:
        await services.chat.aclose()
        db.close()


def recording():
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(b"\0\0" * 1600)
    return buffer.getvalue()


@pytest.mark.parametrize("sleep_protocol", [False, True])
async def test_retry_after_reply_failure_reuses_saved_voice_without_stt(voice_chat, monkeypatch, sleep_protocol):
    chat, friend, db = voice_chat
    client_id = "voice-recovery-001"

    async def failed_reply(*args, **kwargs):
        raise quality_engine.QualityUnavailable()

    monkeypatch.setattr(chat, "_llm_reply", failed_reply)
    with pytest.raises(quality_engine.QualityUnavailable):
        await chat.handle_voice(friend["id"], recording(), "voice.wav",
                                client_message_id=client_id, sleep_protocol=sleep_protocol)
    saved = db.get_message_by_client_id(friend["id"], client_id)
    assert saved and saved["audio_path"] and saved["transcript"] == "The original recording."
    captured = []

    async def recovered_reply(friend, text, *args, **kwargs):
        captured.append(text)
        return "I heard you."

    def must_not_decode(*args, **kwargs):
        pytest.fail("A saved recording must not be decoded or transcribed again")

    monkeypatch.setattr(chat, "_llm_reply", recovered_reply)
    monkeypatch.setattr(chat.audio, "decode_upload", must_not_decode)
    result = await chat.handle_voice(friend["id"], b"unusable retry body", "voice.webm",
                                   duration_ms=9999, client_message_id=client_id,
                                   sleep_protocol=sleep_protocol)
    assert result["user_message"]["id"] == saved["id"]
    assert result["user_message"]["audio_path"] == saved["audio_path"]
    assert result["user_message"]["duration_ms"] == saved["duration_ms"] == 100
    assert captured == [saved["transcript"]]
    assert [m["sender"] for m in db.list_messages(friend["id"])] == ["user", "friend"]
    assert db.get_friend(friend["id"])["total_turns"] == 1


@pytest.mark.parametrize("sleep_protocol", [False, True])
async def test_retry_of_completed_voice_returns_existing_reply_without_stt(voice_chat, monkeypatch, sleep_protocol):
    chat, friend, db = voice_chat
    first = await chat.handle_voice(friend["id"], recording(), "voice.wav",
                                    client_message_id="voice-completed-001", sleep_protocol=sleep_protocol)

    def must_not_decode(*args, **kwargs):
        pytest.fail("An acknowledged voice must not be decoded or transcribed again")

    monkeypatch.setattr(chat.audio, "decode_upload", must_not_decode)
    retried = await chat.handle_voice(friend["id"], b"", "voice.webm",
                                      client_message_id="voice-completed-001", sleep_protocol=sleep_protocol)
    assert retried["user_message"]["id"] == first["user_message"]["id"]
    assert [m["id"] for m in retried["friend_messages"]] == [m["id"] for m in first["friend_messages"]]
    assert len(db.list_messages(friend["id"])) == 2


async def test_retry_after_audio_timeout_preserves_both_messages_and_releases_capacity(voice_chat, monkeypatch):
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "0")
    chat, friend, db = voice_chat
    synthesis_started = asyncio.Event()

    async def blocked_audio(*args, **kwargs):
        synthesis_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(chat, "_synth_friend_audio", blocked_audio)
    chat.admission.timeout_s = .2
    client_id = "voice-audio-timeout-001"
    with pytest.raises(CapacityError) as failure:
        await chat.handle_voice(friend["id"], recording(), "voice.wav", client_message_id=client_id)
    assert failure.value.status_code == 504
    assert synthesis_started.is_set()
    saved = db.list_messages(friend["id"])
    assert [message["sender"] for message in saved] == ["user", "friend"]
    assert saved[1]["audio_status"] == "failed"
    assert chat.admission.stats()["active"] == 0
    assert not chat._voice_tasks

    def must_not_decode(*args, **kwargs):
        pytest.fail("A timed out reply must reuse its already saved voice turn")

    monkeypatch.setattr(chat.audio, "decode_upload", must_not_decode)
    retried = await chat.handle_voice(friend["id"], b"", "voice.webm", client_message_id=client_id)
    assert retried["user_message"]["id"] == saved[0]["id"]
    assert [message["id"] for message in retried["friend_messages"]] == [saved[1]["id"]]
    assert retried["friend_messages"][0]["audio_status"] == "failed"
    assert len(db.list_messages(friend["id"])) == 2
    assert db.get_friend(friend["id"])["total_turns"] == 1
    assert chat.admission.stats()["active"] == 0


@pytest.mark.parametrize("status,reason,facts,expected_reason", [
    ("invalid", "memory_rejected_details", [], "memory_rejected_details"),
    ("unavailable", "private-user-text secret-api-key", [], "unknown"),
    ("accepted", "", [{"key": "career", "value": "I got promoted", "kind": "detail"}],
     "memory_rejected_details"),
])
async def test_quality_failures_log_codes_and_metrics_without_private_content(
        voice_chat, monkeypatch, caplog, status, reason, facts, expected_reason):
    chat, friend, db = voice_chat
    chat.engines.llm.uses_mock = False
    monkeypatch.setenv("SE_CHARACTER_QUALITY", "1")
    monkeypatch.setenv("SE_QUALITY_CHAT_MODE", "sync")
    monkeypatch.setattr(chat, "_turn_plan", lambda *a, **k: SimpleNamespace())
    monkeypatch.setattr(chat, "_after_reply_hooks", lambda *a, **k: None)
    monkeypatch.setattr(chat, "_quality_context", lambda *a, **k: {
        "persona": {"id": "p_fixture"}, "user_id": "local", "now": None,
    })

    async def web_context(context, friend):
        return context

    async def generate(*args, **kwargs):
        return SimpleNamespace(status=status, reason=reason, text="private-candidate-text",
            proposed_facts=facts, trace={"calls": 3, "elapsed_ms": 4001,
                                       "candidates": ["secret-api-key"], "issues": ["private-user-text"]})

    monkeypatch.setattr(chat, "_web_context", web_context)
    monkeypatch.setattr(quality_engine, "generate", generate)
    with caplog.at_level(logging.WARNING, logger="app.v2.chat_service"):
        with pytest.raises(quality_engine.QualityUnavailable):
            await chat._llm_reply(friend, "private-user-text", [], [])
    records = [record.getMessage() for record in caplog.records if record.name == "app.v2.chat_service"]
    assert len(records) == 1
    message = records[0]
    assert "Chat quality unavailable" in message
    assert f"reason={expected_reason}" in message
    assert "calls=3" in message and "elapsed_ms=4001" in message
    assert not any(private in message for private in (
        "private-candidate-text", "private-user-text", "secret-api-key", "I got promoted"))
