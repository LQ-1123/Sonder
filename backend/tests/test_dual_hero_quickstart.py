from datetime import datetime, timezone

from app.v2.db import DB
from app.v3 import penpal, sleep_chat
from app.v3.identity import reset_current_user, set_current_user


def _make_db(tmp_path):
    db = DB(tmp_path / "sonder.db")
    db.init()
    penpal.ensure_schema(db)
    return db


def test_quick_start_female_and_idempotency(tmp_path):
    db = _make_db(tmp_path)
    tok = set_current_user("u_hero_1")
    try:
        # 凌晨 03:00 北京时间（UTC 19:00）仍应直接发出神秘 App 开场消息
        late_night = datetime(2026, 12, 30, 19, 0, tzinfo=timezone.utc)
        res = penpal.quick_start_companion(
            db, "u_hero_1", gender="female", request_id="req-1", now=late_night
        )
        assert res["created"] is True
        assert res["idempotent"] is False
        assert res["hero"]["name"] == "桑妮薇娅"
        assert res["hero"]["vrm_preset"] == "shino"
        friend_id = res["penpal"]["friend_id"]

        friend = db.get_friend(friend_id, owner_user_id="u_hero_1")
        assert friend["name"] == "桑妮薇娅"
        assert friend["archetype_id"] == "companion_female"
        assert friend["timezone"] == "Asia/Shanghai"
        assert friend["reply_language"] == "zh"
        assert friend["nationality"] == ""

        msgs = db.recent_messages(friend_id, 20)
        transcripts = [m["transcript"] for m in msgs]
        assert penpal.AI_SYSTEM_NOTICE not in transcripts
        assert penpal.MYSTERY_APP_OPENING in transcripts
        assert len(msgs) == 1

        # 相同 request_id 幂等返回
        dup = penpal.quick_start_companion(
            db, "u_hero_1", gender="female", request_id="req-1", now=late_night
        )
        assert dup["created"] is False
        assert dup["idempotent"] is True
        assert dup["penpal"]["friend_id"] == friend_id
        assert len(db.recent_messages(friend_id, 20)) == 1
    finally:
        reset_current_user(tok)


def test_reset_allows_restarting_as_male_hero(tmp_path):
    db = _make_db(tmp_path)
    tok = set_current_user("u_hero_2")
    try:
        first = penpal.quick_start_companion(db, "u_hero_2", gender="female", request_id="r1")
        old_fid = first["penpal"]["friend_id"]
        old_pid = first["penpal"]["persona_id"]

        reset_res = penpal.reset_user_companion(db, "u_hero_2")
        assert reset_res["reset"] is True
        assert reset_res["had_penpal"] is True
        assert penpal.get_user_penpal(db, "u_hero_2") is None
        assert db.get_friend(old_fid, owner_user_id="u_hero_2") is None
        assert db.conn.execute("SELECT 1 FROM personas WHERE id=?", (old_pid,)).fetchone() is None

        second = penpal.quick_start_companion(db, "u_hero_2", gender="male", request_id="r2")
        assert second["created"] is True
        assert second["hero"]["name"] == "桑尼维亚"
        assert second["hero"]["vrm_preset"] == "male_casual"
        new_friend = db.get_friend(second["penpal"]["friend_id"], owner_user_id="u_hero_2")
        assert new_friend["archetype_id"] == "companion_male"
    finally:
        reset_current_user(tok)


def test_preview_voice_graceful_fallback(tmp_path):
    db = _make_db(tmp_path)
    res = penpal.preview_hero_voice(db, gender="female")
    assert res["fallback"] is True
    assert res["audio_url"] is None
    assert "桑妮薇娅" in res["sample_text"] or "你好" in res["sample_text"]


async def test_preview_voice_async_uses_tts_and_caches(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from app.providers import api_access
    from app.voice import tts_adapters

    db = _make_db(tmp_path)
    penpal._HERO_PREVIEW_CACHE.clear()
    calls = []

    fake_cfg = SimpleNamespace(
        configured=True,
        adapter="fish",
        model="s2.1-pro",
        default_voice_id="v_female",
        voices=[{"id": "hf", "voice_id": "v_female", "language": "zh", "gender": "female"}],
    )
    monkeypatch.setattr(api_access, "load_tts_config", lambda _db: fake_cfg)

    async def fake_synth(cfg, *, text, language="en", voice_preference="", gender=""):
        calls.append((text, gender))
        return SimpleNamespace(
            data=b"FAKE_MP3_BYTES",
            mime="audio/mpeg",
            adapter="fish",
            model="s2.1-pro",
            voice_id="v_female",
        )

    monkeypatch.setattr(tts_adapters, "synthesize_with_config", fake_synth)

    r1 = await penpal.preview_hero_voice_async(db, gender="female")
    r2 = await penpal.preview_hero_voice_async(db, gender="female")
    assert r1["fallback"] is False
    assert r1["adapter"] == "fish"
    assert r1["model"] == "s2.1-pro"
    assert r1["audio_url"].startswith("data:audio/mpeg;base64,")
    assert r2["audio_url"] == r1["audio_url"]
    assert len(calls) == 1


def test_soft_sleep_companion_stays_awake(tmp_path):
    db = _make_db(tmp_path)
    assert sleep_chat.is_soft_sleep_companion({"archetype_id": "companion_female"}) is True
    assert sleep_chat.is_soft_sleep_companion({"archetype_id": "penpal_en"}) is False

    tok = set_current_user("u_hero_3")
    try:
        res = penpal.quick_start_companion(db, "u_hero_3", gender="female", request_id="r3")
        friend = db.get_friend(res["penpal"]["friend_id"], owner_user_id="u_hero_3")
        late_night = datetime(2026, 12, 30, 19, 0, tzinfo=timezone.utc)
        st = sleep_chat.status(db, friend, now=late_night)
        assert st["state"] == "awake"
    finally:
        reset_current_user(tok)
