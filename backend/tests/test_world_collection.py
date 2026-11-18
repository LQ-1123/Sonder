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
    world_collection.configure(value,{'collector':'websearch'})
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
    assert world_collection.status(db,now=now)['domain_counts']['science']==1


def test_collection_status_explains_actual_counts_remaining_rounds_and_shortfall(db):
    value=world_collection.status(db,now='2026-11-15T02:00:00Z')
    assert value['shortfall']==20
    assert value['completed_rounds']==0
    assert value['remaining_rounds']==4


async def test_free_news_collects_without_model_or_paid_budget_and_saves_source_images(db,monkeypatch):
    from app.v3 import news_feeds
    world_collection.configure(db,{'collector':'free_news'})
    content_budget.configure(db,{'llm_limit':1,'search_limit':1})
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO content_budget_usage VALUES('2026-11-17','llm',1)")
        db.conn.execute("INSERT INTO content_budget_usage VALUES('2026-11-17','search',1)")
    async def collect(*args,**kwargs):
        evidence=snapshot();evidence['provider']='free_news'
        evidence['items']=[item(title='A real report',published_at='2026-11-17T07:00:00Z',source_images=[{'url':'https://example.org/image.jpg','source_url':'https://example.org/result','license':'unverified'}])]
        return evidence
    monkeypatch.setattr(news_feeds,'collect',collect)
    result=await world_collection.run_manual(db,None,manual_key='free-one',now='2026-11-17T08:00:00Z')
    assert result['new_events']==1 and result['status']=='done'
    event=world_events.list_events(db)[0]
    assert event['snapshot']['provider']=='free_news'
    assert event['source_images'][0]['license']=='unverified'
    assert event['starts_at'] is None and event['media']==[]
    assert event['snapshot']['processing_state']=='source_saved'
    assert content_budget.status(db,now=publisher.utc('2026-11-17T08:00:00Z'))['search_used']==1
    assert not world_collection.status(db,now='2026-11-17T08:00:00Z')['blocked_reason']


def test_undated_news_list_keeps_latest_collected_items_visible(db):
    from app.v3 import news_feeds
    for index in range(202):
        event=world_events.save_event(db,{'title':f'News {index}','description':'Source report','collected_at':f'2026-11-{10+index//24:02}T{index%24:02}:00:00+00:00'})
    latest=world_events.list_events(db)
    assert latest[0]['title']=='News 201'
    assert all(row['title']!='News 0' for row in latest)


async def test_free_news_evidence_can_generate_a_review_draft_without_paid_search(db,monkeypatch):
    from app.websearch import config,service
    from app.v3 import social_writing,quality_engine
    config.save(db,{'enabled':False})
    evidence=snapshot();evidence.update(provider='free_news',fetched_at='2026-11-15T02:00:00+00:00')
    ids=world_collection.ingest(db,[item(risk_state='high_risk')],evidence,now='2026-11-15T02:00:00Z')
    async def forbidden(*args,**kwargs):raise AssertionError('free source evidence must not require paid search')
    async def generate(*args,**kwargs):return quality_engine.GenerationResult('accepted',text='Curious about this reported observation.')
    monkeypatch.setattr(service,'search',forbidden);monkeypatch.setattr(social_writing,'generate_public',generate)
    result=await world_events.run_cycle(db,SimpleNamespace(uses_mock=False),event_ids=ids,persona_ids=['p'],now='2026-11-15T02:01:00Z',force=True)
    assert result['drafts']==1
    row=db.conn.execute('SELECT id,status FROM post_queue').fetchone()
    assert row['status'] in ('review','waiting_media')
    assert not publisher.publish_one(db,row['id'],now='2026-11-15T02:01:00Z')['published']
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('qa','fixture','/media/qa.jpg','Signal','[]','CC0','Author','https://example.org/photo','2026-11-15T02:00:00Z')")
    publisher.edit(db,row['id'],{'media':['/media/qa.jpg']},now='2026-11-15T02:01:00Z')
    assert not publisher.publish_one(db,row['id'],now='2026-11-15T02:01:00Z')['published']
    assert publisher.get(db,row['id'])['status']=='review'


def test_explicit_daily_times_are_validated_sorted_and_have_a_next_run(db):
    policy=world_collection.configure(db,{'schedule_times':['21:15','09:30']})
    assert policy['rounds_per_day']==2
    assert policy['schedule_times']==['09:30','21:15']
    state=world_collection.status(db,now='2026-11-15T00:00:00Z')
    assert state['next_run_at']=='2026-11-15T01:30:00+00:00'
    for value in (['25:00'],['9:30'],['09:30','09:30'],['12:00']*25):
        with pytest.raises(ValueError):world_collection.configure(db,{'schedule_times':value})


async def test_manual_collection_is_independent_of_auto_switch_and_completed_round(db,monkeypatch,tmp_path):
    from app.websearch import service
    from app.v3 import media
    calls=[]
    async def search(*args,**kwargs):calls.append(kwargs['scope']);return snapshot()
    async def image(database,llm,event,directory):
        with database._lock,database.conn:
            database.conn.execute('UPDATE world_events SET media=? WHERE id=?',(json.dumps(['/media/reported.webp']),event['id']))
        return ['/media/reported.webp']
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(media,'resolve_world_media',image)
    world_collection.configure(db,{'enabled':False})
    result=await world_collection.run_due(db,Model(),now='2026-11-15T02:00:00Z',manual_key='manual-one',media_dir=str(tmp_path))
    assert result['new_events']==1 and result['images']==1 and result['reason']==''
    assert world_events.list_events(db)[0]['media']==['/media/reported.webp']
    again=await world_collection.run_due(db,Model(),now='2026-11-15T02:01:00Z',manual_key='manual-one')
    assert again['new_events']==0 and len(calls)==1
    await world_collection.run_due(db,Model(),now='2026-11-15T02:02:00Z',manual_key='manual-two')
    assert len(calls)==2  # a new action can run; event dedup still applies


async def test_scheduled_collection_waits_for_time_and_retries_are_bounded(db,monkeypatch):
    from app.websearch import service
    calls=[]
    async def search(*args,**kwargs):calls.append(1);return {'status':'unavailable','sources':[]}
    monkeypatch.setattr(service,'search',search)
    world_collection.configure(db,{'schedule_times':['09:30','21:15']})
    model=SimpleNamespace(uses_mock=False)
    assert (await world_collection.run_due(db,model,now='2026-11-15T01:00:00Z'))['round'] is None
    for stamp in ('01:30','01:31','02:00','03:00','04:00','05:00'):
        await world_collection.run_due(db,model,now='2026-11-15T'+stamp+':00Z')
    assert len(calls)==3
    state=world_collection.status(db,now='2026-11-15T05:00:00Z')
    assert state['rounds'][0]['status']=='failed'
    assert state['rounds'][0]['reason']=='search_unavailable'
    assert state['next_run_at']=='2026-11-15T13:15:00+00:00'


async def test_exhausted_budget_does_not_repeat_search_or_change_attempts(db,monkeypatch):
    from app.websearch import service
    calls=[]
    async def search(*args,**kwargs):calls.append(1);raise content_budget.BudgetExhausted('search')
    monkeypatch.setattr(service,'search',search)
    model=SimpleNamespace(uses_mock=False)
    await world_collection.run_due(db,model,now='2026-11-15T02:00:00Z')
    for stamp in ('03:00','04:00','05:00'):
        await world_collection.run_due(db,model,now='2026-11-15T'+stamp+':00Z')
    assert len(calls)==1
    assert world_collection.status(db,now='2026-11-15T05:00:00Z')['rounds'][0]['attempts']==1


async def test_image_failure_preserves_collected_event_and_reports_missing_image(db,monkeypatch,tmp_path):
    from app.websearch import service
    from app.v3 import media
    async def search(*args,**kwargs):return snapshot()
    async def image(*args,**kwargs):raise RuntimeError('upstream image failure')
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(media,'resolve_world_media',image)
    result=await world_collection.run_due(db,Model(),now='2026-11-15T02:00:00Z',manual_key='image-failure',media_dir=str(tmp_path))
    assert result['new_events']==1 and result['images']==0 and result['missing_images']==1
    assert result['status']=='done'


async def test_reclaimed_manual_job_is_deferred_until_collection_lease_expires(db,monkeypatch):
    from app.websearch import service
    from app.jobs import DurableJobQueue
    queue=DurableJobQueue(db.conn,lock=db._lock)
    world_collection.ensure(db)
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO world_collection_rounds(day,slot,status,attempts,new_events,updated_at,reason,run_key) VALUES('2026-11-15',-1,'running',1,0,'2026-11-15T02:00:00+00:00','','restart')")
    ident=queue.enqueue('content_generate',{},dedupe_key='restart-manual')
    calls=[]
    async def search(*args,**kwargs):calls.append(1);return snapshot()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search)
    stamp='2026-11-15T02:03:00Z'
    async def handler(_):return await world_collection.run_manual(db,Model(),manual_key='restart',now=stamp)
    await queue.run_one_async({'content_generate':handler},now=publisher.utc(stamp).timestamp())
    assert queue.get(ident)['status']=='retry' and not calls
    assert queue.get(ident)['run_after']==publisher.utc('2026-11-15T02:15:00Z').timestamp()
    stamp='2026-11-15T02:16:00Z'
    await queue.run_one_async({'content_generate':handler},now=publisher.utc(stamp).timestamp())
    assert queue.get(ident)['status']=='done' and queue.get_result(ident)['new_events']==1


async def test_interrupted_image_stage_resumes_saved_events_without_searching_again(db,monkeypatch,tmp_path):
    import asyncio
    from app.websearch import service
    from app.v3 import media
    calls=[]
    async def search(*args,**kwargs):calls.append('search');return snapshot()
    async def image(*args,**kwargs):calls.append('image');raise asyncio.CancelledError()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(media,'resolve_world_media',image)
    with pytest.raises(asyncio.CancelledError):
        await world_collection.run_manual(db,Model(),manual_key='partial',now='2026-11-15T02:00:00Z',media_dir=str(tmp_path))
    state=world_collection.status(db,now='2026-11-15T02:01:00Z')
    assert state['last_run']['new_events']==1
    async def recovered(*args,**kwargs):calls.append('recovered');return ['/media/recovered.webp']
    monkeypatch.setattr(media,'resolve_world_media',recovered)
    result=await world_collection.run_manual(db,Model(),manual_key='partial',now='2026-11-15T02:16:00Z',media_dir=str(tmp_path))
    assert result['new_events']==1 and result['images']==1 and result['missing_images']==0
    assert calls==['search','image','recovered']


async def test_new_manual_action_runs_after_a_completed_automatic_round(db,monkeypatch):
    from app.websearch import service
    calls=[]
    async def search(*args,**kwargs):calls.append(1);return snapshot()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search)
    await world_collection.run_due(db,Model(),now='2026-11-15T02:00:00Z')
    await world_collection.run_manual(db,Model(),manual_key='after-auto',now='2026-11-15T02:01:00Z')
    assert len(calls)==2
    assert len(world_events.list_events(db))==1


async def test_manual_image_recovery_crosses_midnight_and_completed_result_replays(db,monkeypatch,tmp_path):
    import asyncio
    from app.websearch import service
    from app.v3 import media
    calls=[]
    async def search(*args,**kwargs):calls.append('search');return snapshot()
    async def image(*args,**kwargs):raise asyncio.CancelledError()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search);monkeypatch.setattr(media,'resolve_world_media',image)
    with pytest.raises(asyncio.CancelledError):
        await world_collection.run_manual(db,Model(),manual_key='midnight',now='2026-11-15T15:58:00Z',media_dir=str(tmp_path))
    async def recovered(database,llm,event,directory):
        with database._lock,database.conn:database.conn.execute('UPDATE world_events SET media=? WHERE id=?',(json.dumps(['/media/recovered.webp']),event['id']))
        return ['/media/recovered.webp']
    monkeypatch.setattr(media,'resolve_world_media',recovered)
    result=await world_collection.run_manual(db,Model(),manual_key='midnight',now='2026-11-15T16:16:00Z',media_dir=str(tmp_path))
    assert result['new_events']==1 and result['images']==1 and calls==['search']
    replay=await world_collection.run_manual(db,Model(),manual_key='midnight',now='2026-11-15T16:20:00Z',media_dir=str(tmp_path))
    assert replay['new_events']==1 and replay['images']==1 and replay['status']=='done'


async def test_extraction_uses_a_task_specific_output_budget_without_mutating_global_model(db,monkeypatch):
    from app.config import LLMSettings
    from app.websearch import service
    async def search(*args,**kwargs):return snapshot()
    class Model:
        uses_mock=False
        cfg=LLMSettings(base_url='https://api.deepseek.com/v1',model='deepseek-flash',extra_body={'thinking':{'type':'enabled'}})
        async def complete_json(self,*args,**kwargs):
            assert kwargs['max_tokens']>=4500
            return {'events':[item()]}
    monkeypatch.setattr(service,'search',search)
    model=Model()
    result=await world_collection.run_due(db,model,now='2026-11-15T02:00:00Z')
    assert result['new_events']==1
    assert model.cfg.extra_body['thinking']['type']=='enabled'


async def test_exhausted_partial_round_cannot_block_future_automatic_collection(db,monkeypatch):
    from app.websearch import service
    world_collection.ensure(db)
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO world_collection_rounds(day,slot,status,attempts,new_events,updated_at,reason,event_ids) VALUES('2026-11-14',0,'pending',3,1,'2026-11-14T02:00:00Z','cancelled','[\"old-event\"]')")
    calls=[]
    async def search(*args,**kwargs):calls.append(1);return snapshot()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'events':[item()]}
    monkeypatch.setattr(service,'search',search)
    result=await world_collection.run_due(db,Model(),now='2026-11-15T02:00:00Z')
    assert calls and result['new_events']==1
    assert db.conn.execute("SELECT status FROM world_collection_rounds WHERE day='2026-11-14'").fetchone()[0]=='failed'


async def test_daily_post_retry_ignores_old_json_failure_and_keeps_publication_idempotent(db,monkeypatch):
    from app.v3 import quality_engine
    monkeypatch.setenv('SE_MEDIA_ENABLED','0')
    now='2026-11-15T02:00:00Z'
    daily_schedules.ensure(db,'p',now=publisher.utc(now))
    source='decision:post:public_daily_plan:morning:p:2026-11-15:p'
    quality_engine.record_trace(db,quality_engine.GenerationResult('invalid',reason='invalid_json'),source_ref=source,persona_id='p',channel='post')
    class Model:
        uses_mock=False
        def __init__(self):self.calls=0
        async def complete_json(self,messages,**kwargs):
            self.calls+=1
            if self.calls%2:
                return json.dumps({'decision':'publish','intent':'share the current plan','candidates':[
                    {'content':'A reading break before lunch.','proposed_facts':[],'used_fact_ids':[]},
                    {'content':'Making a little time for a book.','proposed_facts':[],'used_fact_ids':[]}]})
            return json.dumps({'decision':'accept','candidate_index':0,'issues':[]})
    model=Model()
    result=await life_posts.run_morning(db,model,now=now,persona_ids=['p'],force=True)
    assert result['drafts']==1 and model.calls==2
    assert result['items'][0]['status']=='queued'
    again=await life_posts.run_morning(db,model,now=now,persona_ids=['p'],force=True)
    assert again['drafts']==0 and model.calls==2
    assert db.conn.execute("SELECT COUNT(*) FROM post_queue WHERE source_type='life'").fetchone()[0]==1


@pytest.mark.parametrize('status,reason',[('declined','chooses_not_to_share'),('invalid','wrong_language')])
async def test_daily_post_retry_preserves_real_content_decisions(db,monkeypatch,status,reason):
    from app.v3 import quality_engine,social_writing
    source='decision:post:public_daily_plan:day:p'
    quality_engine.record_trace(db,quality_engine.GenerationResult(status,reason=reason),source_ref=source,persona_id='p',channel='post')
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):raise AssertionError('a genuine content decision must stay terminal')
    result=await social_writing.generate_public(db,Model(),{'id':'p','language':'en'},trigger={'kind':'public_daily_plan','id':'day'})
    assert result.status==status and result.reason==reason


@pytest.mark.parametrize('decline',[True,False])
async def test_json_failure_retry_caches_the_new_genuine_content_decision(db,decline):
    from app.v3 import quality_engine,social_writing
    source='decision:post:public_daily_plan:day:p'
    quality_engine.record_trace(db,quality_engine.GenerationResult('invalid',reason='invalid_json'),source_ref=source,persona_id='p',channel='post')
    class Model:
        uses_mock=False
        calls=0
        async def complete_json(self,*args,**kwargs):
            self.calls+=1
            return json.dumps({'decision':'skip','reason':'nothing_new'} if decline else {'decision':'publish','candidates':[]})
    model=Model()
    for _ in range(2):
        result=await social_writing.generate_public(db,model,{'id':'p','language':'en'},trigger={'kind':'public_daily_plan','id':'day'})
        assert result.reason==('nothing_new' if decline else 'invalid_candidates')
    assert model.calls==1


@pytest.mark.asyncio
async def test_manual_life_batch_drafts_before_release_and_explains_role_skips(db,monkeypatch):
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    now='2026-11-15T02:00:00Z'
    async def generate(*args,**kwargs):return GenerationResult('accepted',text='Time for a quiet hour with a book.')
    monkeypatch.setattr(social_writing,'generate_public',generate)
    absent=await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now,persona_ids=['p'],force=True)
    assert absent['items']==[{'persona_id':'p','status':'skipped','reason':'schedule_unavailable'}]
    daily_schedules.ensure(db,'p',now=publisher.utc(now))
    result=await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now,persona_ids=['p'],force=True)
    assert result['drafts']==1 and result['posts']==0
    assert result['items'][0]['status']=='queued'
    assert db.conn.execute('SELECT COUNT(*) FROM persona_posts').fetchone()[0]==0


@pytest.mark.asyncio
async def test_life_generation_cancel_after_model_return_does_not_enqueue(db,monkeypatch):
    from app.v3 import social_writing
    from app.v3.quality_engine import GenerationResult
    from app import jobs
    now=publisher.utc('2026-11-15T02:00:00Z')
    daily_schedules.ensure(db,'p',now=now)
    state={'active':True}
    async def generate(*args,**kwargs):
        state['active']=False
        return GenerationResult('accepted',text='Time for a quiet book.')
    monkeypatch.setattr(social_writing,'generate_public',generate)
    token=jobs._job_is_current.set(lambda:state['active'])
    try:
        with pytest.raises(jobs.JobCancelled):await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now,persona_ids=['p'],force=True)
    finally:jobs._job_is_current.reset(token)
    assert db.conn.execute('SELECT COUNT(*) FROM post_queue').fetchone()[0]==0


@pytest.mark.asyncio
async def test_manual_life_optional_image_is_attached_without_blocking_text_fallback(db,monkeypatch,tmp_path):
    monkeypatch.setenv('SE_MEDIA_ENABLED','1')
    from app.v3 import social_writing,media
    from app.v3.quality_engine import GenerationResult
    now=publisher.utc('2026-11-15T02:00:00Z');daily_schedules.ensure(db,'p',now=now)
    async def generate(*args,**kwargs):return GenerationResult('accepted',text='A quiet morning with a book.')
    calls=[]
    async def image(*args):calls.append(args[2]['id']);return ['/media/stock.webp'],{'kind':'stock_photo','experience':'shared_source_not_personal_experience'}
    monkeypatch.setattr(social_writing,'generate_public',generate);monkeypatch.setattr(media,'resolve_life_media',image)
    result=await life_posts.run_morning(db,SimpleNamespace(uses_mock=False),now=now,persona_ids=['p'],force=True,media_dir=str(tmp_path))
    assert calls==['p'] and result['drafts']==1
    row=publisher.get(db,db.conn.execute('SELECT id FROM post_queue').fetchone()[0])
    assert row['media']==['/media/stock.webp'] and row['payload']['source_ref']['experience']=='shared_source_not_personal_experience'


@pytest.mark.asyncio
async def test_discovery_parses_real_llm_raw_json_contract(db,monkeypatch):
    from app.websearch import service
    async def search(*args,**kwargs):return snapshot()
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return json.dumps({'events':[item()]})
    monkeypatch.setattr(service,'search',search)
    result=await world_collection.run_due(db,Model(),now='2026-11-15T02:00:00Z',force=True)
    assert result['new_events']==1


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
