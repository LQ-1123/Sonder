"""可插拔 TTS 适配器注册表与通用音色解析（Sonder v2 设计文档 3.4 & 3.6）。

设计约束：
- 业务代码只调用本模块，不写死某家厂商名称、域名、模型或音色。
- 第一轮默认不自动切换到另一家写死的厂商；配置缺失或无效时抛明确 ``TTSAccessError``。
- 新增测试用或未来厂商适配器只需调用 ``register_tts_adapter``，无需改动聊天业务代码。
"""
from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

from app.providers.api_access import TTSAccessConfig, build_httpx_kwargs


class TTSAccessError(RuntimeError):
    """TTS 配置缺失、无效或上游合成失败。"""


@dataclass
class TTSAudioResult:
    data: bytes
    ext: str
    mime: str
    duration_ms: int
    adapter: str
    model: str
    voice_id: str


class TTSAdapter(Protocol):
    async def synthesize(
        self,
        *,
        text: str,
        language: str,
        voice_id: str,
        cfg: TTSAccessConfig,
    ) -> TTSAudioResult: ...


def _estimate_duration_ms(data: bytes, ext: str, text: str) -> int:
    if ext == "wav" and len(data) >= 44 and data[:4] == b"RIFF":
        try:
            import io
            import wave

            with wave.open(io.BytesIO(data), "rb") as wf:
                fr = wf.getframerate()
                frames = wf.getnframes()
                if fr > 0 and frames > 0 and frames < 0x10000000:
                    return max(200, int(frames / fr * 1000))
        except Exception:
            pass
    if ext == "mp3":
        try:
            from app.voice.fish_tts import estimate_mp3_duration_ms

            dur = estimate_mp3_duration_ms(data)
            if dur > 0:
                return max(200, int(dur))
        except Exception:
            pass
    return max(500, min(60_000, len(text.strip()) * 80))


def _mime_for_ext(ext: str) -> str:
    return {
        "mp3": "audio/mpeg",
        "wav": "audio/wav",
        "ogg": "audio/ogg",
        "opus": "audio/opus",
        "flac": "audio/flac",
        "aac": "audio/aac",
    }.get(ext.lower(), "audio/mpeg")


def resolve_voice_id(
    cfg: TTSAccessConfig,
    *,
    voice_preference: str = "",
    language: str = "en",
    gender: str = "",
) -> str:
    """按通用声线偏好 → (语言, 性别) → 语言 → 全局默认音色解析最终 voice_id。"""
    pref = str(voice_preference or "").strip()
    lang = str(language or "").strip().lower().replace("_", "-").split("-")[0]
    gen = str(gender or "").strip().lower()
    voices = cfg.voices or []

    if pref:
        for item in voices:
            if item.get("id") == pref or item.get("voice_id") == pref:
                return str(item["voice_id"])
    if lang and gen:
        for item in voices:
            item_lang = str(item.get("language") or "").lower().split("-")[0]
            if item_lang == lang and str(item.get("gender") or "").lower() == gen:
                return str(item["voice_id"])
    if lang:
        for item in voices:
            item_lang = str(item.get("language") or "").lower().split("-")[0]
            if item_lang == lang:
                return str(item["voice_id"])
    if cfg.default_voice_id.strip():
        return cfg.default_voice_id.strip()
    if voices:
        return str(voices[0]["voice_id"])
    return ""


class OpenAICompatTTSAdapter:
    """通用 OpenAI 兼容 TTS 适配器（POST {base_url}/audio/speech）。"""

    async def synthesize(
        self,
        *,
        text: str,
        language: str,
        voice_id: str,
        cfg: TTSAccessConfig,
    ) -> TTSAudioResult:
        del language
        base = cfg.base_url.strip().rstrip("/")
        if not base:
            raise TTSAccessError("TTS 未配置 base_url")
        if not cfg.model.strip():
            raise TTSAccessError("TTS 未配置 model")
        url = base + "/audio/speech"
        response_format = str(cfg.extra_params.get("response_format") or "mp3").strip().lower()
        payload: dict[str, Any] = {
            "model": cfg.model.strip(),
            "input": text,
            "voice": voice_id,
            "response_format": response_format,
        }
        for k, v in (cfg.extra_params or {}).items():
            if k not in ("model", "input", "voice"):
                payload[k] = v
        headers = {"Content-Type": "application/json"}
        if cfg.api_key.strip():
            headers["Authorization"] = f"Bearer {cfg.api_key.strip()}"

        client_kwargs = build_httpx_kwargs(cfg, url)
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(cfg.timeout_s, connect=min(cfg.timeout_s, 10.0)),
                **client_kwargs,
            ) as client:
                resp = await client.post(url, json=payload, headers=headers)
        except httpx.HTTPError as exc:
            raise TTSAccessError(f"TTS 请求失败: {type(exc).__name__}") from exc

        if resp.status_code >= 400 or not resp.content:
            raise TTSAccessError(f"TTS 上游返回错误（HTTP {resp.status_code}）")

        data = resp.content
        ext = "wav" if data.startswith(b"RIFF") else response_format
        return TTSAudioResult(
            data=data,
            ext=ext,
            mime=_mime_for_ext(ext),
            duration_ms=_estimate_duration_ms(data, ext, text),
            adapter="openai_compat",
            model=cfg.model.strip(),
            voice_id=voice_id,
        )


class FishTTSAdapter:
    """Fish 协议可注册适配器（无硬编码默认启用，支持 extra_params 覆盖 latency 等参数）。"""

    async def synthesize(
        self,
        *,
        text: str,
        language: str,
        voice_id: str,
        cfg: TTSAccessConfig,
    ) -> TTSAudioResult:
        del language
        from app.voice import fish_tts

        if not cfg.api_key.strip():
            raise TTSAccessError("Fish TTS 未配置 api_key")
        audio_format = str(cfg.extra_params.get("format") or "mp3").strip().lower()
        try:
            data = await fish_tts.synthesize(
                text,
                api_key=cfg.api_key.strip(),
                base_url=cfg.base_url.strip() or "https://api.fish.audio",
                model=cfg.model.strip() or "s1",
                reference_id=voice_id,
                audio_format=audio_format,
                timeout=cfg.timeout_s,
                extra_params=dict(cfg.extra_params or {}),
                proxy_kwargs=build_httpx_kwargs(cfg, cfg.base_url.strip() or "https://api.fish.audio"),
            )
        except Exception as exc:
            raise TTSAccessError(f"Fish TTS 合成失败: {type(exc).__name__}") from exc
        ext = "wav" if data.startswith(b"RIFF") else audio_format
        return TTSAudioResult(
            data=data,
            ext=ext,
            mime=_mime_for_ext(ext),
            duration_ms=_estimate_duration_ms(data, ext, text),
            adapter="fish",
            model=cfg.model.strip() or "s1",
            voice_id=voice_id,
        )


class EdgeTTSAdapter:
    """Edge TTS 可注册适配器（仅在显式配置 adapter='edge' 时使用）。"""

    async def synthesize(
        self,
        *,
        text: str,
        language: str,
        voice_id: str,
        cfg: TTSAccessConfig,
    ) -> TTSAudioResult:
        del language
        try:
            import edge_tts
        except ImportError as exc:
            raise TTSAccessError("Edge TTS 未安装 edge-tts 依赖") from exc

        rate = str(cfg.extra_params.get("rate") or "+0%")
        pitch = str(cfg.extra_params.get("pitch") or "+0Hz")
        with tempfile.TemporaryDirectory() as td:
            out_path = os.path.join(td, "edge.mp3")
            try:
                comm = edge_tts.Communicate(text, voice=voice_id, rate=rate, pitch=pitch)
                await comm.save(out_path)
                with open(out_path, "rb") as fh:
                    data = fh.read()
            except Exception as exc:
                raise TTSAccessError(f"Edge TTS 合成失败: {type(exc).__name__}") from exc
        if not data:
            raise TTSAccessError("Edge TTS 返回空音频")
        return TTSAudioResult(
            data=data,
            ext="mp3",
            mime="audio/mpeg",
            duration_ms=_estimate_duration_ms(data, "mp3", text),
            adapter="edge",
            model=cfg.model.strip() or "edge",
            voice_id=voice_id,
        )


_REGISTRY: dict[str, TTSAdapter] = {
    "openai_compat": OpenAICompatTTSAdapter(),
    "fish": FishTTSAdapter(),
    "edge": EdgeTTSAdapter(),
}


def register_tts_adapter(name: str, adapter: TTSAdapter) -> None:
    key = str(name or "").strip().lower()
    if not key:
        raise ValueError("TTS adapter name cannot be empty")
    _REGISTRY[key] = adapter


def unregister_tts_adapter(name: str) -> None:
    _REGISTRY.pop(str(name or "").strip().lower(), None)


def get_tts_adapter(name: str) -> TTSAdapter:
    key = str(name or "").strip().lower()
    if not key:
        raise TTSAccessError("未配置 TTS 适配器，请在管理台或服务端环境变量中显式填写")
    adapter = _REGISTRY.get(key)
    if adapter is None:
        raise TTSAccessError(f"未注册的 TTS 适配器: {key}")
    return adapter


def list_tts_adapters() -> list[str]:
    return sorted(_REGISTRY.keys())


async def synthesize_with_config(
    cfg: TTSAccessConfig,
    *,
    text: str,
    language: str = "en",
    voice_preference: str = "",
    gender: str = "",
) -> TTSAudioResult:
    """按统一配置解析音色并调用对应适配器；配置缺失直接报错，不静默切厂商。"""
    clean_text = (text or "").strip()
    if not clean_text:
        raise TTSAccessError("朗读文本为空")
    adapter = get_tts_adapter(cfg.adapter)
    voice_id = resolve_voice_id(
        cfg,
        voice_preference=voice_preference,
        language=language,
        gender=gender,
    )
    if not voice_id:
        raise TTSAccessError("TTS 未配置可用音色（请在管理台填写 default_voice_id 或 voices）")
    return await adapter.synthesize(
        text=clean_text,
        language=language,
        voice_id=voice_id,
        cfg=cfg,
    )
