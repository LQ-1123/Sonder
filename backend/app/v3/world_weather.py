"""Sonder v2 · 本地实时天气可插拔服务（严格隐私白名单，不输出任何真实地名或 IP）。

定位解析链（仅服务端内部用于查询天气）：
1. 显式传入的浏览器 GPS 经纬度 ``lat`` / ``lon``；
2. 配置 ``AMAP_API_KEY`` 时的高德 IP 定位；
3. 免费无 Key IP 定位（``ip-api.com``，2s 超时）；
4. 失败则进入温和兜底。

天气数据源链（30 分钟内存缓存，按粗粒度格点 / adcode 分桶）：
1. 配置 ``MOJI_APPCODE`` → 墨迹天气实况；
2. 配置 ``AMAP_API_KEY`` → 高德实况天气；
3. 免 Key 默认 → Open-Meteo 实时天气 API；
4. 离线/超时 → 静态温和兜底（``cloudy`` / ``多云``）。
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Query, Request

from app.logging_utils import get_logger

log = get_logger(__name__)

router = APIRouter(prefix="/api/v3/world", tags=["world-weather"])

BEIJING_TZ = ZoneInfo("Asia/Shanghai")
CACHE_TTL_SECONDS = 1800.0

_cache_lock = threading.Lock()
_weather_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_latest_snapshot: tuple[float, dict[str, Any]] | None = None


def clear_cache() -> None:
    """清空内存天气缓存（测试或手动刷新用）。"""
    global _latest_snapshot
    with _cache_lock:
        _weather_cache.clear()
        _latest_snapshot = None


def beijing_daylight_phase(now: datetime | None = None) -> tuple[str, str]:
    """返回北京时间 ``(daylight_phase, "HH:MM")``，与前端 ``resolveDaylightPhase`` 对齐。"""
    current = (now or datetime.now(timezone.utc)).astimezone(BEIJING_TZ)
    hour = current.hour
    if 5 <= hour <= 7:
        phase = "dawn"
    elif 8 <= hour <= 16:
        phase = "day"
    elif 17 <= hour <= 18:
        phase = "dusk"
    else:
        phase = "night"
    return phase, current.strftime("%H:%M")


def map_wmo_code(code: int) -> tuple[str, str]:
    """将 Open-Meteo WMO 天气码映射为标准 ``(condition, label_zh)``。"""
    try:
        c = int(code)
    except (TypeError, ValueError):
        return ("cloudy", "多云")
    if c == 0:
        return ("clear", "晴")
    if c in (1, 2):
        return ("cloudy", "多云")
    if c == 3:
        return ("cloudy", "阴")
    if c in (45, 48):
        return ("fog", "雾")
    if c in (51, 53, 55, 56, 57, 61, 80):
        return ("rain", "小雨")
    if c in (63, 66, 81):
        return ("rain", "中雨")
    if c in (65, 67, 82):
        return ("rain", "大雨")
    if c in (71, 77, 85):
        return ("snow", "小雪")
    if c in (73, 75, 86):
        return ("snow", "大雪")
    if c in (95, 96, 99):
        return ("storm", "雷雨")
    return ("cloudy", "多云")


def _map_zh_weather_text(text: str) -> tuple[str, str]:
    raw = str(text or "").strip()
    if not raw:
        return ("cloudy", "多云")
    if any(k in raw for k in ("雷", "暴")):
        return ("storm", raw)
    if "雪" in raw or "冰雹" in raw:
        return ("snow", raw)
    if "雨" in raw:
        return ("rain", raw)
    if any(k in raw for k in ("雾", "霾", "沙", "尘")):
        return ("fog", raw)
    if "晴" in raw:
        return ("clear", raw)
    return ("cloudy", raw)


def _safe_temp_int(value: Any) -> int | None:
    try:
        return int(round(float(value)))
    except (TypeError, ValueError):
        return None


def _build_snapshot(
    condition: str,
    label_zh: str,
    temp_c: int | None,
    source: str,
    now: datetime | None = None,
) -> dict[str, Any]:
    phase, hhmm = beijing_daylight_phase(now)
    allowed = {"clear", "cloudy", "rain", "storm", "snow", "fog"}
    norm_cond = condition if condition in allowed else "cloudy"
    # 严格白名单：绝不返回城市、省份、国家、adcode 或 IP
    return {
        "condition": norm_cond,
        "label_zh": str(label_zh or "多云")[:16],
        "temp_c": temp_c,
        "daylight_phase": phase,
        "beijing_time": hhmm,
        "source": source,
    }


def _default_http_get(url: str, *, headers: dict[str, str] | None = None, timeout: float = 2.5) -> dict[str, Any]:
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    return data if isinstance(data, dict) else {}


def _is_public_ip(ip: str) -> bool:
    clean = str(ip or "").strip()
    if not clean or clean in {"127.0.0.1", "::1", "localhost"}:
        return False
    return not (clean.startswith("10.") or clean.startswith("192.168.") or clean.startswith("172."))


def _fetch_moji_weather(lat: float, lon: float, appcode: str, http_get: Callable[..., Any]) -> dict[str, Any] | None:
    try:
        url = (
            "https://aliv18.data.moji.com/whapi/json/alicityweather/condition"
            f"?lat={urllib.parse.quote(str(lat))}&lon={urllib.parse.quote(str(lon))}"
        )
        data = http_get(
            url,
            headers={"Authorization": f"APPCODE {appcode}"},
            timeout=2.5,
        )
        cond_obj = ((data or {}).get("data") or {}).get("condition") or {}
        label = str(cond_obj.get("condition") or "").strip()
        if not label:
            return None
        norm_cond, label_zh = _map_zh_weather_text(label)
        return _build_snapshot(norm_cond, label_zh, _safe_temp_int(cond_obj.get("temp")), "moji")
    except Exception as exc:  # noqa: BLE001
        log.debug("moji weather fetch skipped: %s", type(exc).__name__)
        return None


def _fetch_amap_weather(
    adcode: str,
    amap_key: str,
    http_get: Callable[..., Any],
    now: datetime | None = None,
) -> dict[str, Any] | None:
    try:
        url = (
            "https://restapi.amap.com/v3/weather/weatherInfo"
            f"?key={urllib.parse.quote(amap_key)}&city={urllib.parse.quote(adcode)}&extensions=base"
        )
        data = http_get(url, timeout=2.5)
        if str(data.get("status") or "") != "1":
            return None
        lives = data.get("lives") or []
        if not lives or not isinstance(lives[0], dict):
            return None
        live = lives[0]
        label = str(live.get("weather") or "").strip()
        if not label:
            return None
        norm_cond, label_zh = _map_zh_weather_text(label)
        return _build_snapshot(norm_cond, label_zh, _safe_temp_int(live.get("temperature")), "amap", now=now)
    except Exception as exc:  # noqa: BLE001
        log.debug("amap weather fetch skipped: %s", type(exc).__name__)
        return None


def _resolve_amap_ip(client_ip: str, amap_key: str, http_get: Callable[..., Any]) -> str:
    try:
        ip_part = f"&ip={urllib.parse.quote(client_ip)}" if _is_public_ip(client_ip) else ""
        url = f"https://restapi.amap.com/v3/ip?key={urllib.parse.quote(amap_key)}{ip_part}"
        data = http_get(url, timeout=2.0)
        if str(data.get("status") or "") == "1":
            adcode = str(data.get("adcode") or "").strip()
            if adcode:
                return adcode
    except Exception as exc:  # noqa: BLE001
        log.debug("amap ip lookup skipped: %s", type(exc).__name__)
    return ""


def _resolve_free_ip_coords(client_ip: str, http_get: Callable[..., Any]) -> tuple[float, float] | None:
    try:
        target = f"http://ip-api.com/json/{urllib.parse.quote(client_ip)}" if _is_public_ip(client_ip) else "http://ip-api.com/json/"
        data = http_get(target, timeout=2.0)
        if data.get("status") == "success" and data.get("lat") is not None and data.get("lon") is not None:
            return float(data["lat"]), float(data["lon"])
    except Exception as exc:  # noqa: BLE001
        log.debug("free ip lookup skipped: %s", type(exc).__name__)
    return None


def _fetch_open_meteo(
    lat: float,
    lon: float,
    http_get: Callable[..., Any],
    now: datetime | None = None,
) -> dict[str, Any] | None:
    try:
        url = (
            "https://api.open-meteo.com/v1/forecast"
            f"?latitude={lat:.3f}&longitude={lon:.3f}"
            "&current=temperature_2m,weather_code&timezone=Asia%2FShanghai"
        )
        data = http_get(url, timeout=2.5)
        current = data.get("current") or {}
        if "weather_code" not in current:
            return None
        cond, label_zh = map_wmo_code(current.get("weather_code"))
        return _build_snapshot(cond, label_zh, _safe_temp_int(current.get("temperature_2m")), "open_meteo", now=now)
    except Exception as exc:  # noqa: BLE001
        log.debug("open-meteo fetch skipped: %s", type(exc).__name__)
        return None


def _cache_key_for(lat: float | None, lon: float | None, adcode: str, client_ip: str) -> str:
    if lat is not None and lon is not None:
        return f"geo:{round(float(lat), 1):.1f},{round(float(lon), 1):.1f}"
    if adcode:
        return f"adcode:{adcode}"
    if _is_public_ip(client_ip):
        return f"ip:{client_ip}"
    return "default"


def _store_cache(key: str, snapshot: dict[str, Any], ts: float) -> None:
    global _latest_snapshot
    with _cache_lock:
        _weather_cache[key] = (ts, dict(snapshot))
        _latest_snapshot = (ts, dict(snapshot))


def get_cached_weather_snapshot(
    user_key: str = "default",
    now: datetime | None = None,
) -> dict[str, Any]:
    """同步读取缓存天气（零网络阻塞，供 Prompt Composer 使用）。"""
    ts = now.timestamp() if now is not None else time.time()
    phase, hhmm = beijing_daylight_phase(now)
    with _cache_lock:
        entry = _weather_cache.get(user_key) or _latest_snapshot
        if entry is not None:
            saved_ts, saved_snap = entry
            if abs(ts - saved_ts) < CACHE_TTL_SECONDS:
                out = dict(saved_snap)
                out["daylight_phase"] = phase
                out["beijing_time"] = hhmm
                return out
    return _build_snapshot("cloudy", "多云", None, "fallback", now=now)


def resolve_local_weather(
    lat: float | None = None,
    lon: float | None = None,
    client_ip: str = "",
    *,
    http_get: Callable[..., Any] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """解析并返回当前用户的标准化实况天气（严格不含任何现实地名或 IP）。"""
    getter = http_get or _default_http_get
    ts = now.timestamp() if now is not None else time.time()
    moji_code = os.getenv("MOJI_APPCODE", "").strip()
    amap_key = os.getenv("AMAP_API_KEY", "").strip()

    initial_key = _cache_key_for(lat, lon, "", client_ip)
    with _cache_lock:
        cached = _weather_cache.get(initial_key)
        if cached is not None and (ts - cached[0]) < CACHE_TTL_SECONDS:
            phase, hhmm = beijing_daylight_phase(now)
            out = dict(cached[1])
            out["daylight_phase"] = phase
            out["beijing_time"] = hhmm
            return out

    snap: dict[str, Any] | None = None
    adcode = ""
    # 0. Resolve IP coordinates if not explicitly provided (enables Moji & Open-Meteo without GPS)
    eff_lat, eff_lon = lat, lon
    if eff_lat is None or eff_lon is None:
        if amap_key:
            adcode = _resolve_amap_ip(client_ip, amap_key, getter)
        if not adcode:
            ip_coords = _resolve_free_ip_coords(client_ip, getter)
            if ip_coords is not None:
                eff_lat, eff_lon = ip_coords

    # 1. Moji Weather (uses GPS or IP coords)
    if moji_code and eff_lat is not None and eff_lon is not None:
        snap = _fetch_moji_weather(eff_lat, eff_lon, moji_code, getter)
        if snap is not None:
            phase, hhmm = beijing_daylight_phase(now)
            snap["daylight_phase"] = phase
            snap["beijing_time"] = hhmm

    # 2. Amap Weather (uses adcode resolved from IP)
    if snap is None and amap_key and adcode:
        snap = _fetch_amap_weather(adcode, amap_key, getter, now=now)

    # 3. Free Open-Meteo (default keyless path)
    if snap is None and eff_lat is not None and eff_lon is not None:
        snap = _fetch_open_meteo(eff_lat, eff_lon, getter, now=now)

    if snap is None:
        # Do NOT cache transient fallback or overwrite a previously valid snapshot
        return _build_snapshot("cloudy", "多云", None, "fallback", now=now)

    cache_key = _cache_key_for(eff_lat, eff_lon, adcode, client_ip)
    _store_cache(initial_key, snap, ts)
    if cache_key != initial_key:
        _store_cache(cache_key, snap, ts)
    return snap


@router.get("/local-weather")
async def get_local_weather(
    request: Request,
    lat: float | None = Query(default=None, ge=-90, le=90),
    lon: float | None = Query(default=None, ge=-180, le=180),
) -> dict[str, Any]:
    client_ip = ""
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        client_ip = forwarded.split(",")[0].strip()
    elif request.client is not None:
        client_ip = str(request.client.host or "")
    return await asyncio.to_thread(resolve_local_weather, lat=lat, lon=lon, client_ip=client_ip)
