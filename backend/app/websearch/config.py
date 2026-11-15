"""Encrypted runtime search settings; public responses never contain credentials."""
from __future__ import annotations

import json
import os
from pathlib import Path
from app.providers.crypto import CredentialCipher

DEFAULTS = {"enabled": True, "native_protocol": "auto", "cache_seconds": 180,
            "timeout_seconds": 8, "daily_limit": 300, "max_results": 5, "revision": 0}
PROTOCOLS = {"auto", "disabled", "deepseek_search", "openai_responses", "dashscope", "perplexity"}


def ensure(db):
    if getattr(db, "_web_search_ready", False): return
    with db._lock:
        db.conn.executescript("""
        CREATE TABLE IF NOT EXISTS web_search_settings (
            id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL, encrypted_key TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS web_search_cache (
            cache_key TEXT PRIMARY KEY, scope TEXT NOT NULL, snapshot TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS web_search_usage (
            day TEXT PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0
        );
        """)
        db._web_search_ready = True


def _cipher(db):
    def has_rows():
        with db._lock:
            search = db.conn.execute("SELECT 1 FROM web_search_settings WHERE encrypted_key!=''").fetchone()
            provider_table = db.conn.execute("SELECT 1 FROM sqlite_master WHERE name='provider_resources'").fetchone()
            return bool(search or (provider_table and db.conn.execute("SELECT 1 FROM provider_resources LIMIT 1").fetchone()))
    return CredentialCipher(Path(str(db.path)).parent, has_rows)


def load(db, *, secret=False):
    if db is None:
        return {**DEFAULTS, "enabled": False, "has_fallback_key": False}
    ensure(db)
    with db._lock:
        row = db.conn.execute("SELECT * FROM web_search_settings WHERE id=1").fetchone()
    data = {**DEFAULTS, **(json.loads(row["settings"]) if row else {})}
    override = os.getenv("SE_WEBSEARCH_TAVILY_KEY", "").strip()
    encrypted = row["encrypted_key"] if row else ""
    data.update(has_fallback_key=bool(override or encrypted), key_source="env" if override else "admin" if encrypted else "")
    if secret:
        data["fallback_key"] = override or (_cipher(db).decrypt(encrypted) if encrypted else "")
    return data


def save(db, patch):
    ensure(db)
    if not isinstance(patch, dict):
        raise ValueError("配置必须是对象")
    current = load(db)
    updated = {k: current[k] for k in DEFAULTS}
    if "enabled" in patch:
        if not isinstance(patch["enabled"], bool): raise ValueError("enabled 必须是布尔值")
        updated["enabled"] = patch["enabled"]
    if "native_protocol" in patch:
        if patch["native_protocol"] not in PROTOCOLS: raise ValueError("不支持的原生搜索协议")
        updated["native_protocol"] = patch["native_protocol"]
    for key, low, high in [("cache_seconds", 30, 3600), ("timeout_seconds", 2, 15),
                           ("daily_limit", 1, 100000), ("max_results", 1, 8)]:
        if key in patch:
            raw = patch[key]
            if isinstance(raw, bool) or not str(raw).isdigit() or not low <= int(raw) <= high:
                raise ValueError(f"{key} 必须在 {low} 到 {high} 之间")
            updated[key] = int(raw)
    key = str(patch.get("fallback_key") or "").strip()
    if len(key) > 8192 or any(ord(c) < 32 for c in key): raise ValueError("备用 Key 格式错误")
    with db._lock, db.conn:
        row = db.conn.execute("SELECT encrypted_key FROM web_search_settings WHERE id=1").fetchone()
        encrypted = row[0] if row else ""
        if key: encrypted = _cipher(db).encrypt(key)
        if patch.get("clear_fallback_key") is True: encrypted = ""
        updated["revision"] += 1
        db.conn.execute("INSERT OR REPLACE INTO web_search_settings VALUES(1,?,?)",
                        (json.dumps(updated), encrypted))
    return load(db)
