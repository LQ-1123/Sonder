from datetime import datetime, timezone
import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.v2.db import DB
from app.v3.schema import ensure_schema, seed_if_needed


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setenv('SE_WORLD_GEN', 'workshop')
    value = DB(str(tmp_path / 'workshop.db'))
    value.init()
    ensure_schema(value, seed=False)
    yield value
    value.close()


def role(db, pid='retained', zone='Asia/Shanghai'):
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,timezone,status,lifecycle,expires_at,occupation) VALUES(?,?,?,'active','guest','2000-01-01','Teacher')", (pid, pid, zone))


def test_workshop_default_never_seeds_or_deletes_retained_guests(db):
    from app.v3 import world, lifecycle, daily_world
    role(db)
    assert seed_if_needed(db, force=True) == 0
    asyncio.run(world.ensure_world(db, None))
    asyncio.run(daily_world.generate_daily(db, None, day='2026-11-15'))
    lifecycle.cleanup(db)
    rows = list(db.conn.execute('SELECT id,lifecycle,expires_at FROM personas'))
    assert [tuple(row) for row in rows] == [('retained', 'permanent', '')]


def test_local_due_dst_and_current_day_only(db):
    from app.v3 import daily_schedules as schedules
    role(db, zone='America/New_York')
    assert schedules.planning_at('2026-03-08', 'America/New_York').isoformat() == '2026-03-08T07:00:00+00:00'
    assert schedules.local_time('2026-11-01', '01:30', 'America/New_York').isoformat() == '2026-11-01T05:30:00+00:00'
    before = datetime(2026, 11, 15, 7, 29, tzinfo=timezone.utc)
    assert asyncio.run(schedules.run_due(db, now=before))['planned'] == 0
    now = datetime(2026, 11, 15, 8, tzinfo=timezone.utc)
    assert asyncio.run(schedules.run_due(db, now=now))['planned'] == 1
    assert asyncio.run(schedules.run_due(db, now=now))['planned'] == 0
    assert db.conn.execute('SELECT local_date FROM role_daily_schedules').fetchall()[0][0] == '2026-11-15'
    plan = schedules.read(db, 'retained', now=now)
    assert plan['current']['kind'] == 'sleep'
    assert plan['planned']
    assert all(set(e) <= {'id','kind','title','start_at','end_at','status'} for e in plan['entries'])


def test_started_sleep_preserved_across_midnight_and_restart(db):
    from app.v3 import daily_schedules as schedules
    role(db)
    first = schedules.ensure(db, 'retained', '2026-11-15')
    sleep = [e for e in first['entries'] if e['kind']=='sleep'][-1]
    second = schedules.ensure(db, 'retained', '2026-11-16')
    assert second['entries'][0] == sleep
    assert schedules.ensure(db, 'retained', '2026-11-16')['entries'] == second['entries']
    for entry in second['entries']:
        if entry['kind'] == 'sleep':
            duration = (datetime.fromisoformat(entry['end_at'])-datetime.fromisoformat(entry['start_at'])).total_seconds()/3600
            assert 7 <= duration <= 9


def test_draft_resume_revision_preview_and_idempotent_activation(db):
    from app.admin import workshop
    from app.voice.catalog import mark_verified
    draft = workshop.create(db)
    did = draft['id']
    identity = dict(nickname='Mina', occupation='Teacher', timezone='Asia/Shanghai', birthday='1997-06-12', language='en', gender='female')
    workshop.save_step(db, did, 1, identity)
    workshop.save_step(db, did, 2, dict(bio='I teach art and collect postcards.', personality='Patient, curious', interests=['art']))
    workshop.save_step(db, did, 3, dict(voice_id='en-US-JennyNeural', speech_dna={'verbosity':'short'}))
    assert workshop.get(db, did)['step'] == 4
    with pytest.raises(ValueError, match='preview_required'):
        workshop.activate(db, did)
    first_preview=workshop.preview(db,did)
    manual=[dict(entry) for entry in first_preview['schedule']['entries']]
    manual[2]['title']='Prepare a public art class'
    workshop.save_step(db,did,4,{'schedule_entries':manual})
    workshop.preview(db, did)
    with pytest.raises(ValueError, match='voice_not_verified'):
        workshop.activate(db, did)
    mark_verified(db, 'edge', 'en-US-JennyNeural')
    activated = workshop.activate(db, did)
    assert workshop.activate(db, did)['persona_id'] == activated['persona_id']
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0] == 1
    assert db.conn.execute('SELECT birthday FROM personas').fetchone()[0] == '1997-06-12'


def test_draft_invalid_identity_and_out_of_order_steps_rejected(db):
    from app.admin import workshop
    draft = workshop.create(db)
    with pytest.raises(ValueError):
        workshop.save_step(db, draft['id'], 3, {'voice_id':'x'})
    with pytest.raises(ValueError, match='timezone'):
        workshop.save_step(db, draft['id'], 1, dict(nickname='X',occupation='Chef',timezone='Mars/Olympus',birthday='2000-01-01',language='en',gender='female'))


def test_workshop_suggestion_endpoint_parses_raw_json_without_saving_or_private_fields(db):
    import json
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    from app.admin import workshop
    class Planner:
        async def complete_json(self,messages,**kwargs):
            public=json.loads(messages[1]['content'])
            assert public['nickname']=='Mina'
            assert public['city']=='Kyoto'
            assert 'secret' not in public and 'fact_sheet' not in public and 'voice_id' not in public
            return json.dumps({'bio':'An art teacher who collects postcards.','personality':'Patient and curious','interests':['art','postcards'],'voice_id':'injected'})
    draft=workshop.create(db)
    workshop.save_step(db,draft['id'],1,dict(nickname='Mina',occupation='Teacher',timezone='Asia/Tokyo',birthday='1997-06-12',language='en',gender='female'))
    before=workshop.get(db,draft['id'])
    app=FastAPI();app.include_router(router,prefix='/api/admin')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Planner()))
    result=TestClient(app).post(f"/api/admin/workshop/drafts/{draft['id']}/suggest",json={'city':'Kyoto','secret':'private','fact_sheet':{'private':1},'voice_id':'private'})
    assert result.status_code==200,result.text
    assert set(result.json()['suggestion'])=={'bio','personality','interests'}
    after=workshop.get(db,draft['id'])
    assert after['payload']==before['payload']
    assert after['revision']==before['revision']


def test_workshop_suggestion_rejects_invalid_model_fields(db):
    from app.admin import workshop
    draft=workshop.create(db)
    workshop.save_step(db,draft['id'],1,dict(nickname='Mina',occupation='Teacher',timezone='Asia/Tokyo',birthday='1997-06-12',language='en',gender='female'))
    class Planner:
        async def complete_json(self,*a,**k):return '{"bio":"","personality":[],"interests":[42]}'
    with pytest.raises(ValueError,match='suggestion_invalid'):
        asyncio.run(workshop.suggest(db,draft['id'],Planner()))


def test_llm_customizes_public_plan_and_failure_falls_back(db):
    from app.v3 import daily_schedules as schedules
    role(db, 'one')
    role(db, 'two')
    class Planner:
        async def complete_json(self, messages, **kwargs):
            import json
            supplied = json.loads(messages[1]['content'])
            assert set(supplied['persona']) == {'id','nickname','occupation','timezone','interests','language','personality','city','country','bio','birthday','age'}
            if supplied['persona']['id'] == 'two':
                raise RuntimeError('offline')
            return {'entries':[{'title':'Public art class'} for entry in supplied['blocks']]}
    now = datetime(2026,11,15,4,tzinfo=timezone.utc)
    assert asyncio.run(schedules.run_due(db,Planner(),now=now))['planned'] == 2
    assert schedules.read(db,'one',now=now)['entries'][2]['title'] == 'Public art class'
    assert db.conn.execute("SELECT source FROM role_daily_schedules WHERE persona_id='two'").fetchone()[0] == 'template'


def test_changed_draft_requires_new_preview_and_edit_retains_id(db):
    from app.admin import workshop
    from app.voice.catalog import mark_verified
    role(db)
    draft = workshop.create(db,'retained')
    did = draft['id']
    workshop.save_step(db,did,1,dict(nickname='Retained',occupation='Chef',timezone='Asia/Shanghai',birthday='1990-01-01',language='en',gender='male'))
    workshop.save_step(db,did,2,dict(bio='My neighborhood bakery opens early.',personality='Quiet',interests=['baking']))
    workshop.save_step(db,did,3,dict(voice_id='en-US-GuyNeural',speech_dna={'verbosity':'short'}))
    workshop.preview(db,did)
    workshop.save_step(db,did,2,{'bio':'A revised public biography.'})
    with pytest.raises(ValueError,match='preview_required'):
        workshop.activate(db,did)
    workshop.preview(db,did)
    mark_verified(db,'edge','en-US-GuyNeural')
    assert workshop.activate(db,did)['persona_id'] == 'retained'
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0] == 1


def test_cold_start_after_midnight_carries_actual_started_sleep(db):
    from app.v3 import daily_schedules as schedules
    role(db)
    previous = schedules.ensure(db,'retained','2026-11-15')
    started = [x for x in previous['entries'] if x['kind']=='sleep'][-1]
    # At 01:00 local the next day: not due for planning yet.
    now = datetime(2026,11,15,17,tzinfo=timezone.utc)
    assert asyncio.run(schedules.run_due(db,now=now))['planned'] == 0
    assert schedules.get_current(db,'retained',now=now)['start_at'] == started['start_at']


def test_missing_plan_still_recognizes_todays_bedtime(db):
    from app.v3 import daily_schedules as schedules
    role(db)
    now=datetime(2026,11,15,15,45,tzinfo=timezone.utc)
    assert schedules.get_current(db,'retained',now=now)['kind'] == 'sleep'
    assert db.conn.execute('SELECT COUNT(*) FROM role_daily_schedules').fetchone()[0] == 0


def test_timezone_change_never_carries_future_incompatible_sleep(db):
    from app.v3 import daily_schedules as schedules
    role(db,zone='America/Los_Angeles')
    schedules.ensure(db,'retained','2026-11-15',now=datetime(2026,11,15,12,tzinfo=timezone.utc))
    with db._lock,db.conn:db.conn.execute("UPDATE personas SET timezone='Asia/Shanghai' WHERE id='retained'")
    record=schedules.ensure(db,'retained','2026-11-16',now=datetime(2026,11,15,18,30,tzinfo=timezone.utc))
    for entry in record['entries']:
        assert datetime.fromisoformat(entry['end_at']) > datetime.fromisoformat(entry['start_at'])
    assert record['timezone'] == 'Asia/Shanghai'


def test_timezone_edit_finishes_current_activity_and_retains_following_sleep(db):
    from app.v3 import daily_schedules as schedules
    role(db,zone='Asia/Shanghai')
    now=datetime(2026,11,16,12,15,tzinfo=timezone.utc)
    original=schedules.ensure(db,'retained','2026-11-16',now=now)
    current=next(e for e in original['entries'] if datetime.fromisoformat(e['start_at'])<=now<datetime.fromisoformat(e['end_at']))
    with db._lock,db.conn:db.conn.execute("UPDATE personas SET timezone='Asia/Tokyo' WHERE id='retained'")
    schedules.ensure(db,'retained','2026-11-16',now=now,replace_future=True)
    bedtime=datetime(2026,11,16,14,45,tzinfo=timezone.utc)
    assert schedules.get_current(db,'retained',now=bedtime)['id']==current['id']
    assert schedules.get_current(db,'retained',now=datetime.fromisoformat(current['end_at']))['kind']=='sleep'


def test_retired_api_creation_rebuild_reroll_delete_are_rejected(db):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    app = FastAPI()
    app.include_router(router,prefix='/api/admin')
    client = TestClient(app)
    for path in ('/personas','/personas/rebuild','/personas/retained/reroll','/personas/regenerate-posts'):
        assert client.post('/api/admin'+path,json={}).status_code == 409
    assert client.delete('/api/admin/personas/retained').status_code == 409


def test_daily_planning_budget_pause_does_not_finish_current_day(db):
    from app.v3 import content_budget, daily_schedules
    role(db)
    content_budget.configure(db,{'llm_limit':1})
    class Planner:
        async def complete_json(self,messages,**kwargs):
            content_budget.reserve('llm')
            content_budget.reserve('llm')
    now = datetime(2026,11,15,4,tzinfo=timezone.utc)
    result = asyncio.run(daily_schedules.run_due(db,Planner(),now=now))
    assert result['planned'] == 0
    assert result['paused'] == 1
    assert db.conn.execute('SELECT COUNT(*) FROM role_daily_schedules').fetchone()[0] == 0


def test_existing_world_generation_setting_cannot_reenable_creation(db,monkeypatch):
    from app.v3 import daily_world,world
    monkeypatch.setenv('SE_WORLD_GEN','seed')
    monkeypatch.setenv('SE_ALLOW_LEGACY_ROLE_CREATION','0')
    assert seed_if_needed(db,force=True) == 0
    asyncio.run(world.ensure_world(db,None))
    assert asyncio.run(daily_world.generate_daily(db,None))['personas'] == 0
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0] == 0
