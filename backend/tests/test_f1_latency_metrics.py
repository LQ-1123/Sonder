"""F1 延迟分段埋点测试（TDD）：服务端分段、客户端首字关联、脱敏、对比导出与注销清理。"""
from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.v2.db import DB
from app.v2.chat_service import ChatService
from app.v2.memory import MemoryManager
from app.v2.spawner import PersonaSpawner
from app.v2.audio_store import AudioStore
from app.v3 import account_deletion, latency_metrics


class _FakeLLM:
    def __init__(self, *, uses_mock: bool = False, model: str = "test-model", delay_s: float = 0.01):
        self.uses_mock = uses_mock
        self.model = model
        self.delay_s = delay_s
        self.usage_budget = None

    class _Cfg:
        def __init__(self, model: str):
            self.model = model
            self.base_url = "https://api.example.invalid/v1?api_key=sk-secret123"

    @property
    def cfg(self):
        return self._Cfg(self.model)

    async def stream_chat(self, messages, **kwargs):
        await asyncio.sleep(self.delay_s)
        yield "Hello "
        await asyncio.sleep(self.delay_s)
        yield "there!"

    async def complete_json(self, messages, **kwargs):
        await asyncio.sleep(self.delay_s)
        sys_msg = str(messages[0].get("content", ""))
        if "Review two candidate" in sys_msg:
            return {"decision": "accept", "candidate_index": 0, "issues": [], "reason": "ok"}
        return {
            "decision": "reply",
            "intent": "greet",
            "candidates": [
                {"content": "Hey there! How is your day?", "used_fact_ids": [], "proposed_facts": []},
                {"content": "Hi! Good to hear from you.", "used_fact_ids": [], "proposed_facts": []},
            ],
        }


class _FakeSTT:
    async def transcribe(self, pcm16, language=None):
        class _R:
            text = "Hello from voice"
            backend = "mock_stt"
            latency_ms = 42.5
            language = "en"
        return _R()


class _FakeVoice:
    async def synth_to_wav(self, text, voice, *, rate="+0%", pitch="+0Hz", out_dir="."):
        p = Path(out_dir) / "fake_tts.wav"
        p.write_bytes(b"RIFF" + b"\x00" * 40)
        return str(p), 800


class _FakeEngines:
    def __init__(self, llm):
        self.llm = llm
        self.stt = _FakeSTT()


def _make_db(tmp_path: Path) -> DB:
    db = DB(str(tmp_path / "f1.db"))
    db.init()
    from app.v3.schema import ensure_schema
    from app.v3.client_api import ensure_client_schema
    from app.v3.accounts import ensure_accounts_schema
    ensure_schema(db, seed=False)
    ensure_client_schema(db)
    ensure_accounts_schema(db)
    latency_metrics.ensure_schema(db)
    return db


def test_latency_table_sanitizes_labels_and_stores_no_chat_text_or_secrets(tmp_path):
    db = _make_db(tmp_path)
    row_id = latency_metrics.record_server_turn(
        db,
        user_id="u_1",
        turn_ref="cid_1",
        channel="chat_text",
        phase="m0_before",
        upstream_mode="real",
        stt_ms=0.0,
        llm_first_token_ms=420.5,
        llm_total_ms=980.0,
        quality_ms=610.0,
        quality_calls=2,
        tts_ms=520.0,
        tts_cache_hit=False,
        server_total_ms=1550.0,
        llm_adapter="openai_compat Bearer sk-super-secret-token",
        llm_model="gpt-fast?key=sk-abc123",
        tts_adapter="fish",
        tts_model="s1",
    )
    assert row_id.startswith("lat_")

    with db._lock:
        cols = {r[1] for r in db.conn.execute("PRAGMA table_info(turn_latency_metrics)")}
        row = dict(db.conn.execute("SELECT * FROM turn_latency_metrics WHERE id=?", (row_id,)).fetchone())

    # 绝不含聊天正文或密钥列
    for forbidden in ("text", "transcript", "prompt", "api_key", "secret", "content"):
        assert forbidden not in cols
    assert "sk-super-secret" not in row["llm_adapter"]
    assert "Bearer" not in row["llm_adapter"]
    assert "sk-abc123" not in row["llm_model"]
    assert "?" not in row["llm_model"]
    assert row["tts_cache_hit"] == 0
    assert row["quality_calls"] == 2


def test_client_timing_correlates_with_server_row_and_keeps_mock_separate(tmp_path):
    db = _make_db(tmp_path)
    latency_metrics.record_server_turn(
        db,
        user_id="u_1",
        turn_ref="turn-1",
        channel="chat_text",
        phase="m0_before",
        upstream_mode="real",
        llm_first_token_ms=1800.0,
        llm_total_ms=2500.0,
        quality_ms=2500.0,
        quality_calls=2,
        tts_ms=1200.0,
        tts_cache_hit=False,
        server_total_ms=3800.0,
    )
    latency_metrics.record_client_timing(
        db,
        "u_1",
        turn_ref="turn-1",
        channel="chat_text",
        client_ttft_ms=3950.0,
        client_total_ms=3950.0,
        phase="m0_before",
    )
    # 模拟上游样本必须与真实样本隔离
    latency_metrics.record_server_turn(
        db,
        user_id="u_1",
        turn_ref="turn-mock",
        channel="chat_text",
        phase="m0_before",
        upstream_mode="mock",
        llm_first_token_ms=10.0,
        llm_total_ms=12.0,
        server_total_ms=20.0,
    )
    # 改造后样本
    latency_metrics.record_server_turn(
        db,
        user_id="u_1",
        turn_ref="turn-2",
        channel="chat_text",
        phase="m1_after",
        upstream_mode="real",
        llm_first_token_ms=650.0,
        llm_total_ms=1100.0,
        quality_ms=0.0,
        quality_calls=0,
        tts_ms=None,
        tts_cache_hit=None,
        server_total_ms=1120.0,
    )
    latency_metrics.record_client_timing(
        db,
        "u_1",
        turn_ref="turn-2",
        channel="chat_text",
        client_ttft_ms=720.0,
        client_total_ms=1180.0,
        phase="m1_after",
    )

    summary_real = latency_metrics.summarize(db, phase="m0_before", upstream_mode="real")
    assert summary_real["count"] == 1
    assert summary_real["metrics"]["client_ttft_ms"]["p50"] == pytest.approx(3950.0)
    assert summary_real["over_2s_ratio"]["client_ttft_ms"] == pytest.approx(1.0)

    summary_all = latency_metrics.summarize(db, phase="m0_before")
    assert "by_upstream_mode" in summary_all
    assert summary_all["by_upstream_mode"]["real"]["count"] == 1
    assert summary_all["by_upstream_mode"]["mock"]["count"] == 1

    cmp_data = latency_metrics.compare_phases(db, "m0_before", "m1_after", upstream_mode="real")
    assert cmp_data["upstream_mode"] == "real"
    assert cmp_data["before"]["count"] == 1
    assert cmp_data["after"]["count"] == 1
    assert cmp_data["delta_p50_ms"]["client_ttft_ms"] == pytest.approx(720.0 - 3950.0)
    md = latency_metrics.format_comparison_markdown(cmp_data)
    assert "m0_before" in md and "m1_after" in md


def test_chat_service_records_server_latency_for_quality_and_streaming_paths(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_TTS_FISH", "0")
    monkeypatch.setenv("SE_VOICE_STRICT", "0")
    monkeypatch.setenv("SE_LATENCY_PHASE", "m0_before")
    monkeypatch.setenv("SE_CHARACTER_QUALITY", "1")
    monkeypatch.setenv("SE_QUALITY_CHAT_MODE", "sync")
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "0")
    monkeypatch.setenv("SE_TTS_DEFER_AUDIO", "0")

    db = _make_db(tmp_path)
    friend = db.create_friend({
        "name": "Giulia",
        "city": "Milan",
        "nationality": "Italy",
        "timezone": "Europe/Rome",
        "native_lang": "en",
        "reply_language": "en",
        "voice_id": "en-GB-SoniaNeural",
    })
    audio_store = AudioStore(str(tmp_path / "audio"))
    llm = _FakeLLM(uses_mock=False, model="fast-chat-v1", delay_s=0.02)
    engines = _FakeEngines(llm)
    svc = ChatService(
        engines,
        db,
        MemoryManager(db, llm),
        _FakeVoice(),
        PersonaSpawner(db, llm),
        audio_store,
    )

    secret_phrase = "MY_PRIVATE_SECRET_MESSAGE_999"
    res = asyncio.run(svc.handle_text(friend["id"], secret_phrase, client_message_id="cid-q1"))
    assert res["friend_messages"]

    with db._lock:
        rows = [dict(r) for r in db.conn.execute("SELECT * FROM turn_latency_metrics ORDER BY created_at")]
    assert len(rows) == 1
    row = rows[0]
    assert row["turn_ref"] == "cid-q1"
    assert row["channel"] == "chat_text"
    assert row["phase"] == "m0_before"
    assert row["upstream_mode"] == "real"
    assert row["quality_calls"] == 2
    assert row["quality_ms"] >= 10.0
    assert row["llm_first_token_ms"] >= 10.0
    assert row["tts_ms"] is not None and row["tts_ms"] >= 0.0
    assert row["server_total_ms"] >= row["quality_ms"]
    assert row["llm_model"] == "fast-chat-v1"
    # 确保没有任何字段包含聊天正文
    assert secret_phrase not in json.dumps(row, ensure_ascii=False)

    # 非质量审查流式路径也应记录 llm_first_token_ms（且 quality_calls == 0）
    monkeypatch.setenv("SE_CHARACTER_QUALITY", "0")
    res2 = asyncio.run(svc.handle_text(friend["id"], "Second turn", client_message_id="cid-s2"))
    assert res2["friend_messages"]
    with db._lock:
        row2 = dict(db.conn.execute("SELECT * FROM turn_latency_metrics WHERE turn_ref='cid-s2'").fetchone())
    assert row2["quality_calls"] == 0
    assert row2["llm_first_token_ms"] >= 5.0
    assert row2["llm_total_ms"] >= row2["llm_first_token_ms"]


def test_account_deletion_erases_latency_rows_and_cli_exports_comparison(tmp_path):
    db = _make_db(tmp_path)
    account_deletion.ensure_schema(db)
    latency_metrics.record_server_turn(
        db,
        user_id="u_del",
        turn_ref="cid-del",
        channel="chat_text",
        phase="m0_before",
        upstream_mode="mock",
        llm_first_token_ms=25.0,
        server_total_ms=30.0,
    )
    latency_metrics.record_server_turn(
        db,
        user_id="u_keep",
        turn_ref="cid-keep",
        channel="chat_text",
        phase="m0_before",
        upstream_mode="mock",
        llm_first_token_ms=40.0,
        server_total_ms=50.0,
    )
    with db._lock, db.conn:
        account_deletion._erase_rows(db, "u_del")

    with db._lock:
        left = [r["user_id"] for r in db.conn.execute("SELECT user_id FROM turn_latency_metrics").fetchall()]
    assert left == ["u_keep"]

    # CLI 导出脚本验证（必须标明 mock 模拟上游）
    script = Path(__file__).resolve().parents[2] / "scripts" / "export_latency_metrics.py"
    proc = subprocess.run(
        [sys.executable, str(script), "--db", str(tmp_path / "f1.db"), "--mode", "all", "--format", "markdown"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "mock" in proc.stdout.lower()
    assert "模拟上游" in proc.stdout or "不代表真实延迟" in proc.stdout


def test_client_latency_endpoint_rejects_text_and_stores_timing(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    import hashlib
    from types import SimpleNamespace
    from fastapi import FastAPI
    from app.v3.client_api import router as client_router
    from app.admin.api.overview import router as overview_router

    db = _make_db(tmp_path)
    raw_token = "tok_latency_test_123456"
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO v3_users(id, device_key, token_hash, display_name, created_at, last_seen_at) VALUES (?,?,?,?,?,?)",
            ("u_lat_1", "dev_lat_1", hashlib.sha256(raw_token.encode()).hexdigest(), "Tester", "2026-12-29T00:00:00+00:00", "2026-12-29T00:00:00+00:00"),
        )
    app = FastAPI()
    app.state.v2 = SimpleNamespace(db=db)
    app.include_router(client_router)
    app.include_router(overview_router, prefix="/api/admin")
    headers = {"X-User-Id": "u_lat_1", "X-User-Token": raw_token}

    with TestClient(app) as client:
        # 未认证请求被拒（401）
        unauth = client.post(
            "/api/v3/client/latency",
            json={"turn_ref": "cid-unauth", "channel": "chat_text", "client_ttft_ms": 100.0, "client_total_ms": 100.0},
        )
        assert unauth.status_code == 401

        resp = client.post(
            "/api/v3/client/latency",
            headers=headers,
            json={
                "turn_ref": "cid-http-1",
                "channel": "chat_text",
                "client_ttft_ms": 1450.5,
                "client_total_ms": 1820.0,
            },
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["ok"] is True

        # 额外正文/密钥字段应被 Pydantic extra='forbid' 拒绝
        bad = client.post(
            "/api/v3/client/latency",
            headers=headers,
            json={
                "turn_ref": "cid-http-2",
                "channel": "chat_text",
                "client_ttft_ms": 100.0,
                "client_total_ms": 100.0,
                "transcript": "should not be accepted",
            },
        )
        assert bad.status_code == 422

        # 管理端只读查询接口
        summary = client.get("/api/admin/metrics/latency", params={"upstream_mode": "real"})
        assert summary.status_code == 200, summary.text
        data = summary.json()
        assert data["count"] == 1
        assert data["metrics"]["client_ttft_ms"]["p50"] == pytest.approx(1450.5)
