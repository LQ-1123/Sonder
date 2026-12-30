from datetime import datetime, timezone

from fastapi.testclient import TestClient

from app.v3 import world_weather


def test_map_wmo_code_and_beijing_daylight():
    assert world_weather.map_wmo_code(0) == ("clear", "晴")
    assert world_weather.map_wmo_code(2) == ("cloudy", "多云")
    assert world_weather.map_wmo_code(61) == ("rain", "小雨")
    assert world_weather.map_wmo_code(95) == ("storm", "雷雨")
    assert world_weather.map_wmo_code(71) == ("snow", "小雪")
    assert world_weather.map_wmo_code(45) == ("fog", "雾")

    # UTC 11:30 == Beijing 19:30 -> night
    phase, hhmm = world_weather.beijing_daylight_phase(
        datetime(2026, 12, 30, 11, 30, tzinfo=timezone.utc)
    )
    assert phase == "night" and hhmm == "19:30"

    # UTC 22:00 == Beijing 06:00 -> dawn
    phase_dawn, hhmm_dawn = world_weather.beijing_daylight_phase(
        datetime(2026, 12, 30, 22, 0, tzinfo=timezone.utc)
    )
    assert phase_dawn == "dawn" and hhmm_dawn == "06:00"

    # UTC 04:00 == Beijing 12:00 -> day
    phase_day, hhmm_day = world_weather.beijing_daylight_phase(
        datetime(2026, 12, 30, 4, 0, tzinfo=timezone.utc)
    )
    assert phase_day == "day" and hhmm_day == "12:00"

    # UTC 09:30 == Beijing 17:30 -> dusk
    phase_dusk, hhmm_dusk = world_weather.beijing_daylight_phase(
        datetime(2026, 12, 30, 9, 30, tzinfo=timezone.utc)
    )
    assert phase_dusk == "dusk" and hhmm_dusk == "17:30"


def test_provider_fallback_and_privacy_allowlist(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()

    def failing_get(url, **kwargs):
        raise TimeoutError("network down")

    snap = world_weather.resolve_local_weather(lat=31.23, lon=121.47, http_get=failing_get)
    assert snap["source"] == "fallback"
    assert snap["condition"] in {"clear", "cloudy", "rain", "storm", "snow", "fog"}
    assert set(snap.keys()) == {
        "condition",
        "label_zh",
        "temp_c",
        "daylight_phase",
        "beijing_time",
        "source",
    }
    for forbidden in ("city", "country", "region", "province", "ip", "adcode"):
        assert forbidden not in snap


def test_open_meteo_success_and_30min_cache(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()
    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        return {"current": {"weather_code": 61, "temperature_2m": 16.4}}

    t0 = datetime(2026, 12, 30, 11, 20, tzinfo=timezone.utc)
    s1 = world_weather.resolve_local_weather(lat=31.231, lon=121.472, http_get=fake_get, now=t0)
    s2 = world_weather.resolve_local_weather(lat=31.234, lon=121.474, http_get=fake_get, now=t0)
    assert s1["source"] == "open_meteo" and s1["label_zh"] == "小雨" and s1["temp_c"] == 16
    assert s2 == s1 and len(calls) == 1
    assert world_weather.get_cached_weather_snapshot(now=t0)["label_zh"] == "小雨"


def test_moji_and_amap_priority(monkeypatch):
    monkeypatch.setenv("MOJI_APPCODE", "test-moji-code")
    monkeypatch.setenv("AMAP_API_KEY", "test-amap-key")
    world_weather.clear_cache()

    def fake_moji(url, **kwargs):
        assert "moji" in url.lower()
        return {"data": {"condition": {"condition": "阵雨", "temp": "18"}}}

    snap = world_weather.resolve_local_weather(lat=31.23, lon=121.47, http_get=fake_moji)
    assert snap["source"] == "moji"
    assert snap["condition"] == "rain"
    assert snap["temp_c"] == 18

    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    world_weather.clear_cache()

    def fake_amap(url, **kwargs):
        if "ip?" in url:
            return {"status": "1", "adcode": "310000"}
        return {"status": "1", "lives": [{"weather": "晴", "temperature": "21"}]}

    snap2 = world_weather.resolve_local_weather(client_ip="1.2.3.4", http_get=fake_amap)
    assert snap2["source"] == "amap"
    assert snap2["condition"] == "clear"
    assert snap2["label_zh"] == "晴"
    assert snap2["temp_c"] == 21
    assert "adcode" not in snap2


def test_local_weather_endpoint_privacy(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()
    from fastapi import FastAPI

    app = FastAPI()
    app.include_router(world_weather.router)
    client = TestClient(app)

    monkeypatch.setattr(
        world_weather,
        "resolve_local_weather",
        lambda **kwargs: {
            "condition": "cloudy",
            "label_zh": "多云",
            "temp_c": None,
            "daylight_phase": "night",
            "beijing_time": "19:30",
            "source": "fallback",
        },
    )
    resp = client.get("/api/v3/world/local-weather")
    assert resp.status_code == 200
    data = resp.json()
    assert set(data.keys()) == {
        "condition",
        "label_zh",
        "temp_c",
        "daylight_phase",
        "beijing_time",
        "source",
    }


def test_fallback_does_not_poison_valid_cache(monkeypatch):
    monkeypatch.delenv("MOJI_APPCODE", raising=False)
    monkeypatch.delenv("AMAP_API_KEY", raising=False)
    world_weather.clear_cache()
    t0 = datetime(2026, 12, 30, 11, 20, tzinfo=timezone.utc)

    good = world_weather.resolve_local_weather(
        lat=31.2,
        lon=121.5,
        http_get=lambda url, **kw: {"current": {"weather_code": 61, "temperature_2m": 15}},
        now=t0,
    )
    assert good["source"] == "open_meteo"

    # Transient failure on a different grid point must NOT overwrite _latest_snapshot
    fb = world_weather.resolve_local_weather(
        lat=39.9,
        lon=116.4,
        http_get=lambda url, **kw: (_ for _ in ()).throw(TimeoutError("boom")),
        now=t0,
    )
    assert fb["source"] == "fallback"
    assert world_weather.get_cached_weather_snapshot(now=t0)["source"] == "open_meteo"

    # Subsequent retry on 39.9,116.4 must NOT hit a poisoned fallback cache entry
    recovered = world_weather.resolve_local_weather(
        lat=39.9,
        lon=116.4,
        http_get=lambda url, **kw: {"current": {"weather_code": 0, "temperature_2m": 10}},
        now=t0,
    )
    assert recovered["source"] == "open_meteo" and recovered["label_zh"] == "晴"
