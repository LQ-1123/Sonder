"""与厂商无关的统一 API 接入配置层（LLM / TTS / STT / 质量审查）。

配置优先级（Sonder v2 设计文档 3.4）：
1. 管理台保存的 SQLite 加密配置（``api_access_configs`` 表，``source="admin"``）优先；
2. 未保存时读取服务端环境变量（``SE_API_*`` / 兼容 ``LLM_*``，``source="env"``）；
3. 均未配置时标记 ``source="unconfigured"``，**不静默回退到写死的某家厂商**。

安全约束：
- API Key 仅保存在服务端，采用 Fernet 加密（复用 ``CredentialCipher``）；
- ``public()`` 与所有日志、接口响应绝不返回完整密钥明文。
"""
from __future__ import annotations

import json
import os
import sqlite3
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from app.logging_utils import get_logger
from app.providers.crypto import CredentialCipher

log = get_logger(__name__)

VALID_KINDS = frozenset({"llm", "tts", "stt", "quality"})

DDL = """
CREATE TABLE IF NOT EXISTS api_access_configs (
    kind TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL DEFAULT '{}',
    api_key_enc TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def mask_key(key: str) -> str:
    raw = str(key or "").strip()
    if not raw:
        return ""
    if len(raw) <= 8:
        return "*" * len(raw)
    return f"{raw[:4]}...{raw[-4:]}"


def _parse_bool(raw: Any, default: bool = False) -> bool:
    if isinstance(raw, bool):
        return raw
    if raw is None or raw == "":
        return default
    return str(raw).strip().lower() in ("1", "true", "yes", "on")


def _parse_float(raw: Any, default: float, *, lo: float, hi: float) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, val))


def _parse_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return {}


def _parse_voices(raw: Any) -> list[dict[str, str]]:
    items = raw
    if isinstance(raw, str) and raw.strip():
        try:
            items = json.loads(raw)
        except ValueError:
            items = []
    if not isinstance(items, list):
        return []
    cleaned: list[dict[str, str]] = []
    for entry in items[:200]:
        if not isinstance(entry, dict):
            continue
        vid = str(entry.get("voice_id") or entry.get("id") or "").strip()[:120]
        if not vid:
            continue
        pref_id = str(entry.get("id") or vid).strip()[:80]
        cleaned.append({
            "id": pref_id,
            "voice_id": vid,
            "label": str(entry.get("label") or pref_id).strip()[:80],
            "language": str(entry.get("language") or "").strip().lower()[:16],
            "gender": str(entry.get("gender") or "").strip().lower()[:16],
            "style": str(entry.get("style") or "").strip()[:40],
        })
    return cleaned


def _norm_base_url(url: str) -> str:
    return str(url or "").strip().rstrip("/")


@dataclass
class LLMAccessConfig:
    adapter: str = "openai_compat"
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    extra_params: dict[str, Any] = field(default_factory=dict)
    timeout_s: float = 30.0
    use_proxy: bool = False
    proxy_url: str = ""
    no_proxy: str = ""
    source: str = field(default="unconfigured", compare=False)

    @property
    def configured(self) -> bool:
        return bool(self.base_url.strip() and self.model.strip())

    def public(self) -> dict[str, Any]:
        return {
            "kind": "llm",
            "adapter": self.adapter,
            "base_url": self.base_url,
            "model": self.model,
            "extra_params": dict(self.extra_params),
            "timeout_s": self.timeout_s,
            "use_proxy": self.use_proxy,
            "proxy_url": self.proxy_url,
            "no_proxy": self.no_proxy,
            "api_key_set": bool(self.api_key.strip()),
            "api_key_masked": mask_key(self.api_key),
            "configured": self.configured,
            "source": self.source,
        }


@dataclass
class TTSAccessConfig:
    adapter: str = ""
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    default_voice_id: str = ""
    voices: list[dict[str, str]] = field(default_factory=list)
    extra_params: dict[str, Any] = field(default_factory=dict)
    timeout_s: float = 30.0
    use_proxy: bool = False
    proxy_url: str = ""
    no_proxy: str = ""
    source: str = field(default="unconfigured", compare=False)

    @property
    def configured(self) -> bool:
        if not self.adapter.strip():
            return False
        if self.adapter == "edge":
            return bool(self.default_voice_id.strip() or self.voices)
        if self.adapter in ("openai_compat", "fish"):
            return bool(self.base_url.strip() and (self.default_voice_id.strip() or self.voices))
        return True

    def public(self) -> dict[str, Any]:
        return {
            "kind": "tts",
            "adapter": self.adapter,
            "base_url": self.base_url,
            "model": self.model,
            "default_voice_id": self.default_voice_id,
            "voices": list(self.voices),
            "extra_params": dict(self.extra_params),
            "timeout_s": self.timeout_s,
            "use_proxy": self.use_proxy,
            "proxy_url": self.proxy_url,
            "no_proxy": self.no_proxy,
            "api_key_set": bool(self.api_key.strip()),
            "api_key_masked": mask_key(self.api_key),
            "configured": self.configured,
            "source": self.source,
        }


@dataclass
class STTAccessConfig:
    adapter: str = ""
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    extra_params: dict[str, Any] = field(default_factory=dict)
    timeout_s: float = 30.0
    use_proxy: bool = False
    proxy_url: str = ""
    no_proxy: str = ""
    source: str = field(default="unconfigured", compare=False)

    @property
    def configured(self) -> bool:
        if not self.adapter.strip():
            return False
        if self.adapter == "local":
            return True
        if self.adapter in ("openai_compat", "siliconflow"):
            return bool(self.base_url.strip() and self.model.strip())
        return True

    def public(self) -> dict[str, Any]:
        return {
            "kind": "stt",
            "adapter": self.adapter,
            "base_url": self.base_url,
            "model": self.model,
            "extra_params": dict(self.extra_params),
            "timeout_s": self.timeout_s,
            "use_proxy": self.use_proxy,
            "proxy_url": self.proxy_url,
            "no_proxy": self.no_proxy,
            "api_key_set": bool(self.api_key.strip()),
            "api_key_masked": mask_key(self.api_key),
            "configured": self.configured,
            "source": self.source,
        }


@dataclass
class QualityAccessConfig:
    chat_mode: str = "async_sample"  # async_sample | sync | off
    sample_rate: float = 0.2
    source: str = field(default="default", compare=False)

    def public(self) -> dict[str, Any]:
        return {
            "kind": "quality",
            "chat_mode": self.chat_mode,
            "sample_rate": self.sample_rate,
            "source": self.source,
        }


def _host_matches_no_proxy(host: str, no_proxy_csv: str) -> bool:
    target = (host or "").strip().lower()
    if not target or not no_proxy_csv:
        return False
    for raw in no_proxy_csv.split(","):
        rule = raw.strip().lower()
        if not rule:
            continue
        if rule == "*":
            return True
        # Strip optional :port
        rule_host = rule.split(":", 1)[0]
        if rule_host.startswith("."):
            if target == rule_host[1:] or target.endswith(rule_host):
                return True
        elif target == rule_host or target.endswith("." + rule_host):
            return True
    return False


def build_httpx_kwargs(cfg: Any, target_url: str = "") -> dict[str, Any]:
    """按配置生成 httpx.AsyncClient 代理参数：支持直连、显式代理与 NO_PROXY 域名绕过。"""
    use_proxy = bool(getattr(cfg, "use_proxy", False))
    if not use_proxy:
        return {"trust_env": False}
    host = urlsplit(str(target_url or getattr(cfg, "base_url", "") or "")).hostname or ""
    combined_no_proxy = ",".join(
        part
        for part in (
            str(getattr(cfg, "no_proxy", "") or ""),
            os.getenv("NO_PROXY", ""),
            os.getenv("no_proxy", ""),
        )
        if part.strip()
    )
    if host and _host_matches_no_proxy(host, combined_no_proxy):
        return {"trust_env": False}
    proxy_url = str(getattr(cfg, "proxy_url", "") or "").strip()
    if proxy_url:
        return {"proxy": proxy_url, "trust_env": False}
    return {"trust_env": True}


def ensure_schema(db: Any) -> None:
    if db is None:
        return
    if getattr(db, "_api_access_schema_ready", False):
        return
    with db._lock, db.conn:
        db.conn.executescript(DDL)
    db._api_access_schema_ready = True


def _resolve_data_dir(db: Any, data_dir: Path | str | None = None) -> Path:
    if data_dir is not None:
        return Path(data_dir)
    if db is not None and getattr(db, "path", None):
        return Path(db.path).resolve().parent
    return Path(os.getenv("DATA_DIR", "data")).resolve()


def _cipher(db: Any, data_dir: Path | str | None = None) -> CredentialCipher:
    base = _resolve_data_dir(db, data_dir)

    def _has_rows() -> bool:
        if db is None:
            return False
        try:
            with db._lock:
                row = db.conn.execute(
                    "SELECT 1 FROM api_access_configs WHERE api_key_enc<>'' LIMIT 1"
                ).fetchone()
            return row is not None
        except sqlite3.Error:
            return False

    return CredentialCipher(base, _has_rows)


def _read_db_row(db: Any, kind: str) -> tuple[dict[str, Any], str] | None:
    if db is None:
        return None
    ensure_schema(db)
    try:
        with db._lock:
            row = db.conn.execute(
                "SELECT payload_json, api_key_enc FROM api_access_configs WHERE kind=?",
                (kind,),
            ).fetchone()
    except sqlite3.Error:
        return None
    if row is None:
        return None
    payload = _parse_dict(row[0])
    return payload, str(row[1] or "")


def _decrypt_key(db: Any, enc: str, data_dir: Path | str | None = None) -> str:
    if not enc:
        return ""
    return _cipher(db, data_dir).decrypt(enc)


def load_llm_config(db: Any = None, *, data_dir: Path | str | None = None) -> LLMAccessConfig:
    row = _read_db_row(db, "llm")
    if row is not None:
        payload, enc = row
        return LLMAccessConfig(
            adapter=str(payload.get("adapter") or "openai_compat").strip() or "openai_compat",
            base_url=_norm_base_url(payload.get("base_url") or ""),
            api_key=_decrypt_key(db, enc, data_dir),
            model=str(payload.get("model") or "").strip(),
            extra_params=_parse_dict(payload.get("extra_params")),
            timeout_s=_parse_float(payload.get("timeout_s"), 30.0, lo=1.0, hi=180.0),
            use_proxy=_parse_bool(payload.get("use_proxy"), False),
            proxy_url=str(payload.get("proxy_url") or "").strip(),
            no_proxy=str(payload.get("no_proxy") or "").strip(),
            source="admin",
        )

    base_url = _norm_base_url(os.getenv("SE_API_LLM_BASE_URL") or os.getenv("LLM_BASE_URL") or "")
    api_key = (os.getenv("SE_API_LLM_API_KEY") or os.getenv("LLM_API_KEY") or "").strip()
    model = (os.getenv("SE_API_LLM_MODEL") or os.getenv("LLM_MODEL") or "").strip()
    extra = _parse_dict(os.getenv("SE_API_LLM_EXTRA_PARAMS", ""))
    has_env = bool(os.getenv("SE_API_LLM_BASE_URL") or os.getenv("SE_API_LLM_MODEL") or os.getenv("SE_API_LLM_API_KEY") or api_key)
    return LLMAccessConfig(
        adapter=(os.getenv("SE_API_LLM_ADAPTER") or "openai_compat").strip() or "openai_compat",
        base_url=base_url,
        api_key=api_key,
        model=model,
        extra_params=extra,
        timeout_s=_parse_float(os.getenv("SE_API_LLM_TIMEOUT_S"), 30.0, lo=1.0, hi=180.0),
        use_proxy=_parse_bool(os.getenv("SE_API_LLM_USE_PROXY"), False),
        proxy_url=(os.getenv("SE_API_LLM_PROXY_URL") or "").strip(),
        no_proxy=(os.getenv("SE_API_LLM_NO_PROXY") or "").strip(),
        source="env" if has_env else "unconfigured",
    )


def load_tts_config(db: Any = None, *, data_dir: Path | str | None = None) -> TTSAccessConfig:
    row = _read_db_row(db, "tts")
    if row is not None:
        payload, enc = row
        return TTSAccessConfig(
            adapter=str(payload.get("adapter") or "").strip(),
            base_url=_norm_base_url(payload.get("base_url") or ""),
            api_key=_decrypt_key(db, enc, data_dir),
            model=str(payload.get("model") or "").strip(),
            default_voice_id=str(payload.get("default_voice_id") or "").strip(),
            voices=_parse_voices(payload.get("voices")),
            extra_params=_parse_dict(payload.get("extra_params")),
            timeout_s=_parse_float(payload.get("timeout_s"), 30.0, lo=1.0, hi=180.0),
            use_proxy=_parse_bool(payload.get("use_proxy"), False),
            proxy_url=str(payload.get("proxy_url") or "").strip(),
            no_proxy=str(payload.get("no_proxy") or "").strip(),
            source="admin",
        )

    adapter = (os.getenv("SE_API_TTS_ADAPTER") or "").strip()
    base_url = _norm_base_url(os.getenv("SE_API_TTS_BASE_URL") or "")
    api_key = (os.getenv("SE_API_TTS_API_KEY") or "").strip()
    model = (os.getenv("SE_API_TTS_MODEL") or "").strip()
    default_voice = (os.getenv("SE_API_TTS_DEFAULT_VOICE_ID") or "").strip()
    voices = _parse_voices(os.getenv("SE_API_TTS_VOICES", ""))
    extra = _parse_dict(os.getenv("SE_API_TTS_EXTRA_PARAMS", ""))
    has_env = bool(adapter or base_url or api_key or default_voice)
    return TTSAccessConfig(
        adapter=adapter,
        base_url=base_url,
        api_key=api_key,
        model=model,
        default_voice_id=default_voice,
        voices=voices,
        extra_params=extra,
        timeout_s=_parse_float(os.getenv("SE_API_TTS_TIMEOUT_S"), 30.0, lo=1.0, hi=180.0),
        use_proxy=_parse_bool(os.getenv("SE_API_TTS_USE_PROXY"), False),
        proxy_url=(os.getenv("SE_API_TTS_PROXY_URL") or "").strip(),
        no_proxy=(os.getenv("SE_API_TTS_NO_PROXY") or "").strip(),
        source="env" if has_env else "unconfigured",
    )


def load_stt_config(db: Any = None, *, data_dir: Path | str | None = None) -> STTAccessConfig:
    row = _read_db_row(db, "stt")
    if row is not None:
        payload, enc = row
        return STTAccessConfig(
            adapter=str(payload.get("adapter") or "").strip(),
            base_url=_norm_base_url(payload.get("base_url") or ""),
            api_key=_decrypt_key(db, enc, data_dir),
            model=str(payload.get("model") or "").strip(),
            extra_params=_parse_dict(payload.get("extra_params")),
            timeout_s=_parse_float(payload.get("timeout_s"), 30.0, lo=1.0, hi=180.0),
            use_proxy=_parse_bool(payload.get("use_proxy"), False),
            proxy_url=str(payload.get("proxy_url") or "").strip(),
            no_proxy=str(payload.get("no_proxy") or "").strip(),
            source="admin",
        )

    adapter = (os.getenv("SE_API_STT_ADAPTER") or "").strip()
    base_url = _norm_base_url(os.getenv("SE_API_STT_BASE_URL") or "")
    api_key = (os.getenv("SE_API_STT_API_KEY") or "").strip()
    model = (os.getenv("SE_API_STT_MODEL") or "").strip()
    extra = _parse_dict(os.getenv("SE_API_STT_EXTRA_PARAMS", ""))
    has_env = bool(adapter or base_url or api_key or model)
    return STTAccessConfig(
        adapter=adapter,
        base_url=base_url,
        api_key=api_key,
        model=model,
        extra_params=extra,
        timeout_s=_parse_float(os.getenv("SE_API_STT_TIMEOUT_S"), 30.0, lo=1.0, hi=180.0),
        use_proxy=_parse_bool(os.getenv("SE_API_STT_USE_PROXY"), False),
        proxy_url=(os.getenv("SE_API_STT_PROXY_URL") or "").strip(),
        no_proxy=(os.getenv("SE_API_STT_NO_PROXY") or "").strip(),
        source="env" if has_env else "unconfigured",
    )


def load_quality_config(db: Any = None) -> QualityAccessConfig:
    row = _read_db_row(db, "quality")
    if row is not None:
        payload, _ = row
        mode = str(payload.get("chat_mode") or "async_sample").strip().lower()
        if mode not in ("async_sample", "sync", "off"):
            mode = "async_sample"
        rate = _parse_float(payload.get("sample_rate"), 0.2, lo=0.0, hi=1.0)
        return QualityAccessConfig(chat_mode=mode, sample_rate=rate, source="admin")

    env_mode = (os.getenv("SE_QUALITY_CHAT_MODE") or "").strip().lower()
    env_rate = os.getenv("SE_QUALITY_SAMPLE_RATE")
    if env_mode in ("async_sample", "sync", "off") or env_rate is not None:
        mode = env_mode if env_mode in ("async_sample", "sync", "off") else "async_sample"
        rate = _parse_float(env_rate, 0.2, lo=0.0, hi=1.0)
        return QualityAccessConfig(chat_mode=mode, sample_rate=rate, source="env")
    return QualityAccessConfig(chat_mode="async_sample", sample_rate=0.2, source="default")


def save_config(
    db: Any,
    kind: str,
    data: dict[str, Any],
    *,
    data_dir: Path | str | None = None,
) -> dict[str, Any]:
    """校验、加密保存并立即生效（返回脱敏 public 视图）。"""
    if kind not in VALID_KINDS:
        raise ValueError(f"不支持的配置类型: {kind}")
    ensure_schema(db)
    existing = _read_db_row(db, kind)
    existing_enc = existing[1] if existing is not None else ""
    existing_payload = existing[0] if existing is not None else {}

    if kind == "quality":
        mode = str(data.get("chat_mode") or existing_payload.get("chat_mode") or "async_sample").strip().lower()
        if mode not in ("async_sample", "sync", "off"):
            raise ValueError("chat_mode 必须是 async_sample / sync / off")
        rate = _parse_float(data.get("sample_rate", existing_payload.get("sample_rate", 0.2)), 0.2, lo=0.0, hi=1.0)
        payload = {"chat_mode": mode, "sample_rate": rate}
        enc = ""
    else:
        raw_key = data.get("api_key")
        if raw_key == "__CLEAR__":
            enc = ""
        elif isinstance(raw_key, str) and raw_key.strip():
            enc = _cipher(db, data_dir).encrypt(raw_key.strip())
        else:
            enc = existing_enc

        if kind == "llm":
            adapter = str(data.get("adapter") or existing_payload.get("adapter") or "openai_compat").strip()
            if adapter != "openai_compat":
                raise ValueError(f"不支持的 LLM 适配器: {adapter}")
            payload = {
                "adapter": adapter,
                "base_url": _norm_base_url(data.get("base_url", existing_payload.get("base_url", ""))),
                "model": str(data.get("model", existing_payload.get("model", "")) or "").strip(),
                "extra_params": _parse_dict(data.get("extra_params", existing_payload.get("extra_params", {}))),
                "timeout_s": _parse_float(data.get("timeout_s", existing_payload.get("timeout_s", 30.0)), 30.0, lo=1.0, hi=180.0),
                "use_proxy": _parse_bool(data.get("use_proxy", existing_payload.get("use_proxy", False)), False),
                "proxy_url": str(data.get("proxy_url", existing_payload.get("proxy_url", "")) or "").strip(),
                "no_proxy": str(data.get("no_proxy", existing_payload.get("no_proxy", "")) or "").strip(),
            }
        elif kind == "tts":
            adapter = str(data.get("adapter", existing_payload.get("adapter", "")) or "").strip()
            payload = {
                "adapter": adapter,
                "base_url": _norm_base_url(data.get("base_url", existing_payload.get("base_url", ""))),
                "model": str(data.get("model", existing_payload.get("model", "")) or "").strip(),
                "default_voice_id": str(data.get("default_voice_id", existing_payload.get("default_voice_id", "")) or "").strip(),
                "voices": _parse_voices(data.get("voices", existing_payload.get("voices", []))),
                "extra_params": _parse_dict(data.get("extra_params", existing_payload.get("extra_params", {}))),
                "timeout_s": _parse_float(data.get("timeout_s", existing_payload.get("timeout_s", 30.0)), 30.0, lo=1.0, hi=180.0),
                "use_proxy": _parse_bool(data.get("use_proxy", existing_payload.get("use_proxy", False)), False),
                "proxy_url": str(data.get("proxy_url", existing_payload.get("proxy_url", "")) or "").strip(),
                "no_proxy": str(data.get("no_proxy", existing_payload.get("no_proxy", "")) or "").strip(),
            }
        else:  # stt
            adapter = str(data.get("adapter", existing_payload.get("adapter", "")) or "").strip()
            payload = {
                "adapter": adapter,
                "base_url": _norm_base_url(data.get("base_url", existing_payload.get("base_url", ""))),
                "model": str(data.get("model", existing_payload.get("model", "")) or "").strip(),
                "extra_params": _parse_dict(data.get("extra_params", existing_payload.get("extra_params", {}))),
                "timeout_s": _parse_float(data.get("timeout_s", existing_payload.get("timeout_s", 30.0)), 30.0, lo=1.0, hi=180.0),
                "use_proxy": _parse_bool(data.get("use_proxy", existing_payload.get("use_proxy", False)), False),
                "proxy_url": str(data.get("proxy_url", existing_payload.get("proxy_url", "")) or "").strip(),
                "no_proxy": str(data.get("no_proxy", existing_payload.get("no_proxy", "")) or "").strip(),
            }

    with db._lock, db.conn:
        db.conn.execute(
            """
            INSERT INTO api_access_configs(kind, payload_json, api_key_enc, updated_at)
            VALUES (?,?,?,?)
            ON CONFLICT(kind) DO UPDATE SET
                payload_json=excluded.payload_json,
                api_key_enc=excluded.api_key_enc,
                updated_at=excluded.updated_at
            """,
            (kind, json.dumps(payload, ensure_ascii=False), enc, _now_iso()),
        )
    return load_public_config(db, kind, data_dir=data_dir)


def delete_config(db: Any, kind: str) -> bool:
    if kind not in VALID_KINDS or db is None:
        return False
    ensure_schema(db)
    with db._lock, db.conn:
        return bool(db.conn.execute("DELETE FROM api_access_configs WHERE kind=?", (kind,)).rowcount)


def load_public_config(db: Any, kind: str, *, data_dir: Path | str | None = None) -> dict[str, Any]:
    if kind == "llm":
        return load_llm_config(db, data_dir=data_dir).public()
    if kind == "tts":
        return load_tts_config(db, data_dir=data_dir).public()
    if kind == "stt":
        return load_stt_config(db, data_dir=data_dir).public()
    if kind == "quality":
        return load_quality_config(db).public()
    raise ValueError(f"不支持的配置类型: {kind}")


def apply_llm_to_engines(engines: Any, cfg: LLMAccessConfig) -> None:
    """将统一 LLM 接入配置热更新到运行中的 engines.llm。"""
    if engines is None or not cfg.configured:
        return
    llm = getattr(engines, "llm", None)
    if llm is None or not hasattr(llm, "cfg"):
        return
    llm.cfg.base_url = cfg.base_url
    llm.cfg.api_key = cfg.api_key
    llm.cfg.model = cfg.model
    llm.cfg.timeout_s = cfg.timeout_s
    llm.cfg.extra_body = dict(cfg.extra_params)
    setattr(llm, "_access_proxy_cfg", cfg)
    # 丢弃旧 httpx/openai 客户端以便立刻使用新 base_url / key / proxy
    if hasattr(llm, "_client"):
        llm._client = None


def snapshot_all(db: Any, *, data_dir: Path | str | None = None) -> dict[str, Any]:
    from app.voice import stt_adapters, tts_adapters

    return {
        "priority_note": "管理台保存配置（admin）优先；未保存时读取服务端环境变量（env）；未配置时不回退到写死的厂商。",
        "configs": {
            "llm": load_llm_config(db, data_dir=data_dir).public(),
            "tts": load_tts_config(db, data_dir=data_dir).public(),
            "stt": load_stt_config(db, data_dir=data_dir).public(),
            "quality": load_quality_config(db).public(),
        },
        "adapters": {
            "llm": ["openai_compat"],
            "tts": tts_adapters.list_tts_adapters(),
            "stt": stt_adapters.list_stt_adapters(),
        },
    }
