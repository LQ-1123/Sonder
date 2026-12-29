"""M1 Step 2 (TDD): F2 默认文字回复、真按需点击朗读、完整缓存键隔离与失败重试。"""
from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.providers import api_access
from app.v2.audio_store import AudioStore
from app.v2.chat_service import ChatService
from app.v2.db import DB
from app.v2.memory import MemoryManager
from app.v2.router import router as v2_router
from app.v2.spawner import PersonaSpawner
from app.v3 import latency_metrics, on_demand_tts
from app.v3.identity import reset_current_user, set_current_user
from app.v3.media_access import ensure_media_schema
from app.v3.schema import ensure_schema
from app.voice import tts_adapters


class _CountingTTSAdapter:
    def __init__(self, *, fail: bool = False):
        self.calls: list[dict] = []
        self.fail = fail

    async def synthesize(self, *, text, language, voice_id, cfg):
        self.calls.append({
            "text": text,
            "language": language,
            "voice_id": voice_id,
            "adapter": cfg.adapter,
            "base_url": cfg.base_url,
            "model": cfg.model,
        })
        if self.fail:
            raise tts_adapters.TTSAccessError("simulated tts upstream down")
        return tts_adapters.TTSAudioResult(
            data=b"ID3" + f"{cfg.model}:{voice_id}:{len(self.calls)}".encode("utf-8") + b"\x00" * 64,
            ext="mp3",
            mime="audio/mpeg",
            duration_ms=950,
            adapter=cfg.adapter,
            model=cfg.model,
            voice_id=voice_id,
        )


class _DummyLLM:
    uses_mock = True
    usage_budget = None

    async def stream_chat(self, messages, **kwargs):
        yield "Hello from penpal!"


class _DummyVoice:
    def __init__(self):
        self.called = 0

    async def synth_to_wav(self, *args, **kwargs):
        self.called += 1
        raise AssertionError("默认文字回复模式绝不应在发消息时调用旧 TTS")


def _setup_env(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("SE_CHARACTER_OFFLINE_DEMO", "1")
    monkeypatch.setenv("SE_QUALITY_CHAT_MODE", "off")
    monkeypatch.delenv("SE_CHAT_TEXT_DEFAULT", raising=False)

    db = DB(str(tmp_path / "f2.db"))
    db.init()
    ensure_schema(db, seed=False)
    ensure_media_schema(db)
    api_access.ensure_schema(db)
    latency_metrics.ensure_schema(db)

    raw_token = "tok_f2_user_123456"
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO v3_users(id, device_key, token_hash, display_name, created_at, last_seen_at) VALUES (?,?,?,?,?,?)",
            ("u_f2", "dev_f2", hashlib.sha256(raw_token.encode()).hexdigest(), "U", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00"),
        )
        db.conn.execute(
            "INSERT INTO v3_users(id, device_key, token_hash, display_name, created_at, last_seen_at) VALUES (?,?,?,?,?,?)",
            ("u_other", "dev_other", hashlib.sha256(b"tok_other_999999").hexdigest(), "O", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00"),
        )

    tok = set_current_user("u_f2")
    try:
        friend = db.create_friend({
            "name": "Giulia",
            "city": "Milan",
            "nationality": "Italy",
            "timezone": "Europe/Rome",
            "native_lang": "en",
            "reply_language": "en",
            "voice_id": "en-GB-SoniaNeural",
            "owner_user_id": "u_f2",
        })
    finally:
        reset_current_user(tok)
    audio_store = AudioStore(str(tmp_path / "audio"))
    llm = _DummyLLM()
    voice = _DummyVoice()
    svc = ChatService(
        SimpleNamespace(llm=llm, stt=None),
        db,
        MemoryManager(db, llm),
        voice,
        PersonaSpawner(db, llm),
        audio_store,
    )
    return db, friend, svc, voice, raw_token


def test_default_reply_is_text_only_and_never_calls_tts(tmp_path, monkeypatch):
    db, friend, svc, voice, _ = _setup_env(tmp_path, monkeypatch)
    adapter = _CountingTTSAdapter()
    tts_adapters.register_tts_adapter("f2_counting", adapter)
    try:
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "f2_counting",
                "base_url": "https://tts-a.example.invalid/v1",
                "model": "m-1",
                "default_voice_id": "v-1",
            },
            data_dir=tmp_path,
        )
        tok = set_current_user("u_f2")
        try:
            res = asyncio.run(svc.handle_text(friend["id"], "Hi there!", client_message_id="cid-f2-1"))
        finally:
            reset_current_user(tok)
        reply = res["friend_messages"][0]
        assert reply["msg_type"] == "text"
        assert reply["audio_status"] == "none"
        assert not reply.get("audio_path")
        assert len(adapter.calls) == 0
        assert voice.called == 0
    finally:
        tts_adapters.unregister_tts_adapter("f2_counting")


def test_click_to_speak_caches_by_full_key_and_invalidates_on_config_change(tmp_path, monkeypatch):
    db, friend, svc, _, _ = _setup_env(tmp_path, monkeypatch)
    adapter = _CountingTTSAdapter()
    tts_adapters.register_tts_adapter("f2_counting", adapter)
    try:
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "f2_counting",
                "base_url": "https://tts-a.example.invalid/v1",
                "model": "m-1",
                "default_voice_id": "v-1",
            },
            data_dir=tmp_path,
        )
        tok = set_current_user("u_f2")
        try:
            res = asyncio.run(svc.handle_text(friend["id"], "Hello!", client_message_id="cid-f2-2"))
        finally:
            reset_current_user(tok)
        msg_id = res["friend_messages"][0]["id"]

        # 第一次点击：未命中缓存 → 调用上游 1 次
        first = asyncio.run(svc.speak_message(msg_id, owner_user_id="u_f2"))
        assert first["cache_hit"] is False
        assert len(adapter.calls) == 1
        assert first["message"]["audio_status"] == "ready"
        first_path = first["message"]["audio_path"]

        # 第二次点击同一句+同一配置：命中缓存 → 不再调用上游
        second = asyncio.run(svc.speak_message(msg_id, owner_user_id="u_f2"))
        assert second["cache_hit"] is True
        assert len(adapter.calls) == 1
        assert second["message"]["audio_path"] == first_path

        # 切换配置（更换 base_url 或 model）→ 缓存键变化，绝不串用旧缓存
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "f2_counting",
                "base_url": "https://tts-b.example.invalid/v1",
                "model": "m-2",
                "default_voice_id": "v-1",
            },
            data_dir=tmp_path,
        )
        third = asyncio.run(svc.speak_message(msg_id, owner_user_id="u_f2"))
        assert third["cache_hit"] is False
        assert len(adapter.calls) == 2
        assert third["message"]["audio_path"] != first_path

        # F1 埋点记录了 tts_click 缓存命中与未命中
        with db._lock:
            hits = [
                r["tts_cache_hit"]
                for r in db.conn.execute(
                    "SELECT tts_cache_hit FROM turn_latency_metrics WHERE channel='tts_click' ORDER BY created_at"
                ).fetchall()
            ]
        assert hits == [0, 1, 0]
    finally:
        tts_adapters.unregister_tts_adapter("f2_counting")


def test_speak_failure_preserves_text_and_retry_succeeds_plus_owner_isolation(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    db, friend, svc, _, raw_token = _setup_env(tmp_path, monkeypatch)
    adapter = _CountingTTSAdapter(fail=True)
    tts_adapters.register_tts_adapter("f2_fail", adapter)
    try:
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "f2_fail",
                "base_url": "https://tts-fail.example.invalid/v1",
                "model": "m-fail",
                "default_voice_id": "v-1",
            },
            data_dir=tmp_path,
        )
        tok = set_current_user("u_f2")
        try:
            res = asyncio.run(svc.handle_text(friend["id"], "Keep my text", client_message_id="cid-f2-3"))
        finally:
            reset_current_user(tok)
        msg = res["friend_messages"][0]
        original_text = msg["transcript"]

        app = FastAPI()
        app.state.v2 = SimpleNamespace(db=db, chat=svc, audio=svc.audio)
        app.include_router(v2_router)
        headers_owner = {"X-User-Id": "u_f2", "X-User-Token": raw_token}
        headers_other = {"X-User-Id": "u_other", "X-User-Token": "tok_other_999999"}

        with TestClient(app) as client:
            # 他人不可访问（404）
            r_other = client.post(f"/api/v2/messages/{msg['id']}/speak", headers=headers_other)
            assert r_other.status_code == 404

            # 上游失败：文字保留、audio_status='failed'、返回明确错误
            r_fail = client.post(f"/api/v2/messages/{msg['id']}/speak", headers=headers_owner)
            assert r_fail.status_code == 503
            stored = db.get_message(msg["id"])
            assert stored["transcript"] == original_text
            assert stored["audio_status"] == "failed"
            assert stored["audio_error"]

            # 恢复上游后点重试（/speak 或 /audio/retry 均可恢复）
            adapter.fail = False
            r_retry = client.post(f"/api/v2/messages/{msg['id']}/audio/retry", headers=headers_owner)
            assert r_retry.status_code == 200, r_retry.text
            retried = r_retry.json()["message"]
            assert retried["audio_status"] == "ready"
            assert retried["audio_url"]
            assert retried["transcript"] == original_text
    finally:
        tts_adapters.unregister_tts_adapter("f2_fail")
