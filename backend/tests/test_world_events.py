from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import world_events


@pytest.fixture
def db(tmp_path):
    value = DB(str(tmp_path / "world.db"))
    value.init()
    ensure_schema(value, seed=True)
    with value._lock,value.conn:
        value.conn.execute('DELETE FROM persona_posts')
        value.conn.execute("UPDATE personas SET timezone='UTC'")
    yield value
    value.close()


def event():
    return {"title": "英雄联盟总决赛", "description": "BLG vs GenG；比分尚未确认。", "tags": ["英雄联盟", "电竞"],
            "start_at": "2026-11-15T03:00", "end_at": "2026-11-15T08:00", "timezone": "Asia/Shanghai",
            "location": "纽约", "minimum_score": 40}


def test_six_facts_survive_edit_and_fact_changes_retag_without_stale_topic(db):
    saved = world_events.save_event(db, dict(event(), facts={'subjects':['BLG'], 'cause':'qualification', 'process':'final match', 'result':None}))
    assert saved['facts']['cause'] == 'qualification'
    assert saved['facts']['process'] == 'final match'
    edited = world_events.save_event(db, {'title':'科学进展', 'description':'astronomy science discovery', 'facts':{'subjects':['researchers'],'cause':'new observations','process':'telescope analysis','result':'confirmed'}}, event_id=saved['id'])
    assert 'science' in edited['tags']
    assert not set(edited['tags']) & {'英雄联盟','电竞','league_of_legends'}
    assert edited['revision'] == 2


def test_world_event_normalizes_timezone_and_requires_end_time(db):
    saved = world_events.save_event(db, event())
    assert saved["starts_at"] == "2026-11-14T19:00:00+00:00"
    assert saved["ends_at"] == "2026-11-15T00:00:00+00:00"
    assert saved["timezone"] == "Asia/Shanghai"
    with pytest.raises(ValueError): world_events.save_event(db, dict(event(), end_at=""))
    with pytest.raises(ValueError): world_events.save_event(db, dict(event(), end_at="2026-11-15T02:00"))


def test_topic_interest_match_has_threshold_and_does_not_move_everyone_to_venue(db):
    saved = world_events.save_event(db, event())
    gamer = {"id": "gamer", "interests": ["league of legends"], "city": "London", "occupation": "teacher"}
    cook = {"id": "cook", "interests": ["cooking"], "city": "New York", "occupation": "chef"}
    a = world_events.match(saved, gamer)
    b = world_events.match(saved, cook)
    assert a["score"] >= 40 and b["score"] < 40
    assert a["reasons"]
    # A public news event does not become anyone's personal itinerary.
    before = db.conn.execute("SELECT COUNT(*) FROM persona_events").fetchone()[0]
    world_events.refresh_matches(db, saved["id"])
    assert db.conn.execute("SELECT COUNT(*) FROM persona_events").fetchone()[0] == before


def test_broad_game_interest_is_weaker_than_specific_esports_and_existing_tag_ids_work():
    e={"title":"英雄联盟决赛","description":"电竞比赛","tags":["英雄联盟"]}
    broad=world_events.match(e,{"interests":["gaming"]})
    specific=world_events.match(e,{"interests":["league of legends"]})
    assert 40 <= broad["score"] < specific["score"]
    film=world_events.match({"title":"电影节","description":"新片首映","tags":["电影"]},{"interests":["movies"]})
    assert film["score"]>=40


def test_awareness_is_persistent_cancellable_and_versions_do_not_rewrite_posts(db):
    with db._lock, db.conn:
        row = db.conn.execute("SELECT id FROM personas LIMIT 1").fetchone()
        pid = row[0]
        db.conn.execute("UPDATE personas SET interests='[\"league of legends\"]' WHERE id=?", (pid,))
    saved = world_events.save_event(db, event())
    world_events.refresh_matches(db, saved["id"])
    memory = world_events.context_for(db, pid, query="BLG", now="2026-11-14T20:00:00Z")
    assert any(x["event_id"] == saved["id"] for x in memory)
    assert memory[0]["knowledge_type"] == "external_event_awareness"
    changed = world_events.save_event(db, dict(event(), description="官方确认比赛延期"), event_id=saved["id"])
    assert changed["revision"] == 2
    world_events.save_event(db, {"status": "cancelled"}, event_id=saved["id"])
    assert world_events.context_for(db, pid, query="BLG", now="2026-11-14T20:00:00Z") == []


@pytest.mark.asyncio
async def test_background_cycle_never_searches_future_events(db, monkeypatch):
    world_events.save_event(db, event())
    from app.websearch import service
    async def unexpected(*args, **kwargs): pytest.fail("Future event must not be searched or posted")
    monkeypatch.setattr(service, "search", unexpected)
    result = await world_events.run_cycle(db, SimpleNamespace(uses_mock=False), now="2026-11-14T18:00:00Z")
    assert result["posts"] == 0


@pytest.mark.asyncio
async def test_world_post_persists_sources_and_does_not_repeat_same_development(db,monkeypatch):
    from app.websearch import config,service,transports
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    config.save(db,{"fallback_key":"fixture"})
    with db._lock,db.conn:
        db.conn.execute("UPDATE personas SET status='inactive'")
        pid=db.conn.execute("SELECT id FROM personas LIMIT 1").fetchone()[0]
        db.conn.execute("UPDATE personas SET status='active',interests='[\"league of legends\"]' WHERE id=?",(pid,))
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('licensed','test','/media/world.jpg','World','[]','CC-BY','Author','https://example.org/image','2026-11-14T00:00:00Z')")
    saved=world_events.save_event(db,dict(event(),media=['/media/world.jpg']))
    async def search(*args,**kwargs):
        return {"status":"ok","provider":"tavily","sources":[{"url":"https://example.org/live","content":"Officially delayed"}]}
    seen=[]
    async def generate(*args,**kwargs):
        seen.append(kwargs)
        return GenerationResult("accepted",text="Guess I'll make tea while they sort out the delay.")
    monkeypatch.setattr(service,"search",search)
    monkeypatch.setattr(social_writing,"generate_public",generate)
    llm=SimpleNamespace(uses_mock=False)
    rng=SimpleNamespace(random=lambda:0)
    first=await world_events.run_cycle(db,llm,now="2026-11-14T20:00:00Z",rng=rng)
    second=await world_events.run_cycle(db,llm,now="2026-11-14T23:30:00Z",rng=rng)
    assert first["posts"]==1 and second["posts"]==0 and len(seen)==1
    post=dict(db.conn.execute("SELECT * FROM persona_posts WHERE post_type='world_event'").fetchone())
    assert "https://example.org/live" in post["metadata"]
    assert seen[0]["trigger"]["knowledge_type"]=="external_event_awareness"
    assert db.conn.execute("SELECT COUNT(*) FROM persona_events WHERE source_reference=?",(saved["id"],)).fetchone()[0]==0
