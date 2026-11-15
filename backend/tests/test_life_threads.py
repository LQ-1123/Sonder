"""Life threads continue across days and change only with stored events."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

import pytest

from app.v2.db import DB
from app.v3 import life_events as life
from app.v3.schema import ensure_schema


NOW = datetime(2026, 11, 14, 8, tzinfo=timezone.utc)
DAY = "2026-11-14"


@pytest.fixture()
def db(tmp_path):
    database = DB(str(tmp_path / "threads.db"))
    database.init()
    ensure_schema(database, seed=False)
    database.conn.executemany("INSERT INTO personas(id,nickname) VALUES (?,?)", [("p_test", "Mara"), ("p_other", "Other")])
    database.conn.commit()
    yield database
    database.close()


def event(**changes):
    item = {
        "persona_id": "p_test", "event_type": "entertainment", "title": "Testing a shelf bracket",
        "description": "The bracket is steadier, but I still need one screw.",
        "start_time": f"{DAY}T09:00:00+00:00", "end_time": f"{DAY}T10:00:00+00:00",
        "event_status": "planned", "source_type": "llm", "dedupe_key": "shelf-day-one", "day": DAY,
        "metadata": {"thread_id": "shelf", "continuation": "open", "thread_title": "Fixing my shelf"},
    }
    item.update(changes)
    return item


def threads(db):
    tables = {row[0] for row in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "character_life_threads" in tables, "life thread storage is missing"
    return [dict(row) for row in db.conn.execute("SELECT * FROM character_life_threads ORDER BY updated_at DESC")]


def test_thread_is_created_only_after_event_storage_and_completion_advances_it(db):
    item = event()
    assert threads(db) == []
    first_id, created = life.add_event(db, item)
    assert created
    assert threads(db)[0]["status"] == "open"
    assert threads(db)[0]["source_event_id"] == first_id
    next_item = event(dedupe_key="shelf-day-two", metadata={"thread_id": "shelf", "continuation": "progressed"})
    life.add_event(db, next_item)
    assert threads(db)[0]["status"] == "open", "a plan cannot become accomplished progress"
    life.refresh_statuses(db, now=datetime(2026, 11, 14, 11, tzinfo=timezone.utc))
    assert threads(db)[0]["status"] == "progressed"


def test_resolved_thread_cannot_reopen_and_duplicate_event_is_idempotent(db):
    first = event(event_status="completed", metadata={"thread_id": "shelf", "continuation": "open"})
    life.add_event(db, first)
    resolved = event(event_status="completed", dedupe_key="shelf-done", metadata={"thread_id": "shelf", "continuation": "resolved"})
    event_id, created = life.add_event(db, resolved)
    assert created
    assert threads(db)[0]["status"] == "resolved"
    assert life.add_event(db, resolved) == (event_id, False)
    life.add_event(db, event(dedupe_key="shelf-reopen"))
    assert threads(db)[0]["status"] == "resolved"


def test_foreign_thread_reference_is_rejected_without_advancing_its_owner(db):
    life.add_event(db, event())
    foreign = event(persona_id="p_other", dedupe_key="other-steals-shelf", event_status="completed",
                    metadata={"thread_id": "shelf", "continuation": "resolved"})
    assert life.add_event(db, foreign) == ("", False)
    assert threads(db)[0]["persona_id"] == "p_test"
    assert threads(db)[0]["status"] == "open"


def test_abandoned_thread_stays_closed_and_completed_event_applies_only_once(db):
    life.add_event(db, event())
    abandoned = event(event_status="completed", dedupe_key="shelf-abandoned",
                      metadata={"thread_id": "shelf", "continuation": "abandoned"})
    first = life.add_event(db, abandoned)
    assert threads(db)[0]["status"] == "abandoned"
    assert life.add_event(db, abandoned) == (first[0], False)
    assert life.add_event(db, event(dedupe_key="try-again")) == ("", False)


def test_public_thread_context_never_exposes_a_private_thread_or_other_persona(db, monkeypatch):
    from app.v3.character_memory import context_for
    monkeypatch.setattr(life, "_now_utc", lambda: NOW)
    life.add_event(db, event())
    life.add_event(db, event(dedupe_key="public-book", visibility="public",
        metadata={"thread_id": "book", "thread_title": "Reading one chapter", "continuation": "open"}))
    assert [item["id"] for item in context_for(db, "p_test", now=NOW, public=True)["threads"]] == ["book"]
    assert context_for(db, "p_other", now=NOW)["threads"] == []


def test_future_completed_event_does_not_advance_thread_early(db, monkeypatch):
    monkeypatch.setattr(life, "_now_utc", lambda: NOW)
    life.add_event(db, event())
    life.add_event(db, event(event_status="completed", dedupe_key="shelf-future-resolution",
        start_time="2026-11-15T09:00:00+00:00", end_time="2026-11-15T10:00:00+00:00",
        metadata={"thread_id": "shelf", "continuation": "resolved"}))
    assert threads(db)[0]["status"] == "open"


@pytest.mark.parametrize("visibility", ["private", "friends"])
def test_private_continuation_removes_updated_thread_from_public_context(db, monkeypatch, visibility):
    from app.v3.character_memory import context_for
    moment = NOW.replace(hour=12)
    monkeypatch.setattr(life, "_now_utc", lambda: moment)
    life.add_event(db, event(visibility="public"))
    assert context_for(db, "p_test", now=moment, public=True)["threads"]
    life.add_event(db, event(dedupe_key="private-progress", event_status="completed", visibility=visibility,
        description="PRIVATE_PROGRESS_DETAIL", metadata={"thread_id": "shelf", "continuation": "progressed"}))
    assert threads(db)[0]["visibility"] != "public"
    assert "PRIVATE_PROGRESS_DETAIL" in threads(db)[0]["summary"]
    assert context_for(db, "p_test", now=moment, public=True)["threads"] == []
    life.add_event(db, event(dedupe_key="later-public-progress", event_status="completed", visibility="public",
        metadata={"thread_id": "shelf", "continuation": "progressed"}))
    assert context_for(db, "p_test", now=moment, public=True)["threads"] == []


class CapturingLLM:
    uses_mock = False

    def __init__(self, output):
        self.output = output
        self.prompt = ""

    async def complete_json(self, messages, **kwargs):
        self.prompt = "\n".join(item.get("content", "") for item in messages)
        return json.dumps(self.output)


def test_generation_reads_shared_facts_goals_and_unresolved_thread_without_writing(db, monkeypatch):
    from app.v3.character_memory import commit_details
    monkeypatch.setattr(life, "_now_utc", lambda: NOW)
    persona = {"id": "p_test", "nickname": "Mara", "timezone": "UTC", "ai_config": {"character_life": {
        "small_goals": ["Read a few pages"], "public_boundaries": ["Keep family details private"],
    }}}
    db.conn.execute("UPDATE personas SET ai_config=? WHERE id='p_test'", (json.dumps(persona["ai_config"]),))
    db.conn.commit()
    commit_details(db, persona, [{"key": "today_drink", "value": "cinnamon tea"}], source_ref="reply:tea", source_text="I made cinnamon tea.", now=NOW)
    life.add_event(db, event())
    llm = CapturingLLM({"events": [{"event_type": "entertainment", "title": "Tightening one screw",
        "description": "The shelf is a little steadier.", "start_time": "21:00", "end_time": "21:20",
        "thread_id": "shelf", "continuation": "progressed"}]})
    before = db.conn.total_changes
    generated = asyncio.run(life.generate_narrative_events(db, llm, persona, DAY))
    assert "cinnamon tea" in llm.prompt
    assert "Read a few pages" in llm.prompt
    assert "Keep family details private" in llm.prompt
    assert "shelf" in llm.prompt
    assert generated[0]["metadata"]["thread_id"] == "shelf"
    assert generated[0]["metadata"]["continuation"] == "progressed"
    assert db.conn.total_changes == before


def test_generation_drops_foreign_or_closed_thread_continuation(db):
    life.add_event(db, event(persona_id="p_other"))
    llm = CapturingLLM({"events": [{"event_type": "entertainment", "title": "Tightening one screw",
        "start_time": "21:00", "end_time": "21:20", "thread_id": "shelf", "continuation": "progressed"}]})
    result = asyncio.run(life.generate_narrative_events(db, llm, {"id": "p_test", "nickname": "Mara", "timezone": "UTC"}, DAY))
    assert result == []


def test_world_narrative_omits_user_relationship_config_in_every_category(db):
    persona = {"id": "p_test", "nickname": "Mara", "timezone": "UTC", "ai_config": {"character_life": {
        category: [{"text": f"PRIVATE_USER_{category}", "scope": "relationship", "user_id": "user-a"}]
        for category in ("concerns", "small_goals", "public_boundaries")
    }}}
    llm = CapturingLLM({"events": []})
    asyncio.run(life.generate_narrative_events(db, llm, persona, DAY))
    assert "PRIVATE_USER_" not in llm.prompt


def test_new_llm_threads_with_same_label_have_distinct_owned_server_ids(db):
    payload = {"events": [{"event_type": "entertainment", "title": "Trying a shelf bracket",
        "start_time": "21:00", "end_time": "21:20", "thread_id": "shelf", "continuation": "open"}]}
    generated = []
    for pid in ("p_test", "p_other"):
        items = asyncio.run(life.generate_narrative_events(db, CapturingLLM(payload),
            {"id": pid, "nickname": pid, "timezone": "UTC"}, DAY))
        assert len(items) == 1
        generated.append(items[0])
    ids = [item["metadata"]["thread_id"] for item in generated]
    assert ids[0] != ids[1]
    assert "shelf" not in ids
    assert all(life.add_event(db, item)[1] for item in generated)


def test_new_open_cannot_relabel_existing_foreign_thread_as_owned(db):
    life.add_event(db, event(persona_id="p_other"))
    llm = CapturingLLM({"events": [{"event_type": "entertainment", "title": "Trying a shelf bracket",
        "start_time": "21:00", "end_time": "21:20", "thread_id": "shelf", "continuation": "open"}]})
    items = asyncio.run(life.generate_narrative_events(db, llm,
        {"id": "p_test", "nickname": "Mara", "timezone": "UTC"}, DAY))
    assert items == []
