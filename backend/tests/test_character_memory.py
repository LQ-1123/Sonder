"""Spoken ordinary details are shared; biography and private relationships are not."""

from __future__ import annotations

import importlib
import importlib.util
import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.v2.db import DB
from app.v3.schema import ensure_schema


NOW = datetime(2026, 11, 14, 8, tzinfo=timezone.utc)
PERSONA = {"id": "p_test", "nickname": "Mara", "occupation": "Designer", "city": "London"}


@pytest.fixture()
def db(tmp_path):
    database = DB(str(tmp_path / "character-memory.db"))
    database.init()
    ensure_schema(database, seed=False)
    database.conn.execute("INSERT INTO personas(id,nickname) VALUES ('p_test','Mara')")
    database.conn.commit()
    yield database
    database.close()


def memory():
    assert importlib.util.find_spec("app.v3.character_memory") is not None, "character memory API is missing"
    return importlib.import_module("app.v3.character_memory")


def detail(value="I made cinnamon tea", **changes):
    fact = {"key": "today_drink", "value": value, "kind": "detail", "scope": "character"}
    fact.update(changes)
    return fact


def commit(db, fact=None, **changes):
    fact = fact or detail()
    kwargs = {"source_ref": "chat:reply-1", "source_text": fact["value"], "now": NOW}
    kwargs.update(changes)
    return memory().commit_details(db, PERSONA, [fact], **kwargs)


def test_schema_installs_memory_tables_idempotently(db):
    tables = {row[0] for row in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"character_facts", "character_life_threads"} <= tables
    memory().ensure_tables(db)


def test_chinese_query_keeps_complete_english_event_candidates_and_filters_visibility(db):
    from app.v3.life_events import add_event

    for number, visibility in enumerate(("public", "private")):
        add_event(db, {"persona_id": "p_test", "event_type": "entertainment", "title": "Fixing a shelf",
            "description": "Still looking for one screw." if visibility == "public" else "Private family discussion.",
            "start_time": "2026-11-13T09:00:00Z", "end_time": "2026-11-13T10:00:00Z", "day": "2026-11-13",
            "event_status": "completed", "visibility": visibility, "dedupe_key": f"context-event-{number}"})
    context = memory().context_for(db, "p_test", query="书架后来怎么样了", now=NOW)
    assert len(context["events"]) == 2
    assert any(e["description"] == "Still looking for one screw." for e in context["events"])
    public = memory().context_for(db, "p_test", query="书架", now=NOW, public=True)
    assert len(public["events"]) == 1
    assert "Private family" not in json.dumps(public)
    memory().ensure_tables(db)


def test_validation_is_read_only_and_ordinary_details_are_not_facts_until_spoken(db):
    api = memory()
    before = db.conn.total_changes
    assert api.validate_details(db, PERSONA, [detail()], now=NOW)
    assert db.conn.total_changes == before
    assert api.context_for(db, "p_test", now=NOW)["facts"] == []
    assert commit(db)
    fact = api.context_for(db, "p_test", now=NOW)["facts"][0]
    assert fact["value"] == "I made cinnamon tea"
    assert fact["source_ref"] == "chat:reply-1"


def test_source_must_actually_support_each_committed_detail(db):
    assert commit(db, source_text="How was your day?") == []
    assert commit(db, source_text="I did not make cinnamon tea.") == []
    assert commit(db, source_ref="") == []
    assert commit(db, source_text="I made cinnamon tea. It smells lovely.")


@pytest.mark.parametrize("source,value", [
    ("I made cinnamon tea?", "I made cinnamon tea"),
    ("Did I make cinnamon tea?", "cinnamon tea"),
    ("我泡了肉桂茶？", "我泡了肉桂茶"),
    ('For example: "I made cinnamon tea".', "I made cinnamon tea"),
    ("For example: 'I made cinnamon tea'.", "I made cinnamon tea"),
    ("An example is ‘I'm drinking tea’.", "I'm drinking tea"),
    ("举例说：“我泡了肉桂茶”。", "我泡了肉桂茶"),
])
def test_questions_and_quoted_examples_are_not_established_self_details(db, source, value):
    assert commit(db, detail(value), source_text=source) == []


def test_output_validation_checks_actual_text_without_writing(db):
    api = memory()
    before = db.conn.total_changes
    assert api.validate_output_details(db, PERSONA, [detail()],
                                      source_text="I made coffee.", now=NOW) == []
    assert api.validate_output_details(db, PERSONA, [detail()],
                                      source_text="I made cinnamon tea?", now=NOW) == []
    allowed = api.validate_output_details(db, PERSONA, [detail()],
        source_text='I made cinnamon tea. "Nice mug," indeed. What are you drinking?', now=NOW)
    assert allowed and allowed[0]["value"] == "I made cinnamon tea"
    assert db.conn.total_changes == before
    assert api.context_for(db, "p_test", now=NOW)["facts"] == []


def test_output_validation_does_not_install_missing_tables():
    conn = sqlite3.connect(":memory:")
    database = SimpleNamespace(conn=conn, _lock=threading.RLock())
    try:
        allowed = memory().validate_output_details(database, PERSONA, [detail()],
                                                   source_text="I made cinnamon tea.", now=NOW)
        assert allowed and allowed[0]["value"] == "I made cinnamon tea"
        assert conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall() == []
        assert conn.total_changes == 0
    finally:
        conn.close()


@pytest.mark.parametrize("source", ["You made cinnamon tea", "你泡了肉桂茶", "I don't like cinnamon tea"])
def test_short_value_does_not_lose_user_ownership_or_negation_in_source(db, source):
    value = "肉桂茶" if "肉桂" in source else "cinnamon tea"
    assert commit(db, detail(value), source_text=source) == []


def test_old_state_is_not_retimestamped_as_current(db):
    fact = detail("tired", kind="state", key="energy")
    assert commit(db, fact, source_text="Yesterday I was tired") == []


def test_low_risk_details_work_in_the_personas_language(db):
    fact = detail("我泡了一杯肉桂茶", key="今日饮品")
    assert commit(db, fact)


def test_beverage_key_is_not_mistaken_for_the_stable_age_field(db):
    assert commit(db, detail("I made cinnamon tea", key="beverage"))


def test_source_replay_returns_original_id_even_after_another_live_value_replaced_it(db):
    first = commit(db)
    assert commit(db, detail("I made mint tea"), source_ref="chat:next-day", now=NOW + timedelta(days=2))
    assert commit(db, now=NOW + timedelta(days=2)) == first
    values = [item["value"] for item in memory().context_for(db, "p_test", now=NOW + timedelta(days=2))["facts"]]
    assert values == ["I made mint tea"]


def test_word_fragment_is_not_source_evidence(db):
    assert commit(db, detail("tea"), source_text="I like the steam train sketch") == []


@pytest.mark.parametrize("fact", [
    detail("I spent $1000000 on coffee", key="today_coffee"),
    detail("I walked 999999 kilometres", key="today_walk"),
    detail("我散步走了999999公里", key="today_walk"),
])
def test_extreme_numeric_details_are_not_low_risk(db, fact):
    assert commit(db, fact) == []


@pytest.mark.parametrize("fact", [
    detail("I am a doctor", key="occupation"),
    detail("I moved to Berlin", key="today_detail"),
    detail("I flew to Japan", key="today_detail"),
    detail("我确诊了糖尿病", key="today_detail"),
    detail("我买了一套房", key="today_detail"),
    detail("我和男朋友分手了", key="today_detail"),
    detail("Je suis médecin", key="today_detail"),
    detail("He made cinnamon tea", key="today_drink"),
    detail("她帮我泡好了茶", key="today_drink"),
    detail("The user is worried about their exam", key="today_detail"),
    detail("你在准备考试", key="today_detail"),
])
def test_identity_major_history_and_other_peoples_actions_cannot_be_invented(db, fact):
    assert memory().validate_details(db, PERSONA, [fact], now=NOW) == []
    assert commit(db, fact) == []


@pytest.mark.parametrize("source", [
    "Tomorrow I will make cinnamon tea", "I might make cinnamon tea", "明天我要泡肉桂茶",
])
def test_future_or_uncertain_source_cannot_be_committed_as_done(db, source):
    fact = detail("cinnamon tea" if "tea" in source else "肉桂茶")
    assert commit(db, fact, source_text=source) == []


def test_proposal_timing_cannot_promote_future_or_expired_fact(db):
    assert commit(db, detail(valid_from=(NOW + timedelta(hours=1)).isoformat())) == []
    assert commit(db, detail(expires_at=(NOW - timedelta(seconds=1)).isoformat())) == []


@pytest.mark.parametrize("kind,hours", [("state", 2), ("detail", 24), ("preference", 720)])
def test_default_ttl_filters_stale_facts(db, kind, hours):
    fact = detail(kind=kind)
    assert commit(db, fact)
    api = memory()
    assert api.context_for(db, "p_test", now=NOW + timedelta(hours=hours - .1))["facts"]
    assert not api.context_for(db, "p_test", now=NOW + timedelta(hours=hours))["facts"]


def test_ttl_is_bounded_and_bad_numbers_do_not_extend_memory(db):
    api = memory()
    assert api.validate_details(db, PERSONA, [detail(ttl_hours=float("nan"))], now=NOW) == []
    assert api.validate_details(db, PERSONA, [detail(ttl_hours=-1)], now=NOW) == []
    facts = api.validate_details(db, PERSONA, [detail(ttl_hours=999999)], now=NOW)
    assert facts and facts[0]["ttl_hours"] <= 24


def test_idempotence_does_not_refresh_old_source_or_overwrite_live_conflict(db):
    ids = commit(db)
    assert commit(db) == ids
    assert commit(db, detail("I made mint tea"), source_ref="chat:reply-2") == []
    assert commit(db, now=NOW + timedelta(days=2)) == ids
    assert memory().context_for(db, "p_test", now=NOW + timedelta(days=2))["facts"] == []


def test_detail_commit_can_share_the_callers_delivery_transaction(db):
    db.conn.execute("BEGIN")
    assert commit(db, commit=False)
    assert db.conn.in_transaction
    db.conn.rollback()
    assert memory().context_for(db, "p_test", now=NOW)["facts"] == []


def test_shared_and_relationship_memory_have_distinct_owners(db):
    assert commit(db)
    private = detail("I call you tea buddy", key="nickname_for_user", scope="relationship")
    assert commit(db, private, source_ref="chat:user-a", user_id="user-a")
    api = memory()
    assert len(api.context_for(db, "p_test", user_id="user-a", now=NOW)["facts"]) == 2
    assert len(api.context_for(db, "p_test", user_id="user-b", now=NOW)["facts"]) == 1
    assert len(api.context_for(db, "p_test", user_id="user-a", public=True, now=NOW)["facts"]) == 1
    assert api.context_for(db, "p_other", user_id="user-a", now=NOW)["facts"] == []
    assert commit(db, private, source_ref="chat:anonymous") == []


def reserve(db, fact=None, *, reservation_id="pending-a", user_id="", expires_at=None):
    fact = fact or detail()
    db.conn.execute("CREATE TABLE IF NOT EXISTS character_detail_reservations ("
                    "reservation_id TEXT,persona_id TEXT,user_id TEXT DEFAULT '',key TEXT,value TEXT,"
                    "scope TEXT,expires_at TEXT,PRIMARY KEY(reservation_id,key,scope))")
    db.conn.execute("INSERT INTO character_detail_reservations VALUES (?,?,?,?,?,?,?)",
                    (reservation_id, "p_test", user_id, fact["key"], fact["value"], fact["scope"],
                     expires_at or (NOW + timedelta(minutes=5)).isoformat(timespec="seconds")))
    db.conn.commit()


def test_live_reservations_prevent_another_reply_publishing_a_conflicting_character_detail(db):
    api = memory()
    reserve(db)
    conflicting = detail("I made mint tea")
    before = db.conn.total_changes
    assert api.validate_details(db, PERSONA, [conflicting], user_id="user-b", now=NOW) == []
    assert api.validate_output_details(db, PERSONA, [conflicting],
        source_text="I made mint tea.", user_id="user-b", now=NOW) == []
    assert db.conn.total_changes == before
    assert api.context_for(db, "p_test", user_id="user-b", now=NOW)["facts"] == []
    assert api.validate_details(db, PERSONA, [detail()], user_id="user-b", now=NOW)


def test_a_reply_ignores_its_own_reservation_through_output_validation_and_commit(db):
    api = memory()
    reserve(db)
    conflicting = detail("I made mint tea")
    assert api.validate_output_details(db, PERSONA, [conflicting], source_text="I made mint tea.",
        reservation_id="pending-a", now=NOW)
    assert commit(db, conflicting, reservation_id="pending-a")


def test_commit_cannot_bypass_another_pending_replys_reservation(db):
    reserve(db)
    assert commit(db, detail("I made mint tea"), user_id="user-b") == []
    assert memory().context_for(db, "p_test", user_id="user-b", now=NOW)["facts"] == []


def test_expired_and_other_relationship_reservations_do_not_block_a_reply(db):
    api = memory()
    reserve(db, expires_at=NOW.isoformat(timespec="seconds"))
    assert api.validate_details(db, PERSONA, [detail("I made mint tea")], now=NOW)
    private = detail("I call you tea buddy", key="nickname_for_user", scope="relationship")
    reserve(db, private, reservation_id="private-a", user_id="user-a")
    alternative = detail("I call you coffee buddy", key="nickname_for_user", scope="relationship")
    assert api.validate_details(db, PERSONA, [alternative], user_id="user-a", now=NOW) == []
    assert api.validate_details(db, PERSONA, [alternative], user_id="user-b", now=NOW)


def test_only_configured_life_concerns_and_public_boundaries_are_used(db):
    config = {"character_life": {
        "concerns": [{"key": "shelf", "text": "Fix my shelf", "visibility": "public"},
                     {"key": "quiet", "text": "Need a quiet evening", "visibility": "private"}],
        "small_goals": ["Read a few pages"],
        "public_boundaries": ["No money talk"],
    }}
    db.conn.execute("UPDATE personas SET ai_config=? WHERE id='p_test'", (json.dumps(config),))
    db.conn.commit()
    public = memory().context_for(db, "p_test", public=True, now=NOW)
    assert any("Fix my shelf" in str(item) for item in public["concerns"])
    assert all("Need a quiet evening" not in str(item) for item in public["concerns"])
    assert memory().life_config({"ai_config": json.dumps(config)})["public_boundaries"] == ["No money talk"]
    assert memory().life_config({}) == {}


@pytest.mark.parametrize("category", ["concerns", "small_goals", "public_boundaries"])
def test_life_config_filters_every_structured_item_by_owner_time_and_public_range(db, category):
    items = [
        "admin global string",
        {"text": "global public", "scope": "character", "visibility": "public"},
        {"text": "global private", "scope": "character", "visibility": "private"},
        {"text": "only user a", "scope": "relationship", "user_id": "user-a"},
        {"text": "only user b", "scope": "relationship", "user_id": "user-b"},
        {"text": "owner without scope", "user_id": "user-a"},
        {"text": "future item", "valid_from": (NOW + timedelta(hours=1)).isoformat()},
        {"text": "expired item", "expires_at": NOW.isoformat()},
        {"text": "invalid time", "expires_at": "invalid"},
    ]
    persona = {"ai_config": {"character_life": {category: items}}}
    api = memory()
    global_config = api.life_config(persona, now=NOW)[category]
    assert global_config == items[:3]
    own_config = api.life_config(persona, user_id="user-a", now=NOW)[category]
    assert own_config == items[:4]
    assert api.life_config(persona, user_id="user-a", public=True, now=NOW)[category] == items[:2]


def test_context_preserves_own_relationship_concern_after_life_config_filtering(db):
    config = {"character_life": {"concerns": [
        {"text": "our tea nickname", "scope": "relationship", "user_id": "user-a"},
    ]}}
    db.conn.execute("UPDATE personas SET ai_config=? WHERE id='p_test'", (json.dumps(config),))
    db.conn.commit()
    assert "our tea nickname" in str(memory().context_for(db, "p_test", user_id="user-a", now=NOW)["concerns"])
    assert memory().context_for(db, "p_test", user_id="user-b", now=NOW)["concerns"] == []


def test_nested_config_dict_cannot_bypass_relationship_filters(db):
    config = {"ai_config": {"character_life": {"public_boundaries": {
        "general": "No finance details",
        "private": {"text": "user a private boundary", "scope": "relationship", "user_id": "user-a"},
    }}}}
    assert memory().life_config(config)["public_boundaries"] == {"general": "No finance details"}
