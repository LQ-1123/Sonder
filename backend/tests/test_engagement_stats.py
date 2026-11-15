from datetime import datetime, timedelta, timezone

import pytest

from app.v2.db import DB
from app.v3 import ads
from app.v3.schema import ensure_schema

UTC = timezone.utc
NOW = datetime(2026, 11, 15, 16, 0, tzinfo=UTC)  # Monday in Shanghai


@pytest.fixture()
def db(tmp_path):
    database = DB(str(tmp_path / "metrics.db"))
    database.init()
    ensure_schema(database, seed=False)
    ads.ensure_ads_schema(database)
    yield database
    database.close()


def delivery(db, ident="d1", *, test=False):
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO ads_deliveries(id,user_id,campaign_id,brand_id,channel,reserved_at,context) "
                        "VALUES (?,'u','c','b','feed',?,?)", (ident, NOW.isoformat(), '{"is_test":true}' if test else '{}'))


def test_event_history_survives_close_report_and_retry(db):
    delivery(db)
    for kind in ("impression", "impression", "click", "click", "close", "report"):
        ads.record_event(db, user_id="u", delivery_id="d1", event_type=kind, now=NOW)
    result = ads.campaign_stats(db)["items"][0]
    assert (result["impressions"], result["clicks"], result["closes"], result["reports"]) == (1, 1, 1, 1)
    assert db.conn.execute("SELECT COUNT(*) FROM ads_events").fetchone()[0] == 4


def test_shanghai_monday_exposure_cohort_counts_later_click_excludes_tests(db):
    delivery(db)
    delivery(db, "test", test=True)
    ads.record_event(db, user_id="u", delivery_id="d1", event_type="impression", now=NOW)
    ads.record_event(db, user_id="u", delivery_id="d1", event_type="click", now=NOW + timedelta(days=8))
    ads.record_event(db, user_id="u", delivery_id="test", event_type="impression", now=NOW)
    result = ads.campaign_stats(db, period="week", start="2026-11-16", end="2026-11-16")["items"]
    assert len(result) == 1
    assert result[0]["bucket"] == "2026-11-16"
    assert (result[0]["impressions"], result[0]["clicks"], result[0]["ctr"]) == (1, 1, 1)


@pytest.mark.parametrize(("period", "expected"), [("day", "2026-11-16"), ("month", "2026-11"), ("year", "2026")])
def test_reporting_bucket_calendar_boundaries_and_orphan_clicks(db, period, expected):
    delivery(db)
    delivery(db, "orphan")
    ads.record_event(db, user_id="u", delivery_id="d1", event_type="impression", now=NOW)
    ads.record_event(db, user_id="u", delivery_id="orphan", event_type="click", now=NOW)
    result = ads.campaign_stats(db, period=period, channel="feed")["items"][0]
    assert result["bucket"] == expected and result["impressions"] == 1 and result["clicks"] == 0
    assert ads.campaign_stats(db, period=period, channel="chat")["items"] == []


def test_legacy_duplicate_events_deduplicate_without_destructive_migration(db):
    delivery(db)
    with db._lock, db.conn:
        for ident in ("old1", "old2"):
            db.conn.execute("INSERT INTO ads_events VALUES(?, 'd1','u','impression','{}',?)", (ident, NOW.isoformat()))
    assert ads.campaign_stats(db)["items"][0]["impressions"] == 1
    assert db.conn.execute("SELECT COUNT(*) FROM ads_events").fetchone()[0] == 2
    import sqlite3
    with pytest.raises(sqlite3.IntegrityError, match="immutable"):
        db.conn.execute("UPDATE ads_events SET created_at='changed'")


def test_engagement_union_across_devices_and_midnight(db):
    from app.v3 import engagement
    # Overlapping two-device reading is 20 seconds, not an effective day.
    engagement.record_interval(db, "u", "feed", "a", NOW, NOW + timedelta(seconds=20))
    engagement.record_interval(db, "u", "feed", "b", NOW, NOW + timedelta(seconds=20))
    assert engagement.user_rollup(db, "u", now=NOW)["effective_days_7"] == 0
    engagement.record_interval(db, "u", "feed", "c", NOW + timedelta(seconds=20), NOW + timedelta(seconds=30))
    engagement.record_interval(db, "u", "feed", "c", NOW + timedelta(seconds=20), NOW + timedelta(seconds=30))
    result = engagement.user_rollup(db, "u", now=NOW)
    assert result["effective_days_7"] == result["effective_days_30"] == 1
    assert result["days"][0]["feed_seconds"] == 30
    # 20s on each side of local midnight does not qualify either day.
    engagement.record_interval(db, "other", "feed", "midnight", NOW - timedelta(seconds=20), NOW + timedelta(seconds=20))
    assert engagement.user_rollup(db, "other", now=NOW)["effective_days_7"] == 0


def test_effective_chat_comment_and_call_voice_requirement(db):
    from app.v3 import engagement
    engagement.record_action(db, "u", "chat", "message-1", now=NOW)
    engagement.record_action(db, "u", "chat", "message-1", now=NOW)
    engagement.record_action(db, "u", "comment", "comment-1", now=NOW)
    assert engagement.user_rollup(db, "u", now=NOW)["effective_days_7"] == 1
    engagement.record_interval(db, "silent", "call", "c", NOW, NOW + timedelta(seconds=40), voice=False)
    assert engagement.user_rollup(db, "silent", now=NOW)["effective_days_7"] == 0
    engagement.record_interval(db, "spoken", "call", "c", NOW, NOW + timedelta(seconds=30), voice=True)
    assert engagement.user_rollup(db, "spoken", now=NOW)["effective_days_7"] == 1


def test_telemetry_allowlist_and_deleted_user_fence(db):
    from app.v3 import engagement
    engagement.save_device(db, "u", "installation", platform="android", app_version="4.3.0", notification_permission="denied")
    engagement.save_device(db, "u", "installation", platform="android", app_version="4.3.1", notification_permission="granted")
    devices = engagement.user_rollup(db, "u", now=NOW)["devices"]
    assert len(devices) == 1 and devices[0]["app_version"] == "4.3.1"
    assert "installation" not in str(devices)
    with pytest.raises(ValueError):
        engagement.save_device(db, "u", "x", notification_permission="secret-token")
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES('gone','receipt',0)")
    assert engagement.record_action(db, "gone", "comment", "late", now=NOW) is False


def test_feed_clock_requires_visible_heartbeats_and_never_credits_long_background_gap(db):
    from app.v3 import engagement
    engagement.feed_tick(db, "u", "session", active=True, now=NOW)
    engagement.feed_tick(db, "u", "session", active=True, now=NOW + timedelta(seconds=10))
    engagement.feed_tick(db, "u", "session", active=False, now=NOW + timedelta(seconds=12))
    engagement.feed_tick(db, "u", "session", active=True, now=NOW + timedelta(hours=1))
    engagement.feed_tick(db, "u", "session", active=True, now=NOW + timedelta(hours=1, seconds=10))
    assert engagement.user_rollup(db, "u", now=NOW)["days"][0]["feed_seconds"] == 22
    engagement.feed_tick(db, "u", "session", active=True, now=NOW + timedelta(hours=3))
    assert engagement.user_rollup(db, "u", now=NOW)["effective_days_7"] == 0


def test_feed_intervals_coalesce_and_keep_actual_time_after_qualification(db):
    from app.v3 import engagement
    for seconds in range(0, 100, 10):
        result = engagement.feed_tick(db, "u", "session", active=True, now=NOW + timedelta(seconds=seconds))
    assert result == {"qualified": True, "day": "2026-11-16"}
    assert db.conn.execute("SELECT COUNT(*) FROM engagement_intervals WHERE user_id='u'").fetchone()[0] == 1
    assert engagement.user_rollup(db,"u",now=NOW)["days"][0]["feed_seconds"] == 90


def test_short_visible_visits_accumulate_before_first_periodic_heartbeat(db):
    from app.v3 import engagement
    for index in range(6):
        started=NOW+timedelta(seconds=index*10)
        engagement.feed_tick(db,"u",f"visit-{index}",active=True,now=started)
        engagement.feed_tick(db,"u",f"visit-{index}",active=False,now=started+timedelta(seconds=6))
    assert engagement.user_rollup(db,"u",now=NOW)["days"][0]["feed_seconds"] == 36
    assert engagement.user_rollup(db,"u",now=NOW)["effective_days_7"] == 1


def test_spoken_languages_are_explicit_and_distinct_from_learning_targets(db):
    from app.v3.service import V3Service
    from types import SimpleNamespace
    service=V3Service(db,SimpleNamespace(llm=None))
    service.update_profile_fields(user_id="u",targets=["ja"],native_language="zh",spoken_languages=["en","fr","en"])
    profile=db.get_profile(user_id="u")
    assert profile["target_languages"] == ["ja"]
    assert profile["fact_sheet"]["profile"]["spoken_languages"] == ["en","fr"]
    from app.admin.api.users import _safe_profile
    assert _safe_profile(profile,db,"u")["spoken_languages"] == ["en","fr"]
