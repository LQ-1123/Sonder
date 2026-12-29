"""M1 Step 1 (TDD): 与厂商无关的统一 API 接入层、代理、音色解析与可插拔 TTS/STT 适配器。"""
from __future__ import annotations

import asyncio
import http.server
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.providers import api_access
from app.voice import tts_adapters, stt_adapters


class _LoopbackMockServer:
    """本地回环 HTTP 假上游：记录收到的路径、请求头与 JSON/表单体。"""

    def __init__(self):
        self.requests: list[dict] = []
        outer = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length > 0 else b""
                ctype = self.headers.get("Content-Type", "")
                parsed = None
                if "application/json" in ctype:
                    try:
                        parsed = json.loads(raw.decode("utf-8"))
                    except Exception:
                        parsed = None
                outer.requests.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization", ""),
                    "model_header": self.headers.get("model", ""),
                    "content_type": ctype,
                    "json": parsed,
                    "raw": raw,
                })
                if self.path.endswith("/chat/completions"):
                    body = json.dumps({
                        "id": "chatcmpl-1",
                        "object": "chat.completion",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path.endswith("/audio/speech"):
                    audio = b"ID3" + b"\x00" * 64
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/mpeg")
                    self.send_header("Content-Length", str(len(audio)))
                    self.end_headers()
                    self.wfile.write(audio)
                elif self.path.endswith("/audio/transcriptions"):
                    body = json.dumps({"text": "hello from mock stt", "language": "en"}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}/v1"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def _make_db(tmp_path: Path) -> DB:
    db = DB(str(tmp_path / "m1_api.db"))
    db.init()
    ensure_schema(db, seed=False)
    api_access.ensure_schema(db)
    return db


def test_config_priority_encryption_and_no_secret_leak(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_API_LLM_BASE_URL", "https://env.example.invalid/v1")
    monkeypatch.setenv("SE_API_LLM_API_KEY", "sk-env-secret-key-9999")
    monkeypatch.setenv("SE_API_LLM_MODEL", "env-model-1")

    db = _make_db(tmp_path)
    cfg_env = api_access.load_llm_config(db, data_dir=tmp_path)
    assert cfg_env.source == "env"
    assert cfg_env.base_url == "https://env.example.invalid/v1"
    assert cfg_env.model == "env-model-1"

    # 管理台保存覆盖环境变量，且密钥以密文存盘，public 绝不泄漏明文
    saved = api_access.save_config(
        db,
        "llm",
        {
            "adapter": "openai_compat",
            "base_url": "https://admin.example.invalid/v1",
            "api_key": "sk-admin-ultra-secret-8888",
            "model": "admin-fast-model",
            "extra_params": {"reasoning_effort": "low"},
            "timeout_s": 15.0,
            "use_proxy": False,
        },
        data_dir=tmp_path,
    )
    assert saved["source"] == "admin"
    assert saved["api_key_set"] is True
    assert "sk-admin-ultra-secret-8888" not in json.dumps(saved)

    with db._lock:
        raw_enc = db.conn.execute("SELECT api_key_enc FROM api_access_configs WHERE kind='llm'").fetchone()[0]
    assert raw_enc and "sk-admin-ultra-secret-8888" not in raw_enc

    cfg_admin = api_access.load_llm_config(db, data_dir=tmp_path)
    assert cfg_admin.source == "admin"
    assert cfg_admin.base_url == "https://admin.example.invalid/v1"
    assert cfg_admin.api_key == "sk-admin-ultra-secret-8888"
    assert cfg_admin.model == "admin-fast-model"
    assert cfg_admin.extra_params == {"reasoning_effort": "low"}

    # 留空 api_key 更新模型时保留原密钥
    api_access.save_config(
        db,
        "llm",
        {
            "adapter": "openai_compat",
            "base_url": "https://admin.example.invalid/v1",
            "api_key": "",
            "model": "admin-fast-model-v2",
        },
        data_dir=tmp_path,
    )
    cfg_admin2 = api_access.load_llm_config(db, data_dir=tmp_path)
    assert cfg_admin2.model == "admin-fast-model-v2"
    assert cfg_admin2.api_key == "sk-admin-ultra-secret-8888"

    # 删除管理台覆盖后回落环境变量
    api_access.delete_config(db, "llm")
    cfg_back = api_access.load_llm_config(db, data_dir=tmp_path)
    assert cfg_back.source == "env"
    assert cfg_back.model == "env-model-1"


def test_proxy_kwargs_direct_proxy_url_and_no_proxy(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "internal.local,.cn.example")
    cfg_direct = api_access.LLMAccessConfig(use_proxy=False, proxy_url="http://127.0.0.1:7890")
    assert api_access.build_httpx_kwargs(cfg_direct, "https://api.example.com/v1") == {"trust_env": False}

    cfg_proxy = api_access.LLMAccessConfig(use_proxy=True, proxy_url="http://127.0.0.1:7890", no_proxy="localhost,127.0.0.1")
    assert api_access.build_httpx_kwargs(cfg_proxy, "https://api.example.com/v1") == {
        "proxy": "http://127.0.0.1:7890",
        "trust_env": False,
    }
    # 命中 cfg.no_proxy 或环境 NO_PROXY 必须直连
    assert api_access.build_httpx_kwargs(cfg_proxy, "http://127.0.0.1:8000/v1") == {"trust_env": False}
    assert api_access.build_httpx_kwargs(cfg_proxy, "https://sub.cn.example/v1") == {"trust_env": False}


def test_switch_config_routes_tts_and_stt_to_new_base_url_and_custom_adapters(tmp_path):
    srv1 = _LoopbackMockServer()
    srv2 = _LoopbackMockServer()
    try:
        db = _make_db(tmp_path)
        # 1) 指向 srv1
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "openai_compat",
                "base_url": srv1.base_url,
                "api_key": "sk-tts-1",
                "model": "tts-model-a",
                "default_voice_id": "voice-default",
                "voices": [
                    {"id": "warm_en_f", "voice_id": "v-en-warm", "language": "en", "gender": "female"},
                    {"id": "calm_de_m", "voice_id": "v-de-calm", "language": "de", "gender": "male"},
                ],
                "extra_params": {"speed": 1.05},
                "use_proxy": False,
            },
            data_dir=tmp_path,
        )
        res1 = asyncio.run(
            tts_adapters.synthesize_with_config(
                api_access.load_tts_config(db, data_dir=tmp_path),
                text="Hello world",
                language="en",
                voice_preference="warm_en_f",
            )
        )
        assert res1.voice_id == "v-en-warm"
        assert res1.model == "tts-model-a"
        assert len(srv1.requests) == 1
        assert srv1.requests[0]["json"]["model"] == "tts-model-a"
        assert srv1.requests[0]["json"]["voice"] == "v-en-warm"
        assert srv1.requests[0]["json"]["speed"] == 1.05

        # 2) 仅修改配置切到 srv2 与新模型/新音色
        api_access.save_config(
            db,
            "tts",
            {
                "adapter": "openai_compat",
                "base_url": srv2.base_url,
                "api_key": "sk-tts-2",
                "model": "tts-model-b",
                "default_voice_id": "v-new-default",
                "voices": [],
                "use_proxy": False,
            },
            data_dir=tmp_path,
        )
        res2 = asyncio.run(
            tts_adapters.synthesize_with_config(
                api_access.load_tts_config(db, data_dir=tmp_path),
                text="Hello again",
                language="en",
                voice_preference="warm_en_f",  # 换厂商后找不到原偏好 → 回落新 default_voice_id
            )
        )
        assert res2.voice_id == "v-new-default"
        assert len(srv2.requests) == 1
        assert srv2.requests[0]["json"]["model"] == "tts-model-b"

        # 3) STT 同样只改配置即可切换端点与模型
        api_access.save_config(
            db,
            "stt",
            {
                "adapter": "openai_compat",
                "base_url": srv2.base_url,
                "api_key": "sk-stt-2",
                "model": "stt-model-b",
                "use_proxy": False,
            },
            data_dir=tmp_path,
        )
        stt_res = asyncio.run(
            stt_adapters.transcribe_with_config(
                api_access.load_stt_config(db, data_dir=tmp_path),
                audio_bytes=b"RIFF" + b"\x00" * 44,
                filename="clip.wav",
                language="en",
            )
        )
        assert stt_res.text == "hello from mock stt"
        assert stt_res.model == "stt-model-b"

        # 4) 新增自定义测试用 TTS 与 STT 适配器无需改业务代码
        class _CustomTTS:
            async def synthesize(self, *, text, language, voice_id, cfg):
                return tts_adapters.TTSAudioResult(
                    data=b"RIFF" + b"\x00" * 40,
                    ext="wav",
                    mime="audio/wav",
                    duration_ms=400,
                    adapter="custom_test_tts",
                    model=cfg.model,
                    voice_id=voice_id,
                )

        class _CustomSTT:
            async def transcribe(self, *, audio_bytes, filename, language, cfg):
                return stt_adapters.STTAdapterResult(
                    text="from custom stt",
                    language=language or "en",
                    latency_ms=5.0,
                    adapter="custom_test_stt",
                    model=cfg.model,
                )

        tts_adapters.register_tts_adapter("custom_test_tts", _CustomTTS())
        stt_adapters.register_stt_adapter("custom_test_stt", _CustomSTT())
        try:
            out_tts = asyncio.run(
                tts_adapters.synthesize_with_config(
                    api_access.TTSAccessConfig(adapter="custom_test_tts", model="c-1", default_voice_id="cv-1"),
                    text="hi",
                    language="en",
                )
            )
            assert out_tts.adapter == "custom_test_tts" and out_tts.voice_id == "cv-1"
            out_stt = asyncio.run(
                stt_adapters.transcribe_with_config(
                    api_access.STTAccessConfig(adapter="custom_test_stt", model="s-1"),
                    audio_bytes=b"00",
                    filename="a.wav",
                    language="en",
                )
            )
            assert out_stt.text == "from custom stt"
        finally:
            tts_adapters.unregister_tts_adapter("custom_test_tts")
            stt_adapters.unregister_stt_adapter("custom_test_stt")
    finally:
        srv1.close()
        srv2.close()


def test_missing_tts_config_raises_explicit_error_without_hardcoded_fallback(tmp_path, monkeypatch):
    for var in ("SE_API_TTS_ADAPTER", "SE_API_TTS_BASE_URL", "SE_API_TTS_API_KEY", "SE_API_TTS_MODEL", "SE_API_TTS_DEFAULT_VOICE_ID"):
        monkeypatch.delenv(var, raising=False)
    db = _make_db(tmp_path)
    cfg = api_access.load_tts_config(db, data_dir=tmp_path)
    with pytest.raises(tts_adapters.TTSAccessError):
        asyncio.run(tts_adapters.synthesize_with_config(cfg, text="Hello", language="en"))


def test_fish_tts_accepts_configurable_latency_param(monkeypatch):
    from app.voice import fish_tts

    captured: list[dict] = []

    class _FakeResp:
        status_code = 200
        content = b"ID3" + b"\x00" * 600
        headers = {"content-type": "audio/mpeg"}
        text = ""

    class _FakeClient:
        async def post(self, url, *, json=None, headers=None, timeout=None):
            captured.append(dict(json or {}))
            return _FakeResp()

    monkeypatch.setattr(fish_tts, "_client", lambda _state: _FakeClient())
    monkeypatch.setattr(fish_tts, "get_pool", lambda: None)

    data = asyncio.run(
        fish_tts.synthesize(
            "Hello",
            api_key="sk-fish-test",
            base_url="http://127.0.0.1:9999",
            model="s1",
            reference_id="ref-1",
            audio_format="mp3",
            extra_params={"latency": "balanced"},
        )
    )
    assert data.startswith(b"ID3")
    assert captured[0]["latency"] == "balanced"


def test_admin_api_access_crud_and_manual_connection_test(tmp_path):
    srv = _LoopbackMockServer()
    try:
        from app.admin.api.api_access import router as access_router

        db = _make_db(tmp_path)
        app = FastAPI()
        app.state.v2 = SimpleNamespace(db=db)
        app.state.engines = SimpleNamespace(settings=SimpleNamespace(data_path=tmp_path), llm=None)
        app.include_router(access_router, prefix="/api/admin")

        with TestClient(app) as client:
            r_put = client.put(
                "/api/admin/api-access/llm",
                json={
                    "adapter": "openai_compat",
                    "base_url": srv.base_url,
                    "api_key": "sk-loopback-secret",
                    "model": "fast-test-llm",
                    "use_proxy": False,
                },
            )
            assert r_put.status_code == 200, r_put.text
            body = r_put.json()
            assert body["config"]["api_key_set"] is True
            assert "sk-loopback-secret" not in json.dumps(body)

            # 管理员手动触发连接测试
            r_test = client.post("/api/admin/api-access/llm/test")
            assert r_test.status_code == 200, r_test.text
            t_data = r_test.json()
            assert t_data["ok"] is True
            assert t_data["model"] == "fast-test-llm"
            assert "sk-loopback-secret" not in json.dumps(t_data)
    finally:
        srv.close()
