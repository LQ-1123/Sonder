import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import content_budget, daily_schedules, life_posts, publisher, world_collection, world_events


@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'collection.db'));value.init();ensure_schema(value,seed=False)
    with value._lock,value.conn:
        value.conn.execute("INSERT INTO personas(id,nickname,language,timezone,interests) VALUES('p','Public','en','Asia/Shanghai','[\"science\"]')")
    yield value
    value.close()


def snapshot():
    return {'status':'ok','sources':[{'url':'https://example.org/result','title':'Reported discovery','content':'A new instrument recorded a signal.','published_at':'2026-11-15T01:00:00Z'}]}


def item(**changes):
    return {'title':'Reported signal','description':'A new instrument recorded a signal.','tags':['science'],
            'source_urls':['https://example.org/result'],'facts':{'subjects':['instrument']},**changes}


def test_discovery_keeps_unknown_facts_null_deduplicates_across_rounds_and_rejects_unreturned_sources(db):
    now='2026-11-15T02:00:00Z'
    ids=world_collection.ingest(db,[item(),item(title='Unbacked',source_urls=['https://other.org/guess'])],snapshot(),now=now)
    assert len(ids)==1
    event=world_events.get_event(db,ids[0])
    assert event['starts_at'] is None and event['ends_at'] is None
    assert event['facts']['result'] is None
    assert event['sources'][0]['url']=='https://example.org/result'
    assert world_collection.ingest(db,[item(title='Same report retitled')],snapshot(),now=now)==[]
    assert world_collection.ingest(db,[item()],snapshot(),now=now)==[]
    assert world_collection.status(db,now=now)['new_events']==1


async def test_four_rounds_current_slot_only_and_retry_after_budget_pause(db,monkeypatch):
    from app.websearch import service
    searches=[]
    async def search(*args,**kwargs):searches.append(kwargs['scope']);return snapshot()
    monkeypatch.setattr(service,'search',search)
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    first=await world_collection.run_due(db,Model(),now='2026-11-15T13:00:00Z')
    assert first['round']==3 and first['new_events']==1
    assert len(searches)==1
    again=await world_collection.run_due(db,Model(),now='2026-11-15T14:00:00Z',force=True)
    assert again['round'] is None and len(searches)==1
    class Limited:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):raise content_budget.BudgetExhausted('llm')
    paused=await world_collection.run_due(db,Limited(),now='2026-11-16T01:00:00Z')
    assert paused['paused']
    run=db.conn.execute("SELECT * FROM world_collection_rounds WHERE day='2026-11-16'").fetchone()
    assert run['status']=='pending'


async def test_morning_generation_uses_current_plan_not_future_experience_and_retries_budget(db,monkeypatch):
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    now=datetime(2026,11,15,2,tzinfo=timezone.utc)
    daily_schedules.ensure(db,'p',now=now)
    seen=[]
    async def generate(*args,**kwargs):
        seen.append(kwargs)
        return GenerationResult('accepted',text='A quiet hour for reading this morning.')
    monkeypatch.setattr(social_writing,'generate_public',generate)
    result=await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now)
    assert result['drafts']==1
    assert seen[0]['allow_new_details'] is False
    assert 'not evidence of completed experience' in seen[0]['trigger']['rules']
    assert seen[0]['trigger']['schedule']['title']
    assert db.conn.execute('SELECT COUNT(*) FROM character_facts').fetchone()[0]==0
    await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now,force=True)
    assert len(seen)==1
    async def limited(*args,**kwargs):raise content_budget.BudgetExhausted('llm')
    monkeypatch.setattr(social_writing,'generate_public',limited)
    later=datetime(2026,11,16,2,tzinfo=timezone.utc)
    daily_schedules.ensure(db,'p',now=later)
    paused=await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=later)
    assert paused['paused']
    assert db.conn.execute("SELECT status,attempts FROM morning_life_runs WHERE local_date='2026-11-16'").fetchone()[:]==('pending',0)


async def test_world_missing_media_stays_waiting_and_ended_event_can_generate_results(db,monkeypatch):
    from app.websearch import config,service
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    config.save(db,{'enabled':True,'fallback_key':'fixture'})
    event=world_events.save_event(db,dict(title='Reported science result',description='The instrument observed a signal.',tags=['science'],
        start_at='2026-11-14T01:00:00Z',end_at='2026-11-14T02:00:00Z',timezone='UTC'))
    async def search(*args,**kwargs):
        assert kwargs.get('ends_at') is None
        return snapshot()
    async def generate(*args,**kwargs):
        assert kwargs['trigger']['phase']=='ended'
        assert kwargs['trigger']['knowledge_type']=='external_event_awareness'
        return GenerationResult('accepted',text='Curious what this signal turns out to be.')
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(social_writing,'generate_public',generate)
    result=await world_events.run_cycle(db,SimpleNamespace(uses_mock=False),now='2026-11-15T02:00:00Z',force=True)
    assert result['drafts']==1 and result['posts']==0
    row=dict(db.conn.execute('SELECT * FROM post_queue').fetchone())
    assert row['status']=='waiting_media'
    again=await world_events.run_cycle(db,SimpleNamespace(uses_mock=False),now='2026-11-15T03:00:00Z',force=True)
    assert again['drafts']==0
    assert db.conn.execute('SELECT COUNT(*) FROM persona_events').fetchone()[0]==0


def test_review_and_media_never_bypass_revision_or_shared_rate_limits(db):
    now='2026-11-15T02:00:00Z'
    event=world_events.save_event(db,dict(title='Reported science result',description='The instrument observed a signal.',tags=['science'],timezone='UTC'))
    row=publisher.enqueue(db,persona_id='p',content='I read the report.',source_type='world',source_event_id='world:'+event['id'],source_version='1',
        payload={'world_event_id':event['id']},review=True,now=now)
    publisher.action(db,row['id'],'approve',now=now)
    assert publisher.get(db,row['id'])['status']=='waiting_media'
    publisher.edit(db,row['id'],{'media':['https://example.org/unlicensed.jpg']},now=now)
    assert publisher.get(db,row['id'])['status']=='waiting_media'
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('m','fixture','/media/licensed.jpg','Signal','[]','CC-BY','Author','https://example.org/photo',?)",(now,))
    publisher.edit(db,row['id'],{'media':['/media/licensed.jpg']},now=now)
    publisher.edit(db,row['id'],{'media':['/media/licensed.jpg','https://example.org/unlicensed.jpg']},now=now)
    assert not publisher.publish_one(db,row['id'],now=now)['published']
    assert publisher.get(db,row['id'])['status']=='waiting_media'
    publisher.edit(db,row['id'],{'media':['/media/licensed.jpg']},now=now)
    assert publisher.publish_one(db,row['id'],now=now)['published']
    second=publisher.enqueue(db,persona_id='p',content='A second manual observation.',now=now)
    assert not publisher.publish_one(db,second['id'],now=now,request_now=True)['published']


def test_nullable_collected_dates_do_not_break_topic_relevance(db):
    unknown=world_events.save_event(db,dict(title='Science result unknown dates',description='Science news.',tags=['science'],timezone='UTC'))
    dated=world_events.save_event(db,dict(title='Science result dated',description='Science news.',tags=['science'],timezone='UTC',start_at='2026-11-14T01:00:00Z',end_at='2026-11-14T02:00:00Z'))
    assert world_events.relevant_event(db,'science')['id'] in {unknown['id'],dated['id']}


async def test_nonzero_low_weight_domains_are_discovered_across_rounds(db,monkeypatch):
    from app.websearch import service
    from datetime import timedelta
    domains=set()
    async def search(*args,**kwargs):return snapshot()
    monkeypatch.setattr(service,'search',search)
    class Model:
        uses_mock=False
        async def complete_json(self,messages,**kwargs):
            domains.update(json.loads(messages[-1]['content'])['fields'])
            return {'events':[]}
    start=datetime(2026,11,15,tzinfo=timezone.utc)
    for day in range(4):
        for hour in (0,6,12,18):
            await world_collection.run_due(db,Model(),now=start+timedelta(days=day,hours=hour))
    assert domains==set(world_collection.DEFAULTS['field_weights'])


async def test_world_scan_cursor_advances_after_exhausted_first_three_events(db,monkeypatch):
    from app.websearch import config,service
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    config.save(db,{'enabled':True,'fallback_key':'fixture'})
    ids=[]
    for index in range(5):
        event=world_events.save_event(db,dict(title=f'Science development {index}',description=f'Reported observation {index}.',tags=['science'],timezone='UTC'))
        ids.append(event['id'])
    searched=[]
    async def search(*args,**kwargs):
        searched.append(kwargs['scope'].split(':')[1]);return snapshot()
    async def generate(*args,**kwargs):return GenerationResult('declined',reason='nothing_to_add')
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(social_writing,'generate_public',generate)
    model=SimpleNamespace(uses_mock=False)
    await world_events.run_cycle(db,model,now='2026-11-15T02:00:00Z',max_posts=20,force=True)
    assert len(searched)==3
    await world_events.run_cycle(db,model,now='2026-11-15T02:10:00Z',max_posts=20,force=True)
    assert set(searched)==set(ids)


def test_ingest_serializes_url_dedup_and_daily_quota_across_connections(db):
    from concurrent.futures import ThreadPoolExecutor
    world_collection.ensure(db)
    other=DB(db.path);other.init();world_collection.ensure(other)
    try:
        def same_url(index):
            return world_collection.ingest(db if index%2 else other,[item(title=f'Retitled {index}')],snapshot(),now='2026-11-15T02:00:00Z')
        with ThreadPoolExecutor(max_workers=4) as pool:results=list(pool.map(same_url,range(8)))
        assert sum(len(result) for result in results)==1
        world_collection.configure(db,{'new_events_per_day':2})
        def different_url(index):
            evidence=snapshot();evidence['sources'][0]['url']=f'https://example.org/unique/{index}'
            proposed=item(title=f'Observation {index}',source_urls=[evidence['sources'][0]['url']])
            return world_collection.ingest(db if index%2 else other,[proposed],evidence,now='2026-11-15T02:00:00Z')
        with ThreadPoolExecutor(max_workers=4) as pool:results=list(pool.map(different_url,range(8)))
        assert sum(len(result) for result in results)==1
        assert world_collection.status(db,now='2026-11-15T02:00:00Z')['new_events']==2
    finally:other.close()


def test_same_revision_evidence_correction_invalidates_captured_draft(db):
    now='2026-11-15T02:00:00Z'
    event=world_events.save_event(db,dict(title='Reported science result',description='The instrument observed a signal.',tags=['science'],timezone='UTC'))
    with db._lock,db.conn:
        db.conn.execute('UPDATE world_events SET snapshot=? WHERE id=?',(json.dumps(snapshot()),event['id']))
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('m','fixture','/media/licensed.jpg','Signal','[]','CC-BY','Author','https://example.org/photo',?)",(now,))
    queued=publisher.enqueue(db,persona_id='p',content='A signal, apparently.',source_type='world',source_event_id='original',source_version='1',
        payload={'world_event_id':event['id'],'evidence':snapshot()},media=['/media/licensed.jpg'],now=now)
    changed=snapshot();changed['sources'][0]['content']='Correction: no signal was recorded.'
    with db._lock,db.conn:db.conn.execute('UPDATE world_events SET snapshot=? WHERE id=?',(json.dumps(changed),event['id']))
    result=publisher.publish_one(db,queued['id'],now=now)
    assert not result['published'] and result['reason']=='source_evidence_changed'
    assert publisher.get(db,queued['id'])['status']=='cancelled'
    assert world_events.get_event(db,event['id'])['revision']==1


def test_operator_can_change_defaults_within_bounded_ranges(db):
    assert publisher.configure(db,{'posts_per_local_day':5,'minimum_gap_hours':1.5})['posts_per_local_day']==5
    changed=world_collection.configure(db,{'rounds_per_day':8,'new_events_per_day':80})
    assert changed['rounds_per_day']==8 and changed['new_events_per_day']==80
    assert content_budget.settings(db)=={'llm_limit':300,'search_limit':30}


@pytest.mark.parametrize('risk',['source_missing','conflict','high_risk'])
def test_current_source_risk_blocks_previously_approved_cached_draft(db,risk):
    now='2026-11-15T02:00:00Z'
    event=world_events.save_event(db,dict(title='Reported science result',description='The instrument observed a signal.',tags=['science'],timezone='UTC'))
    with db._lock,db.conn:
        db.conn.execute('UPDATE world_events SET snapshot=? WHERE id=?',(json.dumps(snapshot()),event['id']))
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('m','fixture','/media/licensed.jpg','Signal','[]','CC-BY','Author','https://example.org/photo',?)",(now,))
    queued=publisher.enqueue(db,persona_id='p',content='A signal, apparently.',source_type='world',source_event_id='original',source_version='1',
        payload={'world_event_id':event['id'],'evidence':snapshot()},media=['/media/licensed.jpg'],now=now)
    with db._lock,db.conn:db.conn.execute('UPDATE world_events SET risk_state=? WHERE id=?',(risk,event['id']))
    result=publisher.publish_one(db,queued['id'],now=now)
    assert not result['published'] and result['reason']=='review_required:'+risk
    assert publisher.get(db,queued['id'])['status']=='review'
    publisher.action(db,queued['id'],'approve',now=now)
    result=publisher.publish_one(db,queued['id'],now=now)
    if risk=='source_missing':
        assert not result['published']
        with db._lock,db.conn:db.conn.execute("UPDATE world_events SET risk_state='normal' WHERE id=?",(event['id'],))
        publisher.action(db,queued['id'],'approve',now=now)
        assert publisher.publish_one(db,queued['id'],now=now)['published']
    else:
        assert result['published']  # explicit review of this current risk state
