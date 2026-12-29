"""可插拔 STT 适配器注册表（Sonder v2 设计文档 3.4）。

支持：
- ``openai_compat``：通用 OpenAI 兼容 ``POST {base_url}/audio/transcriptions``（multipart）；
- ``siliconflow``：兼容既有 SiliconFlow 语音转写协议；
- ``local``：委托本地 STTEngine；
- 任意通过 ``register_stt_adapter`` 注册的自定义测试/厂商适配器，无需改动聊天业务代码。
"""
from __future__ import annotations

import io
import time
import wave
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

from app.providers.api_access import STTAccessConfig, build_httpx_kwargs


class STTAccessError(RuntimeError):
    """STT 配置缺失、无效或上游转写失败。"""


@dataclass
class STTAdapterResult:
    text: str
    language: str
    latency_ms: float
    adapter: str
    model: str


class STTAdapter(Protocol):
    async def transcribe(
        self,
        *,
        audio_bytes: bytes,
        filename: str,
        language: str | None,
        cfg: STTAccessConfig,
    ) -> STTAdapterResult: ...


def pcm16_to_wav_bytes(pcm16: bytes, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16)
    return buf.getvalue()


class OpenAICompatSTTAdapter:
    """通用 OpenAI 兼容转写适配器（POST {base_url}/audio/transcriptions）。"""

    async def transcribe(
        self,
        *,
        audio_bytes: bytes,
        filename: str,
        language: str | None,
        cfg: STTAccessConfig,
    ) -> STTAdapterResult:
        base = cfg.base_url.strip().rstrip("/")
        if not base:
            raise STTAccessError("STT 未配置 base_url")
        if not cfg.model.strip():
            raise STTAccessError("STT 未配置 model")
        url = base + "/audio/transcriptions"
        headers: dict[str, str] = {}
        if cfg.api_key.strip():
            headers["Authorization"] = f"Bearer {cfg.api_key.strip()}"

        form_data: dict[str, str] = {"model": cfg.model.strip()}
        if language:
            form_data["language"] = str(language).strip().split("-")[0]
        for k, v in (cfg.extra_params or {}).items():
            if k not in ("model", "file") and v is not None:
                form_data[str(k)] = str(v)

        files = {"file": (filename or "audio.wav", audio_bytes, "audio/wav")}
        client_kwargs = build_httpx_kwargs(cfg, url)
        t0 = time.perf_counter()
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(cfg.timeout_s, connect=min(cfg.timeout_s, 10.0)),
                **client_kwargs,
            ) as client:
                resp = await client.post(url, data=form_data, files=files, headers=headers)
        except httpx.HTTPError as exc:
            raise STTAccessError(f"STT 请求失败: {type(exc).__name__}") from exc
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        if resp.status_code >= 400:
            raise STTAccessError(f"STT 上游返回错误（HTTP {resp.status_code}）")
        try:
            body = resp.json()
        except ValueError as exc:
            raise STTAccessError("STT 返回非 JSON 响应") from exc
        text = str(body.get("text") or "").strip()
        lang = str(body.get("language") or language or "en").strip()
        return STTAdapterResult(
            text=text,
            language=lang,
            latency_ms=elapsed_ms,
            adapter=cfg.adapter or "openai_compat",
            model=cfg.model.strip(),
        )


_REGISTRY: dict[str, STTAdapter] = {
    "openai_compat": OpenAICompatSTTAdapter(),
    "siliconflow": OpenAICompatSTTAdapter(),
}


def register_stt_adapter(name: str, adapter: STTAdapter) -> None:
    key = str(name or "").strip().lower()
    if not key:
        raise ValueError("STT adapter name cannot be empty")
    _REGISTRY[key] = adapter


def unregister_stt_adapter(name: str) -> None:
    _REGISTRY.pop(str(name or "").strip().lower(), None)


def get_stt_adapter(name: str) -> STTAdapter:
    key = str(name or "").strip().lower()
    if not key:
        raise STTAccessError("未配置 STT 适配器，请在管理台或服务端环境变量中显式填写")
    adapter = _REGISTRY.get(key)
    if adapter is None:
        raise STTAccessError(f"未注册的 STT 适配器: {key}")
    return adapter


def list_stt_adapters() -> list[str]:
    return sorted(set(_REGISTRY.keys()) | {"local"})


async def transcribe_with_config(
    cfg: STTAccessConfig,
    *,
    audio_bytes: bytes,
    filename: str = "audio.wav",
    language: str | None = None,
) -> STTAdapterResult:
    adapter = get_stt_adapter(cfg.adapter)
    return await adapter.transcribe(
        audio_bytes=audio_bytes,
        filename=filename,
        language=language,
        cfg=cfg,
    )
