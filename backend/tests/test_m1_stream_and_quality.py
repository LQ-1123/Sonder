"""M1 Step 3 (TDD): 流式 LLM 文本聊天、句首情绪标签流式剥离、异步抽样质量审查与回滚开关。"""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.providers import api_access
from app.v2.audio_store import AudioStore
from app.v2.chat_service import ChatService, EmotionStreamFilter
from app.v2.db import DB
from app.v2.memory import MemoryManager
from app.v2.router import router as v2_router
from app.v2.spawner import PersonaSpawner
from app.v3 import automatic_moderation, latency_metrics, quality_engine
from app.v3.identity import reset_current_user, set_current_user
from app.v3.schema import ensure_schema


class _StreamingFakeLLM:
    def __init__(self, chunks: list[str], *, delay_s: float = 0.015):
        self.uses_mock = False
        self.usage_budget = None
        self._chunks = chunks
        self._delay_s = delay_s
        self.stream_calls = 0
        self.json_calls = 0
        self.audit_calls = 0
        self.sync_quality_calls = 0
        self.cfg = SimpleNamespace(model="fast-stream-v1", base_url="http://127.0.0.1:9999/v1")

    async def stream_chat(self, messages, **kwargs):
        self.stream_calls += 1
        for chunk in self._chunks:
            await asyncio.sleep(self._delay_s)
            yield chunk

    async def complete_json(self, messages, **kwargs):
        self.json_calls += 1
        await asyncio.sleep(0.01)
        sys_msg = str(messages[0].get("content", ""))
        if "Review two candidate" in sys_msg:
            self.sync_quality_calls += 1
            return {"decision": "accept", "candidate_index": 0, "issues": [], "reason": "ok"}
        if "single delivered reply" in sys_msg.lower() or "audit" in sys_msg.lower():
            self.audit_calls += 1
            return {"decision": "accept", "issues": [], "reason": "natural_reply"}
        self.sync_quality_calls += 1
        return {
            "decision": "reply",
            "intent": "chat",
            "candidates": [
                {"content": "Sync quality reply A.", "used_fact_ids": [], "proposed_facts": []},
                {"content": "Sync quality reply B.", "used_fact_ids": [], "proposed_facts": []},
            ],
        }


def _make_setup(tmp_path: Path, chunks: list[str], monkeypatch):
    monkeypatch.setenv("SE_CHARACTER_QUALITY", "1")
    monkeypatch.delenv("SE_QUALITY_CHAT_MODE", raising=False)
    monkeypatch.setenv("SE_QUALITY_SAMPLE_RATE", "1.0")
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "1")
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")

    db = DB(str(tmp_path / "stream.db"))
    db.init()
    ensure_schema(db, seed=False)
    api_access.ensure_schema(db)
    latency_metrics.ensure_schema(db)
    automatic_moderation.ensure_schema(db)
    quality_engine.ensure_trace_schema(db)

    from app.v3.accounts import ensure_accounts_schema
    ensure_accounts_schema(db)
    raw_token = "sess_stream_user_123456"
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO v3_users(id, device_key, token_hash, display_name, created_at, last_seen_at) VALUES (?,?,?,?,?,?)",
            ("u_s1", "dev_s1", "", "S", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00"),
        )
        db.conn.execute(
            "INSERT INTO v3_accounts(user_id, email, password_hash, email_verified_at, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
            ("u_s1", "s1@example.com", "hash", "2026-12-29T00:00:00+00:00", "active", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00"),
        )
        db.conn.execute(
            "INSERT INTO v3_sessions(id, user_id, token_hash, device_key, platform, created_at, last_seen_at, expires_at, revoked_at) VALUES (?,?,?,?,?,?,?,?,?)",
            ("sid_s1", "u_s1", hashlib.sha256(raw_token.encode()).hexdigest(), "dev_s1", "web", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00", "2099-01-01T00:00:00+00:00", ""),
        )

    tok = set_current_user("u_s1")
    try:
        friend = db.create_friend({
            "name": "Giulia",
            "city": "Milan",
            "nationality": "Italy",
            "timezone": "Europe/Rome",
            "native_lang": "en",
            "reply_language": "en",
            "owner_user_id": "u_s1",
        })
    finally:
        reset_current_user(tok)

    llm = _StreamingFakeLLM(chunks)
    svc = ChatService(
        SimpleNamespace(llm=llm, stt=None),
        db,
        MemoryManager(db, llm),
        None,
        PersonaSpawner(db, llm),
        AudioStore(str(tmp_path / "audio")),
        memory_idle_s=0.0,
    )
    return db, friend, llm, svc, raw_token


def test_emotion_stream_filter_strips_leading_tag_without_delaying_plain_text():
    # 普通文本首字零延迟立即放出
    f_plain = EmotionStreamFilter()
    assert f_plain.feed("H") == "H"
    assert f_plain.feed("i!") == "i!"
    assert f_plain.flush() == ""

    # 句首白名单情绪标签被流式剥离，绝不闪现 [excited]
    f_tag = EmotionStreamFilter()
    out = ""
    for piece in ["[ex", "cited", "] ", "Great ", "news!"]:
        out += f_tag.feed(piece)
    out += f_tag.flush()
    assert out == "Great news!"
    assert "[excited]" not in out

    # 非白名单方括号（如 [哈哈]）原样保留
    f_keep = EmotionStreamFilter()
    out2 = ""
    for piece in ["[哈", "哈] ", "你好"]:
        out2 += f_keep.feed(piece)
    out2 += f_keep.flush()
    assert out2 == "[哈哈] 你好"


def test_text_stream_endpoint_streams_deltas_records_ttft_and_runs_async_sampled_review(tmp_path, monkeypatch):
    db, friend, llm, svc, raw_token = _make_setup(
        tmp_path, ["[excited] ", "Hey ", "there, ", "how's ", "Milan?"], monkeypatch
    )

    app = FastAPI()
    app.state.v2 = SimpleNamespace(db=db, chat=svc, audio=svc.audio)
    app.include_router(v2_router)
    headers = {"X-Session-Token": raw_token}

    with TestClient(app) as client:
        with client.stream(
            "POST",
            f"/api/v2/chat/{friend['id']}/text/stream",
            headers=headers,
            json={"text": "Hi Giulia!", "client_message_id": "cid-stream-1"},
        ) as resp:
            assert resp.status_code == 200
            assert resp.headers.get("x-accel-buffering") == "no"
            events = [json.loads(line) for line in resp.iter_lines() if line.strip()]

    types = [e["type"] for e in events]
    assert "user_message" in types
    assert "delta" in types
    assert types[-1] == "done"

    deltas = "".join(e["text"] for e in events if e["type"] == "delta")
    assert "[excited]" not in deltas
    assert deltas == "Hey there, how's Milan?"

    done = events[-1]
    reply_msg = done["friend_messages"][0]
    assert reply_msg["msg_type"] == "text"
    assert reply_msg["audio_status"] == "none"
    assert reply_msg["transcript"] == "Hey there, how's Milan?"

    # 前台仅做单次流式 LLM（不阻塞串行 2-3 次 quality_engine.generate）
    assert llm.stream_calls == 1

    # F1 埋点记录了 llm_first_token_ms 且小于 llm_total_ms
    with db._lock:
        lat = dict(db.conn.execute("SELECT * FROM turn_latency_metrics WHERE turn_ref='cid-stream-1'").fetchone())
        mod_count = db.conn.execute("SELECT COUNT(*) FROM moderation_inputs").fetchone()[0]
    assert lat["llm_first_token_ms"] is not None
    assert lat["llm_total_ms"] >= lat["llm_first_token_ms"]
    assert lat["tts_ms"] is None
    # 安全底线：automatic_moderation 必须照常入队
    assert mod_count >= 1


def test_quality_mode_rollback_to_sync_and_async_sample_trace(tmp_path, monkeypatch):
    db, friend, llm, svc, _ = _make_setup(tmp_path, ["Hi ", "friend!"], monkeypatch)

    # 默认模式为 async_sample
    assert quality_engine.chat_review_mode(db) == "async_sample"

    async def _run_async_turn():
        tok = set_current_user("u_s1")
        try:
            res = await svc.handle_text(friend["id"], "Hello async", client_message_id="cid-async-1")
            # 等待后台异步抽样审查任务落库
            if svc._tasks:
                await asyncio.gather(*list(svc._tasks), return_exceptions=True)
            return res
        finally:
            reset_current_user(tok)

    res = asyncio.run(_run_async_turn())
    assert res["friend_messages"][0]["transcript"] == "Hi friend!"
    assert llm.stream_calls == 1
    assert llm.audit_calls == 1  # 后台抽样审查调用了 1 次单条审查
    with db._lock:
        trace_row = db.conn.execute("SELECT * FROM character_quality_runs ORDER BY created_at DESC LIMIT 1").fetchone()
    assert trace_row is not None
    assert trace_row["channel"] == "chat_async_sample"

    # 管理台一键回滚到旧 sync 串行审查
    api_access.save_config(db, "quality", {"chat_mode": "sync", "sample_rate": 0.2}, data_dir=tmp_path)
    assert quality_engine.chat_review_mode(db) == "sync"

    async def _run_sync_turn():
        tok = set_current_user("u_s1")
        try:
            return await svc.handle_text(friend["id"], "Hello sync", client_message_id="cid-sync-1")
        finally:
            reset_current_user(tok)

    res_sync = asyncio.run(_run_sync_turn())
    assert res_sync["friend_messages"][0]["transcript"] == "Sync quality reply A."
    assert llm.sync_quality_calls >= 2  # sync 模式走了 writer + reviewer 串行
