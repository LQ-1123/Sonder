"""F2 按需点击朗读与严格缓存键（text + voice_id + adapter + base_url + model）。

设计约束（Sonder v2 设计文档 F2 & 3.6）：
- 用户不点击时不调用 TTS；点击某一句才合成。
- 缓存键至少包含文本、音色、适配器、base_url 与模型 ID；切换配置自动失效，绝不串用旧缓存。
- 多用户资产隔离：共享合成缓存落盘在 ``audio_dir/tts_cache/``，每个用户的消息再物化为
  带用户哈希前缀的独立文件名并登记 ``media_assets`` 归属。
- 失败时保留文字消息原样，更新 ``audio_status='failed'`` 与明确 ``audio_error``。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import time
from typing import Any

from app.logging_utils import get_logger
from app.providers import api_access
from app.v3 import latency_metrics
from app.v3.media_access import KIND_AUDIO, register_asset
from app.voice import tts_adapters
from app.voice.tts_adapters import TTSAccessError

log = get_logger(__name__)

_CACHE_SUBDIR = "tts_cache"
_VALID_EXTS = ("mp3", "wav", "ogg", "opus", "flac", "aac")


def compute_cache_key(
    *,
    text: str,
    voice_id: str,
    adapter: str,
    base_url: str,
    model: str,
) -> str:
    payload = {
        "text": (text or "").strip(),
        "voice_id": str(voice_id or "").strip(),
        "adapter": str(adapter or "").strip().lower(),
        "base_url": str(base_url or "").strip().rstrip("/"),
        "model": str(model or "").strip(),
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _user_short_hash(user_id: str) -> str:
    return hashlib.sha256(str(user_id or "local").encode("utf-8")).hexdigest()[:10]


def _find_cached_file(cache_dir: str, cache_key: str) -> tuple[str, str] | None:
    prefix = cache_key[:32]
    for ext in _VALID_EXTS:
        candidate = os.path.join(cache_dir, f"{prefix}.{ext}")
        if os.path.isfile(candidate) and os.path.getsize(candidate) > 0:
            return candidate, ext
    return None


def _write_atomic(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{time.time_ns()}.tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def _materialize_for_user(audio_dir: str, cache_path: str, cache_key: str, ext: str, user_id: str) -> str:
    fname = f"tts_{_user_short_hash(user_id)}_{cache_key[:20]}.{ext}"
    dst = os.path.join(audio_dir, fname)
    if not os.path.isfile(dst) or os.path.getsize(dst) <= 0:
        os.makedirs(audio_dir, exist_ok=True)
        tmp = f"{dst}.{os.getpid()}.{time.time_ns()}.tmp"
        shutil.copyfile(cache_path, tmp)
        os.replace(tmp, dst)
    return fname


async def speak_message(
    db: Any,
    audio_store: Any,
    *,
    message: dict[str, Any],
    friend: dict[str, Any],
    owner_user_id: str,
    data_dir: str | None = None,
) -> dict[str, Any]:
    """为单条消息按需合成或命中缓存朗读音频，并更新消息音频状态与 F1 延迟埋点。"""
    msg_id = str(message["id"])
    text = str(message.get("transcript") or "").strip()
    if not text:
        raise TTSAccessError("该消息没有可朗读的文字内容")
    if audio_store is None:
        raise TTSAccessError("音频存储未初始化")

    cfg = api_access.load_tts_config(db, data_dir=data_dir)
    lang = str(friend.get("reply_language") or friend.get("native_lang") or "en").strip().lower()
    voice_pref = str(friend.get("voice_preference") or "").strip()
    gender = str(friend.get("gender") or "").strip().lower()

    t0 = time.perf_counter()
    try:
        # 校验适配器与音色解析（配置缺失/非法直接报错，绝不静默切厂商）
        adapter_impl = tts_adapters.get_tts_adapter(cfg.adapter)
        voice_id = tts_adapters.resolve_voice_id(
            cfg,
            voice_preference=voice_pref,
            language=lang,
            gender=gender,
        )
        if not voice_id:
            raise TTSAccessError("TTS 未配置可用音色（请填写 default_voice_id 或 voices）")

        cache_key = compute_cache_key(
            text=text,
            voice_id=voice_id,
            adapter=cfg.adapter,
            base_url=cfg.base_url,
            model=cfg.model,
        )
        cache_dir = os.path.join(audio_store.audio_dir, _CACHE_SUBDIR)
        os.makedirs(cache_dir, exist_ok=True)

        hit = _find_cached_file(cache_dir, cache_key)
        cache_hit = hit is not None
        if hit is not None:
            cache_path, ext = hit
            duration_ms = int(message.get("duration_ms") or 0)
            if duration_ms <= 0:
                with open(cache_path, "rb") as fh:
                    raw_bytes = fh.read()
                duration_ms = tts_adapters._estimate_duration_ms(raw_bytes, ext, text)
            used_adapter = cfg.adapter
            used_model = cfg.model
        else:
            result = await adapter_impl.synthesize(
                text=text,
                language=lang,
                voice_id=voice_id,
                cfg=cfg,
            )
            ext = result.ext or "mp3"
            cache_path = os.path.join(cache_dir, f"{cache_key[:32]}.{ext}")
            await asyncio.to_thread(_write_atomic, cache_path, result.data)
            duration_ms = int(result.duration_ms or 500)
            used_adapter = result.adapter
            used_model = result.model

        user_filename = await asyncio.to_thread(
            _materialize_for_user,
            audio_store.audio_dir,
            cache_path,
            cache_key,
            ext,
            owner_user_id,
        )
        await asyncio.to_thread(register_asset, db, owner_user_id, KIND_AUDIO, user_filename)
        await asyncio.to_thread(
            db.update_message,
            msg_id,
            audio_path=user_filename,
            duration_ms=max(200, int(duration_ms)),
            audio_status="ready",
            audio_error="",
        )
        updated = await asyncio.to_thread(db.get_message, msg_id)
        tts_ms = (time.perf_counter() - t0) * 1000.0
        try:
            await asyncio.to_thread(
                latency_metrics.record_server_turn,
                db,
                user_id=owner_user_id,
                turn_ref=msg_id,
                channel="tts_click",
                upstream_mode="real",
                tts_ms=tts_ms,
                tts_cache_hit=cache_hit,
                server_total_ms=tts_ms,
                tts_adapter=used_adapter,
                tts_model=used_model,
            )
        except Exception:
            log.debug("tts_click latency metric skipped", exc_info=True)
        return {
            "message": updated or message,
            "audio_path": user_filename,
            "cache_hit": cache_hit,
            "adapter": used_adapter,
            "model": used_model,
            "voice_id": voice_id,
            "tts_ms": round(tts_ms, 2),
        }
    except Exception as exc:
        err_text = str(exc) or "语音朗读合成失败，请重试"
        try:
            await asyncio.to_thread(
                db.update_message,
                msg_id,
                audio_status="failed",
                audio_error=err_text[:240],
            )
        except Exception:
            log.debug("failed to persist tts failure state", exc_info=True)
        if isinstance(exc, TTSAccessError):
            raise
        raise TTSAccessError(err_text) from exc
