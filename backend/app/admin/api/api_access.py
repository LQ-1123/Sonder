"""管理台 API：与厂商无关的通用 API 接入层配置与手动连接测试（/api/admin/api-access）。"""
from __future__ import annotations

import time
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Request

from app.admin.api import deps
from app.providers import api_access
from app.voice import stt_adapters, tts_adapters

router = APIRouter(prefix="/api-access")


def _data_dir(request: Request):
    engines = getattr(request.app.state, "engines", None)
    settings = getattr(engines, "settings", None) if engines is not None else None
    if settings is not None and getattr(settings, "data_path", None):
        return settings.data_path
    return None


@router.get("")
async def get_api_access(request: Request) -> dict[str, Any]:
    db = deps.db(request)
    return api_access.snapshot_all(db, data_dir=_data_dir(request))


@router.put("/{kind}")
async def put_api_access(kind: str, body: dict[str, Any], request: Request) -> dict[str, Any]:
    if kind not in api_access.VALID_KINDS:
        raise HTTPException(status_code=400, detail=f"不支持的配置类型: {kind}")
    db = deps.db(request)
    ddir = _data_dir(request)
    try:
        saved = api_access.save_config(db, kind, body, data_dir=ddir)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    if kind == "llm":
        engines = getattr(request.app.state, "engines", None)
        api_access.apply_llm_to_engines(engines, api_access.load_llm_config(db, data_dir=ddir))
    return {"ok": True, "config": saved, "snapshot": api_access.snapshot_all(db, data_dir=ddir)}


@router.delete("/{kind}")
async def delete_api_access(kind: str, request: Request) -> dict[str, Any]:
    if kind not in api_access.VALID_KINDS:
        raise HTTPException(status_code=400, detail=f"不支持的配置类型: {kind}")
    db = deps.db(request)
    ddir = _data_dir(request)
    removed = api_access.delete_config(db, kind)
    if kind == "llm":
        engines = getattr(request.app.state, "engines", None)
        api_access.apply_llm_to_engines(engines, api_access.load_llm_config(db, data_dir=ddir))
    return {"ok": True, "deleted": removed, "snapshot": api_access.snapshot_all(db, data_dir=ddir)}


@router.post("/{kind}/test")
async def test_api_access(kind: str, request: Request) -> dict[str, Any]:
    """管理员手动触发的连接测试（绝不自动探测，响应绝不泄露密钥）。"""
    db = deps.db(request)
    ddir = _data_dir(request)
    t0 = time.perf_counter()

    if kind == "llm":
        cfg = api_access.load_llm_config(db, data_dir=ddir)
        if not cfg.configured:
            return {"ok": False, "kind": "llm", "adapter": cfg.adapter, "model": cfg.model, "detail": "LLM 未配置 base_url 或 model"}
        url = cfg.base_url.rstrip("/") + "/chat/completions"
        headers = {"Content-Type": "application/json"}
        if cfg.api_key:
            headers["Authorization"] = f"Bearer {cfg.api_key}"
        payload: dict[str, Any] = {
            "model": cfg.model,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 8,
            "stream": False,
        }
        for k, v in (cfg.extra_params or {}).items():
            if k not in ("model", "messages", "stream"):
                payload[k] = v
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(min(cfg.timeout_s, 15.0), connect=min(cfg.timeout_s, 8.0)),
                **api_access.build_httpx_kwargs(cfg, url),
            ) as client:
                resp = await client.post(url, json=payload, headers=headers)
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            if resp.status_code >= 400:
                return {"ok": False, "kind": "llm", "adapter": cfg.adapter, "model": cfg.model, "latency_ms": ms, "detail": f"上游返回 HTTP {resp.status_code}"}
            return {"ok": True, "kind": "llm", "adapter": cfg.adapter, "model": cfg.model, "latency_ms": ms, "detail": "连接正常"}
        except Exception as exc:
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"ok": False, "kind": "llm", "adapter": cfg.adapter, "model": cfg.model, "latency_ms": ms, "detail": f"连接失败: {type(exc).__name__}"}

    if kind == "tts":
        cfg = api_access.load_tts_config(db, data_dir=ddir)
        try:
            result = await tts_adapters.synthesize_with_config(cfg, text="Hello", language="en")
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {
                "ok": True,
                "kind": "tts",
                "adapter": result.adapter,
                "model": result.model,
                "voice_id": result.voice_id,
                "audio_bytes": len(result.data),
                "latency_ms": ms,
                "detail": "合成正常",
            }
        except Exception as exc:
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"ok": False, "kind": "tts", "adapter": cfg.adapter, "model": cfg.model, "latency_ms": ms, "detail": str(exc)}

    if kind == "stt":
        cfg = api_access.load_stt_config(db, data_dir=ddir)
        if cfg.adapter == "local":
            return {"ok": True, "kind": "stt", "adapter": "local", "model": cfg.model or "local", "latency_ms": 0.0, "detail": "本地 STT 模式"}
        try:
            silent_wav = stt_adapters.pcm16_to_wav_bytes(b"\x00" * 3200, 16000)
            result = await stt_adapters.transcribe_with_config(cfg, audio_bytes=silent_wav, filename="probe.wav", language="en")
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"ok": True, "kind": "stt", "adapter": result.adapter, "model": result.model, "latency_ms": ms, "detail": "转写接口连通"}
        except Exception as exc:
            ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {"ok": False, "kind": "stt", "adapter": cfg.adapter, "model": cfg.model, "latency_ms": ms, "detail": str(exc)}

    if kind == "quality":
        cfg = api_access.load_quality_config(db)
        return {"ok": True, "kind": "quality", "chat_mode": cfg.chat_mode, "sample_rate": cfg.sample_rate, "detail": "配置有效"}

    raise HTTPException(status_code=400, detail=f"不支持的配置类型: {kind}")
