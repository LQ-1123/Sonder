"""Regressions for publication, retry, and operational metadata boundaries."""
import asyncio
import json
from types import SimpleNamespace

import pytest

from app.admin import persona_studio
from app.v2.db import DB
from app.v3 import event_posts, quality_engine, social_engine, social_writing
from app.v3 import life_posts
from app.v3.schema import ensure_schema
from app.v3.service import V3Service


@pytest.fixture
def scene():
    db = DB(":memory:")
    db.init()
    ensure_schema(db, seed=False)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,language) VALUES('p_one','One','en')")
        db.conn.execute("INSERT INTO personas(id,nickname,language) VALUES('p_two','Two','en')")
    from datetime import datetime,timedelta,timezone
    from app.v3 import daily_schedules
    daily_schedules.ensure_schema(db)
    now=datetime.now(timezone.utc);start=now.replace(hour=0,minute=0,second=0,microsecond=0)
    entries=json.dumps([{'kind':'work','title':'Public day','start_at':start.isoformat(),'end_at':(start+timedelta(days=1)).isoformat()}])
    with db._lock,db.conn:
        for pid in ('p_one','p_two'):
            db.conn.execute('INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at) VALUES(?,?,?,?,?,?)',(pid,now.date().isoformat(),'UTC',entries,'test',now.isoformat()))
    yield db
    db.close()


def test_admin_initial_drafts_are_queued_without_truncation(scene, monkeypatch):
    monkeypatch.setattr(persona_studio, "_roll_voice", lambda *a, **kw: "")
    text = "A detailed author supplied draft. " * 25
    result = persona_studio.create_persona(scene, None, {"nickname": "New", "language": "en"}, posts=[text])
    assert result["ok"]
    assert scene.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0
    row = scene.conn.execute("SELECT * FROM post_queue").fetchone()
    assert row["content"] == text.strip()
    assert row["status"] == "queued" and row["source_type"] == "manual"


def test_admin_overlong_initial_draft_rejects_creation(scene, monkeypatch):
    monkeypatch.setattr(persona_studio, "_roll_voice", lambda *a, **kw: "")
    result = persona_studio.create_persona(scene, None, {"nickname": "New", "language": "en"}, posts=["x" * 2001])
    assert not result["ok"]
    assert scene.conn.execute("SELECT count(*) FROM personas WHERE nickname='New'").fetchone()[0] == 0


def service_for(db, monkeypatch, plans):
    service = V3Service(db, SimpleNamespace(llm=SimpleNamespace(uses_mock=False)), ".")
    service.config = social_engine.SocialConfig(enabled=True, min_match_score=0,
        max_events_per_user_day=99, max_events_per_post=3, persona_cooldown_s=0)
    monkeypatch.setattr(social_engine, "plan_events", lambda *a, **kw: (plans, []))
    return service


@pytest.mark.parametrize("event_type", ["comment", "friend_request"])
async def test_comment_outage_retries_only_failed_persona_after_restart(scene, monkeypatch, event_type):
    plans = [social_engine.PlannedEvent("p_one", event_type, 0, 0),
             social_engine.PlannedEvent("p_two", event_type, 0, 0)]
    service = service_for(scene, monkeypatch, plans)
    calls = []
    async def generate(db, llm, persona, *, trigger, **kw):
        calls.append((persona["id"], trigger))
        if persona["id"] == "p_two" and sum(p == "p_two" for p, _ in calls) == 1:
            return quality_engine.GenerationResult("unavailable", reason="quality_timeout")
        return quality_engine.GenerationResult("accepted", text="The repaired rim held.")
    monkeypatch.setattr(social_writing, "generate_public", generate)
    post = {"id": "post", "content": "Bowl update", "visibility": "public"}
    first = await service.trigger_social_events("u", post)
    assert len(first["events"]) == 1
    service = service_for(scene, monkeypatch, plans)
    await service.trigger_social_events("u", post)
    rows = scene.conn.execute("SELECT persona_id FROM social_events ORDER BY persona_id").fetchall()
    assert [r[0] for r in rows] == ["p_one", "p_two"]
    assert [p for p, _ in calls] == ["p_one", "p_two", "p_two"]
    assert all(trigger.get("post_id") == "post" for _, trigger in calls)


@pytest.mark.parametrize("status,expected", [("unavailable", 3), ("declined", 1), ("invalid", 1)])
@pytest.mark.parametrize("event_type", ["comment", "friend_request"])
async def test_comment_retry_budget_and_semantic_decisions_are_durable(scene, monkeypatch, status, expected, event_type):
    service = service_for(scene, monkeypatch, [social_engine.PlannedEvent("p_one", event_type, 0, 0)])
    calls = []
    async def generate(*a, **kw):
        calls.append(kw["trigger"])
        return quality_engine.GenerationResult(status)
    monkeypatch.setattr(social_writing, "generate_public", generate)
    for _ in range(6):
        await service.trigger_social_events("u", {"id": "post", "content": "Bowl update", "visibility": "public"})
    assert len(calls) == expected
    assert scene.conn.execute("SELECT count(*) FROM social_events").fetchone()[0] == 0


async def test_public_event_payload_omits_unselected_candidates(scene, monkeypatch):
    service = service_for(scene, monkeypatch, [social_engine.PlannedEvent("p_one", "comment", 0, 0)])
    async def generate(*a, **kw):
        return quality_engine.GenerationResult("accepted", text="The repaired rim held.", trace={
            "calls": 2, "models": {"writer": "writer-model"},
            "candidates": [{"content": "REJECTED_PRIVATE_DRAFT"}], "intent": "PRIVATE_INTENT",
            "issues": ["PRIVATE_ISSUE"]})
    monkeypatch.setattr(social_writing, "generate_public", generate)
    result = await service.trigger_social_events("u", {"id": "post", "content": "Bowl update", "visibility": "public"})
    serialized = json.dumps(result)
    assert "REJECTED_PRIVATE_DRAFT" not in serialized and "PRIVATE_INTENT" not in serialized
    assert "PRIVATE_ISSUE" not in serialized
    assert result["events"][0]["payload"]["generation"]["trace"]["calls"] == 2


@pytest.mark.parametrize("kind", ["event", "life", "legacy"])
async def test_concurrent_publication_only_commits_the_persisted_candidate(scene, monkeypatch, kind):
    persona = {"id": "p_one", "nickname": "One", "language": "en"}
    with scene._lock, scene.conn:
        scene.conn.execute("INSERT INTO persona_events(id,persona_id,title,description,participants,visibility,"
            "event_status,event_type,dedupe_key,start_time,created_at,updated_at)"
            " VALUES('e','p_one','Bowl done','Bowl done','[\"p_one\"]','public','completed','work','event',"
            "'2026-11-14','2026-11-14','2026-11-14')")
    event = dict(scene.conn.execute("SELECT * FROM persona_events WHERE id='e'").fetchone())
    gate = asyncio.Event()
    count = 0
    async def generate(*a, **kw):
        nonlocal count
        count += 1
        number = count
        if number == 2:
            gate.set()
        await gate.wait()
        text, key, value = (("The bowl is out. I am drinking tea.", "drink", "tea") if number == 1
                            else ("The bowl is out. I am eating an apple.", "food", "apple"))
        return quality_engine.GenerationResult("accepted", text=text,
            proposed_facts=[{"key": key, "value": value, "kind": "state"}])
    monkeypatch.setattr(quality_engine, "generate", generate)
    monkeypatch.setenv("SE_MEDIA_ENABLED", "0")
    if kind == "legacy":
        from app.v2.moments import generate_daily
        friend = scene.create_friend({"name": "One", "native_lang": "en", "persona_id": "p_one"})
        async def publish():
            return await generate_daily(scene, SimpleNamespace(), [friend], feed_date="2026-11-14")
    elif kind == "life":
        async def publish():
            return await life_posts.generate_life_posts(scene, SimpleNamespace(), [persona], media_dir=".", expires_at="")
    else:
        async def publish():
            return await event_posts.generate_post_for_participant(scene, SimpleNamespace(), event, persona)
    await asyncio.gather(*(publish() for _ in range(2)))
    table = "moments" if kind == "legacy" else "persona_posts"
    posts = scene.conn.execute(f"SELECT id,content FROM {table}").fetchall()
    facts = scene.conn.execute("SELECT value,source_ref FROM character_facts").fetchall()
    assert len(posts) == 1 and len(facts) == 1
    assert facts[0]["value"] in posts[0]["content"]
    assert facts[0]["source_ref"] == posts[0]["id"]


async def test_publication_rolls_back_when_selected_details_cannot_commit(scene, monkeypatch):
    persona = {"id": "p_one", "nickname": "One", "language": "en"}
    event = {"id": "e_commit", "visibility": "public", "event_status": "completed", "title": "Bowl done"}
    async def generate(*a, **kw):
        return quality_engine.GenerationResult("accepted", text="The bowl is out. I am drinking tea.",
            proposed_facts=[{"key": "drink", "value": "tea", "kind": "state"}])
    monkeypatch.setattr(quality_engine, "generate", generate)
    monkeypatch.setattr(social_writing, "commit_public_details", lambda *a, **kw: [])
    assert await event_posts.generate_post_for_participant(scene, SimpleNamespace(), event, persona) is None
    assert scene.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0


@pytest.mark.parametrize("legacy", [False, True])
async def test_life_publication_rolls_back_failed_fact_commit(scene, monkeypatch, legacy):
    persona = {"id": "p_one", "nickname": "One", "language": "en"}
    source = social_writing.establish_initial_events(scene, "p_one", [{"title": "Bowl done"}])[0]
    async def generate(*a, **kw):
        return quality_engine.GenerationResult("accepted", text="The bowl is out. I am drinking tea.",
            proposed_facts=[{"key": "drink", "value": "tea", "kind": "state"}])
    monkeypatch.setattr(quality_engine, "generate", generate)
    monkeypatch.setattr(social_writing, "commit_public_details", lambda *a, **kw: [])
    monkeypatch.setenv("SE_MEDIA_ENABLED", "0")
    if legacy:
        from app.v2.moments import generate_daily
        friend = scene.create_friend({"name": "One", "native_lang": "en", "persona_id": "p_one"})
        await generate_daily(scene, SimpleNamespace(), [friend], feed_date="2026-11-14")
    else:
        await life_posts.generate_life_posts(scene, SimpleNamespace(), [persona], media_dir=".", expires_at="")
    assert scene.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0
    assert scene.conn.execute("SELECT count(*) FROM moments").fetchone()[0] == 0


@pytest.mark.parametrize("kind", ["event", "life", "legacy"])
async def test_database_fact_write_failure_rolls_back_publication_and_is_retryable(scene, monkeypatch, kind):
    persona = {"id": "p_one", "nickname": "One", "language": "en"}
    source = social_writing.establish_initial_events(scene, "p_one", [{"title": "Bowl done"}])[0]
    with scene._lock, scene.conn:
        scene.conn.execute("CREATE TRIGGER fail_fact BEFORE INSERT ON character_facts BEGIN SELECT RAISE(ABORT,'unavailable'); END")
    async def generate(*a, **kw):
        return quality_engine.GenerationResult("accepted", text="The bowl is out. I am drinking tea.",
            proposed_facts=[{"key": "drink", "value": "tea", "kind": "state"}])
    monkeypatch.setattr(quality_engine, "generate", generate)
    monkeypatch.setenv("SE_MEDIA_ENABLED", "0")
    if kind == "legacy":
        from app.v2.moments import generate_daily
        friend = scene.create_friend({"name": "One", "native_lang": "en", "persona_id": "p_one"})
        await generate_daily(scene, SimpleNamespace(), [friend], feed_date="2026-11-14")
    elif kind == "life":
        await life_posts.generate_life_posts(scene, SimpleNamespace(), [persona], media_dir=".", expires_at="")
    else:
        await event_posts.generate_post_for_participant(scene, SimpleNamespace(), source, persona)
    assert scene.conn.execute("SELECT count(*) FROM persona_posts").fetchone()[0] == 0
    assert scene.conn.execute("SELECT count(*) FROM moments").fetchone()[0] == 0
    assert scene.conn.execute("SELECT count(*) FROM character_facts").fetchone()[0] == 0
    assert social_writing.generation_record(scene, source["id"], persona["id"])["status"] == "unavailable"


def test_notifications_strip_candidates_from_older_stored_generation_metadata(scene, monkeypatch):
    service = service_for(scene, monkeypatch, [])
    payload = {"comment": "Good progress.", "generation": {"status": "accepted", "trace": {
        "calls": 2, "candidates": [{"content": "OLD_PRIVATE_DRAFT"}], "intent": "OLD_PRIVATE_INTENT"}}}
    with scene._lock, scene.conn:
        scene.conn.execute("INSERT INTO social_events(id,user_id,persona_id,post_id,event_type,payload,status,"
            "dedupe_key,scheduled_at,created_at) VALUES('old','u','p_one','post','comment',?,'delivered','old','2026-01-01','2026-01-01')",
            (json.dumps(payload),))
    event = service._event_public(scene.conn.execute("SELECT * FROM social_events WHERE id='old'").fetchone())
    assert "OLD_PRIVATE" not in json.dumps(event)


async def test_maintenance_retries_public_interaction_under_its_owner_context(scene, monkeypatch):
    from app.v3.identity import current_user_id

    service = service_for(scene, monkeypatch, [social_engine.PlannedEvent("p_one", "comment", 0, 0)])
    calls = []
    async def generate(*a, **kw):
        calls.append(current_user_id())
        return quality_engine.GenerationResult("unavailable" if len(calls) == 1 else "accepted", text="The rim held.")
    monkeypatch.setattr(social_writing, "generate_public", generate)
    post = service.create_user_post("u_retry", "Bowl update")
    await service.trigger_social_events("u_retry", post)
    before = current_user_id()
    assert await service.retry_public_interactions(limit=4) == 1
    assert calls[-1] == "u_retry" and current_user_id() == before
    assert scene.conn.execute("SELECT count(*) FROM social_events").fetchone()[0] == 1


@pytest.mark.parametrize("ineligible", ["private", "deleted", "old", "exhausted", "declined", "archived"])
async def test_maintenance_skips_unavailable_interactions_without_a_current_public_source(scene, monkeypatch, ineligible):
    service = service_for(scene, monkeypatch, [social_engine.PlannedEvent("p_one", "comment", 0, 0)])
    async def generate(*a, **kw):
        return quality_engine.GenerationResult("unavailable")
    monkeypatch.setattr(social_writing, "generate_public", generate)
    post = service.create_user_post("u_retry", "Bowl update")
    await service.trigger_social_events("u_retry", post)
    with scene._lock, scene.conn:
        if ineligible == "private":
            scene.conn.execute("UPDATE user_posts SET visibility='private'")
        elif ineligible == "deleted":
            scene.conn.execute("DELETE FROM user_posts")
        elif ineligible == "old":
            scene.conn.execute("UPDATE social_event_attempts SET created_at='2020-01-01'")
        elif ineligible in ("exhausted", "declined"):
            row = scene.conn.execute("SELECT id,reason FROM social_event_attempts WHERE event_type='generation:comment'").fetchone()
            state = json.loads(row["reason"])
            state.update(attempts=3 if ineligible == "exhausted" else 1,
                         status="unavailable" if ineligible == "exhausted" else "declined")
            scene.conn.execute("UPDATE social_event_attempts SET reason=? WHERE id=?", (json.dumps(state), row["id"]))
        else:
            from app.v3.account_archive import ensure_archive_schema
            ensure_archive_schema(scene)
            scene.conn.execute("INSERT INTO v3_users(id,token_hash,created_at,archived_at) VALUES('u_retry','','2026-01-01','2026-01-02')")
    async def never(*a, **kw):
        raise AssertionError("ineligible source must not call the model")
    monkeypatch.setattr(social_writing, "generate_public", never)
    assert await service.retry_public_interactions(limit=4) == 0


async def test_maintenance_limits_interaction_recovery_to_four_sources(scene, monkeypatch):
    service = service_for(scene, monkeypatch, [social_engine.PlannedEvent("p_one", "comment", 0, 0)])
    async def unavailable(*a, **kw):
        return quality_engine.GenerationResult("unavailable")
    monkeypatch.setattr(social_writing, "generate_public", unavailable)
    for _ in range(5):
        post = service.create_user_post("u_retry", "Bowl update")
        await service.trigger_social_events("u_retry", post)
    async def accepted(*a, **kw):
        return quality_engine.GenerationResult("accepted", text="The rim held.")
    monkeypatch.setattr(social_writing, "generate_public", accepted)
    assert await service.retry_public_interactions(limit=4) == 4
    assert scene.conn.execute("SELECT count(*) FROM social_events").fetchone()[0] == 4


async def test_posts_maintenance_job_recovers_public_interactions_after_event_posts(scene, monkeypatch):
    from app import maintenance
    from app.v3 import lexicon

    seen = []
    async def cycle(*a, **kw):
        seen.append("event_posts")
    async def retry(*a, **kw):
        seen.append(("interactions", kw["limit"]))
    monkeypatch.setattr(event_posts, "run_posts_cycle", cycle)
    monkeypatch.setattr(lexicon, "rhythm_params", lambda: {"life_tick_s": 30, "posts_tick_s": 240})
    class Queue:
        def enqueue(self, *a, **kw): pass
        def enqueue_many(self, *a, **kw): pass
        async def run_one_async(self, handlers):
            await handlers["event_posts"]({"day": "2026-11-14"})
            raise asyncio.CancelledError
    app = SimpleNamespace(state=SimpleNamespace(v2=SimpleNamespace(db=scene),
                                                v3=SimpleNamespace(retry_public_interactions=retry)))
    with pytest.raises(asyncio.CancelledError):
        await maintenance.maintenance_loop(app, SimpleNamespace(data_path="."),
                                           SimpleNamespace(llm=SimpleNamespace()), Queue())
    assert seen == ["event_posts", ("interactions", 4)]
