import asyncio
import json
from datetime import datetime,timezone,timedelta

import pytest

from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import daily_schedules as schedules
from app.admin import workshop


@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'plans.db'));value.init();ensure_schema(value,seed=False)
    workshop.ensure_schema(value)
    yield value
    value.close()


def persona(pid='artist',**patch):
    return dict(id=pid,nickname=pid,occupation='Ceramic artist',timezone='Europe/Berlin',language='de',
                birthday='1995-06-12',bio='Runs a small ceramics studio, sketches plants, and cycles by the canal.',
                personality='Quiet, patient, observant; likes a slow morning and focused work.',interests=['pottery','cycling','plants'],**patch)


class Planner:
    uses_mock=False
    def __init__(self):self.calls=[]
    async def complete_json(self,messages,**kwargs):
        public=json.loads(messages[1]['content']);self.calls.append((public,kwargs))
        assert 'bio' in public['persona'] and 'personality' in public['persona']
        assert not any(key in public['persona'] for key in ('memory','fact_sheet','user_id','messages','private'))
        assert kwargs['max_tokens']>=4500
        wake=public['awake_start'];bed=public['awake_end']
        noun='陶艺工作室拉坯' if 'Ceramic' in public['persona']['occupation'] else '为明天的英语课准备材料'
        return json.dumps({'activities':[
            {'start':wake,'end':'09:00','kind':'daily','title':'早餐后整理植物速写本'},
            {'start':'09:00','end':'12:00','kind':'work','title':noun},
            {'start':'12:00','end':'13:00','kind':'daily','title':'午餐与短暂休息'},
            {'start':'13:00','end':'17:00','kind':'work','title':'完成当天的工作安排'},
            {'start':'17:00','end':'18:30','kind':'leisure','title':'沿运河骑车，停下来看看树影'},
            {'start':'18:30','end':'20:00','kind':'daily','title':'做晚饭并整理厨房'},
            {'start':'20:00','end':bed,'kind':'leisure','title':'安静画速写，整理明天要用的东西'}]})


async def test_planner_uses_biography_and_local_clock_and_personalizes_different_roles():
    from app.v3 import schedule_planner
    llm=Planner();day='2026-11-17'
    artist=persona();teacher={**persona('teacher'),'occupation':'English teacher','bio':'Teaches small classes and reads short stories.'}
    for person in (artist,teacher):
        baseline=schedules.stable_entries(person['id'],schedules.template(person,day))
        result=await schedule_planner.generate(None,llm,person,day,baseline)
        schedules.validate_entries(person,result)
        assert result[0]==baseline[0] and result[-1]==baseline[-1]
        if person['id']=='artist':assert any('陶艺工作室' in row['title'] for row in result)
        else:assert any('英语课' in row['title'] for row in result)
    assert len(llm.calls)==2
    assert llm.calls[0][0]['timezone']=='Europe/Berlin'


def make_draft(db):
    draft=workshop.create(db);did=draft['id']
    workshop.save_step(db,did,1,{'nickname':'Artist','occupation':'Ceramic artist','timezone':'Europe/Berlin','birthday':'1995-06-12','language':'de','gender':'female'})
    workshop.save_step(db,did,2,{'bio':persona()['bio'],'personality':persona()['personality'],'interests':['pottery','cycling']})
    workshop.save_step(db,did,3,{'voice_id':'en-US-JennyNeural','speech_dna':{'verbosity':'short'}})
    return workshop.get(db,did)


async def test_workshop_generates_reviewable_preview_without_activating_and_regular_preview_keeps_it(db):
    draft=make_draft(db);llm=Planner()
    result=await workshop.generate_schedule(db,draft['id'],llm)
    assert result['schedule']['source']=='llm'
    assert any('陶艺工作室' in entry['title'] for entry in result['schedule']['entries'])
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0]==0
    assert workshop.get(db,draft['id'])['revision']==draft['revision']
    assert workshop.preview(db,draft['id'])['schedule']['entries']==result['schedule']['entries']


async def test_late_workshop_plan_cannot_overwrite_an_edited_draft(db):
    draft=make_draft(db)
    class Edited(Planner):
        async def complete_json(self,*args,**kwargs):
            raw=await super().complete_json(*args,**kwargs)
            workshop.save_step(db,draft['id'],2,{'bio':'Changed public biography'})
            return raw
    with pytest.raises(ValueError,match='draft_changed_retry'):
        await workshop.generate_schedule(db,draft['id'],Edited())
    assert workshop.get(db,draft['id'])['preview']=={}


async def test_failed_manual_generation_preserves_saved_preview_and_manual_changes(db):
    draft=make_draft(db);first=await workshop.generate_schedule(db,draft['id'],Planner())
    class Broken:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return 'invalid-json'
    with pytest.raises(ValueError,match='schedule_generation_invalid'):
        await workshop.generate_schedule(db,draft['id'],Broken())
    assert workshop.get(db,draft['id'])['preview']==first['schedule']
    entries=first['schedule']['entries'];entries[2]['title']='人工调整：釉色实验'
    workshop.save_step(db,draft['id'],4,{'schedule_entries':entries})
    assert workshop.preview(db,draft['id'])['schedule']['entries'][2]['title']=='人工调整：釉色实验'


async def test_automatic_fallback_retries_are_bounded_without_overwriting_manual_plan(db):
    person=persona()
    with db._lock,db.conn:db.conn.execute('INSERT INTO personas(id,nickname,occupation,timezone,bio,status) VALUES(?,?,?,?,?,?)',(person['id'],person['nickname'],person['occupation'],person['timezone'],person['bio'],'active'))
    class Broken:
        uses_mock=False
        calls=0
        async def complete_json(self,*args,**kwargs):self.calls+=1;return 'invalid-json'
    llm=Broken();now=datetime(2026,11,17,3,tzinfo=timezone.utc)
    for minute in (0,1,16,32,48,64):await schedules.run_due(db,llm,now=now+timedelta(minutes=minute))
    assert llm.calls==3
    record=schedules._existing(db,'artist','2026-11-17')
    with db._lock,db.conn:db.conn.execute("UPDATE role_daily_schedules SET source='manual' WHERE persona_id='artist'")
    await schedules.run_due(db,Planner(),now=now+timedelta(hours=2))
    assert schedules._existing(db,'artist','2026-11-17')['entries']==record['entries']


async def test_invalid_clock_gaps_cannot_enter_the_saved_preview(db):
    draft=make_draft(db)
    class Gap(Planner):
        async def complete_json(self,*args,**kwargs):
            data=json.loads(await super().complete_json(*args,**kwargs));data['activities'][1]['start']='10:00';return data
    with pytest.raises(ValueError,match='schedule_gap_or_overlap'):
        await workshop.generate_schedule(db,draft['id'],Gap())
    assert workshop.get(db,draft['id'])['preview']=={}


async def test_automatic_generation_preserves_activity_started_while_model_was_running(db,monkeypatch):
    clock={'now':datetime(2026,11,17,7,59,50,tzinfo=timezone.utc)}
    class Clock(datetime):
        @classmethod
        def now(cls,tz=None):return clock['now'].astimezone(tz or timezone.utc)
    monkeypatch.setattr(schedules,'datetime',Clock)
    person=persona()
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,occupation,timezone,bio,status) VALUES(?,?,?,?,?,'active')",(person['id'],person['nickname'],person['occupation'],person['timezone'],person['bio']))
    original=schedules.ensure(db,'artist','2026-11-17',now=clock['now'])
    work=next(entry for entry in original['entries'] if entry['kind']=='work')
    class Slow(Planner):
        async def complete_json(self,*args,**kwargs):
            raw=await super().complete_json(*args,**kwargs)
            clock['now']=datetime(2026,11,17,8,0,10,tzinfo=timezone.utc)
            return raw
    await schedules.run_due(db,Slow(),now=clock['now'])
    current=schedules._existing(db,'artist','2026-11-17')
    assert any(entry==work for entry in current['entries'])


def existing_draft(db,monkeypatch,source='template'):
    clock={'now':datetime(2026,11,17,7,59,50,tzinfo=timezone.utc)}
    class Clock(datetime):
        @classmethod
        def now(cls,tz=None):return clock['now'].astimezone(tz or timezone.utc)
    monkeypatch.setattr(workshop,'datetime',Clock)
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,occupation,timezone,birthday,language,gender,bio,personality,interests,voice_id,status) VALUES('artist','Artist','Ceramic artist','Europe/Berlin','1995-06-12','en','female','Small ceramic studio','Patient','[\"pottery\"]','en-US-JennyNeural','active')")
    with db._lock,db.conn:db.conn.execute('UPDATE personas SET speech_dna=? WHERE id=?',(json.dumps({'verbosity':'short'}),'artist'))
    schedules.ensure(db,'artist','2026-11-17',source=source,now=clock['now'])
    draft=workshop.create(db,'artist')
    for step in (1,2,3):draft=workshop.save_step(db,draft['id'],step,draft['payload'])
    from app.voice.catalog import mark_verified
    mark_verified(db,'edge','en-US-JennyNeural')
    return draft,clock


async def test_activation_preserves_newly_started_activity_and_rejects_live_plan_changes(db,monkeypatch):
    draft,clock=existing_draft(db,monkeypatch)
    original=schedules._existing(db,'artist','2026-11-17')
    result=await workshop.generate_schedule(db,draft['id'],Planner())
    clock['now']=datetime(2026,11,17,8,0,10,tzinfo=timezone.utc)
    workshop.activate(db,draft['id'])
    current=schedules._existing(db,'artist','2026-11-17')
    work=next(entry for entry in original['entries'] if entry['kind']=='work')
    assert work in current['entries']


def test_reopening_manual_schedule_keeps_its_provenance(db,monkeypatch):
    draft,clock=existing_draft(db,monkeypatch,source='manual')
    assert workshop.preview(db,draft['id'])['schedule']['source']=='manual'
    workshop.activate(db,draft['id'])
    assert schedules._existing(db,'artist','2026-11-17')['source']=='manual'


async def test_live_manual_edit_after_preview_requires_new_preview(db,monkeypatch):
    draft,clock=existing_draft(db,monkeypatch)
    await workshop.generate_schedule(db,draft['id'],Planner())
    with db._lock,db.conn:db.conn.execute("UPDATE role_daily_schedules SET revision=revision+1,source='manual' WHERE persona_id='artist'")
    with pytest.raises(ValueError,match='schedule_changed_retry'):workshop.activate(db,draft['id'])
    assert workshop.get(db,draft['id'])['status']=='draft'


async def test_generation_after_city_change_does_not_carry_old_timezone_sleep(db,monkeypatch):
    draft,clock=existing_draft(db,monkeypatch)
    clock['now']=datetime(2026,11,17,1,tzinfo=timezone.utc)
    schedules.ensure(db,'artist','2026-11-16',now=clock['now'])
    workshop.save_step(db,draft['id'],1,{'city':'Osaka','timezone':'Asia/Tokyo'})
    result=await workshop.generate_schedule(db,draft['id'],Planner())
    assert result['schedule']['timezone']=='Asia/Tokyo'
    person={**workshop.get(db,draft['id'])['payload'],'id':'artist'}
    schedules.validate_entries(person,result['schedule']['entries'])


def test_admin_schedule_generation_endpoint_uses_public_planner_without_activation(db):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft=make_draft(db);app=FastAPI();app.include_router(router,prefix='/api/admin')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Planner()))
    response=TestClient(app).post(f'/api/admin/workshop/drafts/{draft["id"]}/generate-schedule')
    assert response.status_code==200,response.text
    assert response.json()['schedule']['source']=='llm'
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0]==0


def test_saving_voice_step_automatically_generates_a_new_roles_personalized_schedule(db):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft=make_draft(db);model=Planner();app=FastAPI();app.include_router(router,prefix='/api/admin')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=model))
    response=TestClient(app).put(f'/api/admin/workshop/drafts/{draft["id"]}/steps/3',json=draft['payload'])
    assert response.status_code==200,response.text
    value=response.json()
    assert value['draft']['step']==4 and value['draft']['preview']['source']=='llm'
    assert value['schedule']['entries']==value['draft']['preview']['entries']
    assert len(model.calls)==1 and not value.get('schedule_error')
    repeated=TestClient(app).put(f'/api/admin/workshop/drafts/{draft["id"]}/steps/3',json=draft['payload'])
    assert repeated.status_code==200 and repeated.json()['draft']['revision']==value['draft']['revision']
    assert len(model.calls)==1
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0]==0


async def test_preparing_initial_schedule_coalesces_repeated_requests_and_reuses_preview(db):
    draft=make_draft(db)
    class Slow(Planner):
        async def complete_json(self,*args,**kwargs):
            await asyncio.sleep(.02)
            return await super().complete_json(*args,**kwargs)
    model=Slow()
    first,second=await asyncio.gather(workshop.prepare_schedule(db,draft['id'],model),workshop.prepare_schedule(db,draft['id'],model))
    assert len(model.calls)==1
    assert first['schedule']['entries']==second['schedule']['entries']
    await workshop.prepare_schedule(db,draft['id'],model)
    assert len(model.calls)==1


def test_legacy_preview_automatically_upgrades_generic_new_character_plan(db):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft=make_draft(db);workshop.preview(db,draft['id']);model=Planner()
    app=FastAPI();app.include_router(router,prefix='/api/admin');app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=model))
    client=TestClient(app)
    for _ in range(2):
        response=client.post(f'/api/admin/workshop/drafts/{draft["id"]}/preview')
        assert response.status_code==200,response.text
        assert response.json()['schedule']['source']=='llm'
    assert len(model.calls)==1


def test_failed_auto_generation_keeps_saved_draft_and_cannot_activate_generic_plan(db):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft=make_draft(db)
    class Broken:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return 'invalid-json'
    app=FastAPI();app.include_router(router,prefix='/api/admin');app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Broken()))
    response=TestClient(app).put(f'/api/admin/workshop/drafts/{draft["id"]}/steps/3',json=draft['payload'])
    assert response.status_code==200
    assert response.json()['schedule_error']=='schedule_generation_invalid'
    saved=workshop.get(db,draft['id'])
    assert saved['step']==4 and saved['payload']['voice_id']==draft['payload']['voice_id']
    workshop.preview(db,draft['id'])
    with pytest.raises(ValueError,match='initial_schedule_required'):workshop.activate(db,draft['id'])
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0]==0


async def test_initial_manual_plan_is_never_replaced_by_auto_generation(db):
    draft=make_draft(db);result=await workshop.generate_schedule(db,draft['id'],Planner())
    entries=result['schedule']['entries'];entries[2]['title']='人工安排：制作陶艺釉样'
    workshop.save_step(db,draft['id'],4,{'schedule_entries':entries})
    class Never:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):raise AssertionError('manual schedule replaced')
    result=await workshop.prepare_schedule(db,draft['id'],Never())
    assert result['schedule']['source']=='manual' and result['schedule']['entries'][2]['title']=='人工安排：制作陶艺釉样'


def test_failed_automatic_schedule_can_recover_via_preview_without_resaving_identity(db):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft=make_draft(db);app=FastAPI();app.include_router(router,prefix='/api/admin')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=None))
    client=TestClient(app)
    failed=client.put(f'/api/admin/workshop/drafts/{draft["id"]}/steps/3',json=draft['payload'])
    assert failed.status_code==200 and failed.json()['schedule_error']=='schedule_model_unavailable'
    saved=failed.json()['draft'];app.state.v2.engines.llm=Planner()
    result=client.post(f'/api/admin/workshop/drafts/{draft["id"]}/preview')
    assert result.status_code==200 and result.json()['draft']['revision']==saved['revision']
    assert result.json()['draft']['payload']==saved['payload']
    assert result.json()['schedule']['source']=='llm'


def test_saving_existing_role_voice_does_not_automatically_replace_schedule(db,monkeypatch):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    draft,clock=existing_draft(db,monkeypatch,source='manual');app=FastAPI();app.include_router(router,prefix='/api/admin')
    class Never:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):raise AssertionError('existing role schedule should not be regenerated on voice save')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Never()))
    original=schedules._existing(db,'artist','2026-11-17')
    response=TestClient(app).put(f'/api/admin/workshop/drafts/{draft["id"]}/steps/3',json=draft['payload'])
    assert response.status_code==200 and 'schedule_error' not in response.json()
    assert schedules._existing(db,'artist','2026-11-17')==original


async def test_automatic_plan_upgrades_generic_future_but_preserves_started_and_manual(db):
    with db._lock,db.conn:
        person=persona()
        db.conn.execute('INSERT INTO personas(id,nickname,occupation,timezone,bio,personality,interests,birthday,status) VALUES(?,?,?,?,?,?,?,?,?)',
            (person['id'],person['nickname'],person['occupation'],person['timezone'],person['bio'],person['personality'],json.dumps(person['interests']),person['birthday'],'active'))
    now=datetime(2026,11,17,9,tzinfo=timezone.utc)
    original=schedules.ensure(db,'artist','2026-11-17',now=now)
    started=[entry for entry in original['entries'] if datetime.fromisoformat(entry['start_at'])<=now]
    result=await schedules.run_due(db,Planner(),now=now)
    assert result['planned']==1
    current=schedules._existing(db,'artist','2026-11-17')
    assert current['entries'][:len(started)]==started
    assert any('运河骑车' in entry['title'] for entry in current['entries'])
    again=await schedules.run_due(db,Planner(),now=now+timedelta(minutes=20))
    assert again['planned']==0
