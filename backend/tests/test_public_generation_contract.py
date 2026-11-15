"""Public generation must have a source, a quality decision and a publication boundary."""
import json
from types import SimpleNamespace

import pytest

from app.v2.db import DB
from app.v3 import event_posts as ep, life_posts as lp, social_writing as sw
from app.v3.schema import ensure_schema


@pytest.fixture
def scene(tmp_path):
    db = DB(str(tmp_path / "public.db"))
    db.init()
    ensure_schema(db, seed=False)
    persona = {"id": "p_writer", "nickname": "Lin", "language": "en", "interests": ["ceramics"]}
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,language,interests) VALUES(?,?,?,?)",
                        (persona["id"], "Lin", "en", '["ceramics"]'))
    yield db, persona, tmp_path
    db.close()


def outcome(text="The repaired bowl is finally out of the kiln.", status="accepted"):
    return SimpleNamespace(status=status, text=text, proposed_facts=[], used_fact_ids=["f_bowl"],
                           reason="specific progress", trace={"calls": 2})


def event(db, persona, *, visibility="public", summary=""):
    metadata = {"public_summary": summary} if summary else {}
    row = dict(id="e_bowl", persona_id=persona["id"], event_type="work", title="Bowl out of kiln",
               description="The repaired bowl came out of the kiln.", location="PRIVATE_LOCATION",
               participants=[persona["id"]], event_status="completed", visibility=visibility,
               start_time="2026-11-13T10:00:00+00:00", end_time="2026-11-13T11:00:00+00:00",
               metadata=metadata)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO persona_events(id,persona_id,event_type,title,description,location,"
                        "participants,event_status,visibility,start_time,end_time,metadata,dedupe_key,created_at,updated_at)"
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (row["id"],persona["id"],"work",row["title"],row["description"],row["location"],
                         json.dumps(row["participants"]),"completed",visibility,row["start_time"],row["end_time"],
                         json.dumps(metadata),"test-bowl",row["start_time"],row["start_time"]))
    return row


def test_shared_post_limit_and_insert_preserve_long_text(scene):
    db, persona, _ = scene
    text = "A detailed account of the repaired bowl. " * 18
    assert sw.post_text(text) == text.strip()
    lp._insert_post(db, persona_id=persona["id"], content=text, language="en", expires_at="")
    assert db.conn.execute("SELECT content FROM persona_posts").fetchone()[0] == text
    assert sw.post_text("x" * 2001) == ""


def test_private_visibility_is_not_a_probability(scene):
    _, persona, _ = scene
    assert ep.share_probability(persona, {"disclosure": 1}, {"visibility": "private", "event_type": "achievement"}) == 0
    assert ep.share_probability(persona, {"disclosure": 1}, {"visibility": "friends", "event_type": "achievement"}) == 0


async def test_life_text_without_current_trigger_never_calls_model(scene, monkeypatch):
    db, persona, tmp_path = scene
    monkeypatch.setenv("SE_MEDIA_ENABLED", "1")
    calls = []
    async def no_image(*args): return None
    async def old_call(*args, **kwargs):
        calls.append("untriggered")
        return {}
    monkeypatch.setattr(lp, "_pick_image", no_image)
    monkeypatch.setattr(sw, "generate_public", old_call)
    await lp.generate_life_posts(db, SimpleNamespace(), [persona], media_dir=str(tmp_path), expires_at="")
    assert calls == []


async def test_disabling_images_keeps_event_text_and_quality_metadata(scene, monkeypatch):
    db, persona, tmp_path = scene
    event(db, persona)
    monkeypatch.setenv("SE_MEDIA_ENABLED", "0")
    calls = []
    async def quality(db, llm, persona, *, trigger, **kwargs):
        calls.append(trigger)
        return outcome()
    monkeypatch.setattr(sw, "generate_public", quality, raising=False)
    stats = await lp.generate_life_posts(db, SimpleNamespace(), [persona], media_dir=str(tmp_path), expires_at="")
    assert stats["text_posts"] == 1
    assert calls and calls[0]["id"] == "e_bowl"
    row = db.conn.execute("SELECT metadata FROM persona_posts").fetchone()
    assert json.loads(row[0])["generation"]["used_fact_ids"] == ["f_bowl"]


async def test_event_private_summary_only_and_decline_is_terminal(scene, monkeypatch):
    db, persona, _ = scene
    source = event(db, persona, visibility="private", summary="The repaired bowl is finished.")
    calls = []
    async def quality(db, llm, persona, *, trigger, **kwargs):
        calls.append(trigger)
        return outcome("", status="declined")
    monkeypatch.setattr(sw, "generate_public", quality, raising=False)
    await ep.generate_post_for_participant(db, SimpleNamespace(), source, persona)
    await ep.generate_post_for_participant(db, SimpleNamespace(), source, persona)
    assert len(calls) == 1
    assert "PRIVATE_LOCATION" not in json.dumps(calls)
    assert source["description"] not in json.dumps(calls)
    assert db.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0


def test_near_duplicate_paraphrase_but_new_progress_allowed():
    previous = ["Still waiting for the repaired bowl to come out of the kiln."]
    assert sw.duplicate_post("Still waiting for my repaired bowl to come out of the kiln!", previous)
    assert not sw.duplicate_post("The repaired bowl finally came out of the kiln. The crack is sealed.", previous)


async def test_daily_initial_draft_cannot_establish_its_own_facts(scene):
    from app.v3 import daily_world
    db, _, _ = scene
    _, count = await daily_world._insert_persona(db, {"nickname": "New", "language": "en",
        "posts": [{"content": "I won a major award yesterday."}]}, day="2026-11-14", expires_at="", index=0)
    assert count == 0
    assert db.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0


async def test_daily_initial_story_is_established_before_publication(scene):
    from app.v3 import daily_world
    db, _, _ = scene
    pid, count = await daily_world._insert_persona(db, {"nickname": "New", "language": "en",
        "initial_events": [{"title": "Finished glazing a bowl", "description": "The rim is glazed."}]},
        day="2026-11-14", expires_at="", index=0)
    assert count == 0
    row = db.conn.execute("SELECT * FROM persona_events WHERE persona_id=?", (pid,)).fetchone()
    assert row is not None and row["event_status"] == "completed"


async def test_v2_no_trigger_never_calls_quality_or_legacy_writer(scene):
    from app.v2.moments import generate_daily
    db, _, _ = scene
    friend = db.create_friend({"name": "Lin", "native_lang": "en", "status": "active"})
    class Model:
        uses_mock = False
        async def complete_json(self, *args, **kwargs):
            raise AssertionError("no current trigger")
    assert await generate_daily(db, Model(), [friend], feed_date="2026-11-14") == []


async def test_public_comment_uses_quality_result_without_private_episodes(scene, monkeypatch):
    from app.v2 import user_moments
    db, _, _ = scene
    friend = db.create_friend({"name": "Lin", "reply_language": "en", "status": "active",
                               "shared_episodes": ["PRIVATE_SECRET"]})
    moment = db.add_user_moment("The repaired bowl came out of the kiln.")
    calls = []
    async def quality(db, llm, persona, *, trigger, **kwargs):
        calls.append((trigger, kwargs))
        return outcome("That rim survived, then.")
    monkeypatch.setattr(sw, "generate_public", quality)
    rows = await user_moments.generate_comments(db, SimpleNamespace(), moment, [friend])
    assert len(rows) == 1
    assert calls[0][1]["channel"] == "comment"
    assert "PRIVATE_SECRET" not in json.dumps(calls)


async def test_service_comment_uses_shared_quality(scene, monkeypatch):
    from app.v3.service import V3Service
    db, persona, tmp_path = scene
    calls = []
    async def quality(db, llm, persona, *, trigger, **kwargs):
        calls.append((trigger, kwargs))
        return outcome("That rim survived, then.")
    monkeypatch.setattr(sw, "generate_public", quality)
    service = V3Service(db, SimpleNamespace(llm=SimpleNamespace()), str(tmp_path))
    assert await service._llm_comment(persona, "The repaired bowl came out of the kiln.") == "That rim survived, then."
    assert calls[0][1]["channel"] == "comment"


async def test_initial_persona_keeps_own_concerns_and_public_boundaries(scene):
    from app.v3 import daily_world
    db, _, _ = scene
    life = {"concerns": [{"text": "Keeping the studio rent manageable", "visibility": "private"}],
            "small_goals": [{"text": "Finish glazing the bowl", "visibility": "public"}],
            "public_boundaries": ["Keep money worries private"]}
    pid, _ = await daily_world._insert_persona(db, {"nickname": "New", "language": "en", "character_life": life},
        day="2026-11-14", expires_at="", index=0)
    row = dict(db.conn.execute("SELECT * FROM personas WHERE id=?", (pid,)).fetchone())
    assert json.loads(row["ai_config"])["character_life"] == life
    profile = json.loads(sw.persona_profile(row))
    assert profile["character_life"]["small_goals"] == life["small_goals"]
    assert "studio rent" not in json.dumps(profile)


class ScriptedQuality:
    uses_mock = False

    def __init__(self, *responses):
        self.responses = iter(responses)
        self.calls = []

    async def complete_json(self, messages, **kwargs):
        self.calls.append(messages)
        return json.dumps(next(self.responses))


def candidate(text, facts=None):
    return {"decision": "publish", "intent": "share progress", "candidates": [
        {"content": text, "proposed_facts": facts or [], "used_fact_ids": []},
        {"content": text + " ", "proposed_facts": facts or [], "used_fact_ids": []}]}


async def test_real_quality_commits_only_selected_public_fact_after_post_exists(scene):
    db, persona, _ = scene
    source = event(db, persona)
    llm = ScriptedQuality(candidate("The bowl is out. I'm having tea.", [{"key": "drink", "value": "tea", "kind": "state"}]),
                          {"decision": "accept", "candidate_index": 0})
    post = await ep.generate_post_for_participant(db, llm, source, persona)
    assert post and len(llm.calls) == 2
    row = db.conn.execute("SELECT source_ref,user_id,scope,value FROM character_facts").fetchone()
    assert dict(row) == {"source_ref": post["id"], "user_id": "", "scope": "character", "value": "tea"}


async def test_invalid_public_fact_prevents_post_even_if_reviewer_accepts(scene):
    db, persona, _ = scene
    source = event(db, persona)
    llm = ScriptedQuality(candidate("I became a surgeon.", [{"key": "new_job", "value": "surgeon", "kind": "detail"}]),
                          {"decision": "accept", "candidate_index": 0})
    assert await ep.generate_post_for_participant(db, llm, source, persona) is None
    assert db.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0
    assert db.conn.execute("SELECT count(*) FROM character_facts").fetchone()[0] == 0


async def test_declined_public_comment_is_terminal_across_repeated_calls(scene):
    db, persona, _ = scene
    llm = ScriptedQuality({"decision": "skip", "reason": "nothing appropriate", "candidates": []})
    trigger = {"kind": "public_user_post", "post_id": "user-post", "content": "Bowl update"}
    first = await sw.generate_public(db, llm, persona, trigger=trigger, channel="comment")
    again = await sw.generate_public(db, llm, persona, trigger=trigger, channel="comment")
    assert first.status == again.status == "declined"
    assert len(llm.calls) == 1


def test_small_new_progress_is_not_suppressed_by_high_similarity():
    old = "The repaired bowl is still in the kiln. " + "I have the old glaze notes here. " * 12
    assert not sw.duplicate_post(old + "The crack is now sealed.", [old])


async def test_event_retry_preserves_successful_participant_and_retries_only_unavailable(scene, monkeypatch):
    db, persona, _ = scene
    source = event(db, persona)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,language) VALUES('p_other','Other','en')")
        db.conn.execute("UPDATE persona_events SET participants=? WHERE id=?",
                        (json.dumps([persona["id"], "p_other"]), source["id"]))
    calls = []
    async def quality(db, llm, person, **kwargs):
        calls.append(person["id"])
        if person["id"] == "p_other" and calls.count("p_other") == 1:
            return outcome("", status="unavailable")
        return outcome("The bowl is out." if person["id"] == persona["id"] else "The repaired rim held.")
    monkeypatch.setattr(sw, "generate_public", quality)
    monkeypatch.setenv("SE_COMMENT_BACKFILL", "0")
    class Always:
        def random(self): return 0
        def shuffle(self, values): pass
    first = await ep.run_posts_cycle(db, SimpleNamespace(), rng=Always(), daily_quota=0)
    assert first["posts"] == 1
    again = await ep.run_posts_cycle(db, SimpleNamespace(), rng=Always(), daily_quota=0)
    assert again["posts"] == 1
    assert calls == [persona["id"], "p_other", "p_other"]
    assert db.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 2
