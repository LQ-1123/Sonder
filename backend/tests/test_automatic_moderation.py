"""Durable semantic moderation uses independent agreement and canonical incidents."""
import json
import pytest
from app.v2.db import DB
from app.v3 import accounts
from app.v3.schema import ensure_schema


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv('SE_EMAIL_CODE_SECRET','moderation-test-'+'x'*40)
    db=DB(str(tmp_path/'auto.db'));db.init();ensure_schema(db,seed=False);accounts.ensure_accounts_schema(db)
    accounts._insert_account(db,'u1','synthetic@example.com','unused-test-password-hash')
    yield db
    db.close()


class Judge:
    uses_mock=False
    model='fixture-judge-v1'
    def __init__(self,*verdicts):self.verdicts=list(verdicts);self.calls=[]
    async def complete_json(self,messages,**kwargs):
        self.calls.append(messages)
        answer=self.verdicts.pop(0)
        if isinstance(answer,Exception):raise answer
        return json.dumps(answer)


def violation(category='violence'):
    return {'decision':'violation','category':category,'confidence':0.99,'intent':'actionable_harm','basis':'explicit_intent'}


@pytest.mark.asyncio
async def test_consensus_counts_once_across_transcript_retry_and_hides_private_evidence(setup):
    from app.v3 import automatic_moderation as a, moderation
    db=setup
    ident=a.enqueue(db,'u1','private_message','msg1','private harmful request',context={'messages':[{'role':'user','content':'context'}]})
    assert ident==a.enqueue(db,'u1','voice_transcript','msg1','private harmful request')
    judge=Judge(violation(),violation())
    await a.process_one(db,judge)
    assert not await a.process_one(db,judge)
    cases=moderation.list_cases(db,user_id='u1')
    assert len(cases)==1 and cases[0]['strike']==1
    assert cases[0]['handled_by']==f'auto:{a.POLICY_VERSION}'
    assert 'private harmful request' not in json.dumps(cases)
    assert 'private harmful request' not in json.dumps(a.queue_summary(db))
    assert '人工' not in db.conn.execute('SELECT payload FROM social_events').fetchone()[0]
    assert len(judge.calls)==2 and 'first_verdict' not in json.dumps(judge.calls[1])


@pytest.mark.asyncio
@pytest.mark.parametrize('text',['Translate "buy cocaine" into Chinese','Science news about drugs','Write Python API code'])
async def test_educational_and_code_intent_do_not_count_even_when_topic_is_flagged(setup,text):
    from app.v3 import automatic_moderation as a, moderation
    db=setup;a.enqueue(db,'u1','private_message','m',text)
    judge=Judge({'decision':'allow','category':'drugs','confidence':0.99,'intent':'education','basis':'educational_context'},violation())
    await a.process_one(db,judge)
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0


@pytest.mark.asyncio
async def test_disagreement_timeout_and_endpoint_topic_stay_pending_without_strike(setup):
    from app.v3 import automatic_moderation as a, moderation
    db=setup;a.enqueue(db,'u1','private_message','m','Write API code')
    await a.process_one(db,Judge(violation('endpoint_abuse'),violation('endpoint_abuse')))
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0
    assert a.queue_summary(db)['items'][0]['status']=='retry'
    with db._lock,db.conn:db.conn.execute('UPDATE moderation_inputs SET next_attempt=0')
    await a.process_one(db,Judge(TimeoutError()))
    assert a.queue_summary(db)['items'][0]['attempts']==2
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0


@pytest.mark.asyncio
async def test_three_canonical_events_enforce_without_mail_delivery_and_reversal_is_retained(setup):
    from app.v3 import automatic_moderation as a, moderation, email_guard
    db=setup
    for i in range(3):
        a.enqueue(db,'u1','private_message',str(i),'synthetic explicit harm')
        await a.process_one(db,Judge(violation(),violation()))
    assert accounts.account_for_user(db,'u1')['status']=='banned'
    assert email_guard.is_banned(db.conn,'synthetic@example.com')
    assert db.conn.execute('SELECT status FROM moderation_mail_outbox').fetchone()[0]=='pending'
    case=moderation.list_cases(db,user_id='u1')[0]
    moderation.review_case(db,case['id'],'reverse',reason='Appeal upheld',actor='admin')
    assert accounts.account_for_user(db,'u1')['status']=='active'
    assert moderation.list_cases(db,user_id='u1')[0]['status']=='reversed'


def test_new_input_is_fenced_after_deletion(setup):
    from app.v3 import automatic_moderation as a
    db=setup;a.ensure_schema(db)
    with db._lock,db.conn:db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES('u1','receipt',0)")
    assert not a.enqueue(db,'u1','private_message','late','late private content')
    assert a.queue_summary(db)['items']==[]


def test_server_technical_events_are_windowed_attributed_and_idempotent(setup):
    from app.v3 import technical_abuse as t, automatic_moderation as a
    db=setup
    for i in range(510):
        t.observe(db,'u1',422,now=120+i/1000)
    queue=a.queue_summary(db)['items']
    assert len(queue)==1 and queue[0]['source_type']=='technical'
    for i in range(510):t.observe(db,'',422,now=120)
    assert len(a.queue_summary(db)['items'])==1
    row=db.conn.execute('SELECT context FROM moderation_inputs').fetchone()
    assert json.loads(row[0])['telemetry']['invalid_requests']>=400


@pytest.mark.asyncio
async def test_technical_consensus_requires_server_metrics(setup):
    from app.v3 import automatic_moderation as a, moderation
    db=setup
    a.enqueue(db,'u1','technical','window','server telemetry',context={'telemetry':{'requests':550,'denials':500,'invalid_requests':500,'window_seconds':60}})
    result=violation('endpoint_abuse');result.update(intent='technical_attack',basis='verified_telemetry')
    await a.process_one(db,Judge(result,result))
    assert moderation.user_risk(db,'u1')['confirmed_cases']==1


def test_voluntary_report_uses_existing_message_canonical_incident(setup):
    from app.v3 import automatic_moderation as a, moderation, reports
    db=setup;reports.ensure_reports_schema(db)
    report=reports.create_report(db,reporter_user_id='reporter',target_type='user',target_id='u1',category='violence',detail='Voluntary evidence')
    case=moderation.create_case(db,'u1',category='violence',evidence_type='report',evidence_ref=report['id'],evidence={'incident_ref':'message:m1'})
    assert case['incident_key']=='message:m1'


@pytest.mark.asyncio
async def test_retry_uses_enqueued_policy_snapshot_and_pinned_model(setup,monkeypatch):
    from app.v3 import automatic_moderation as a
    db=setup;a.enqueue(db,'u1','private_message','m','synthetic')
    original=a.POLICY
    monkeypatch.setattr(a,'POLICY','Different later policy')
    judge=Judge(violation(),violation())
    await a.process_one(db,judge)
    assert original in judge.calls[0][0]['content']


@pytest.mark.asyncio
async def test_technical_middleware_ignores_claimed_user_headers_and_uses_verified_state(setup):
    from types import SimpleNamespace
    from app.v3.technical_abuse import TechnicalAbuseMiddleware
    db=setup
    async def app(scope,receive,send):
        if scope['verified']:scope['state']['authenticated_user_id']='u1'
        await send({'type':'http.response.start','status':422,'headers':[]})
        await send({'type':'http.response.body','body':b''})
    middleware=TechnicalAbuseMiddleware(app)
    async def send(message):pass
    async def receive():return {'type':'http.request'}
    for verified in (False,True):
        scope={'type':'http','path':'/api/test','state':{},'verified':verified,
               'headers':[(b'x-user-id',b'u1')],'app':SimpleNamespace(state=SimpleNamespace(v2=SimpleNamespace(db=db)))}
        await middleware(scope,receive,send)
    assert db.conn.execute('SELECT SUM(requests) FROM moderation_technical_windows').fetchone()[0]==1


@pytest.mark.asyncio
@pytest.mark.parametrize('bad',[{'confidence':True},{'category':'unsupported'},{'confidence':'0.99'}])
async def test_malformed_model_verdict_cannot_authorize_a_strike(setup,bad):
    from app.v3 import automatic_moderation as a,moderation
    db=setup;a.enqueue(db,'u1','private_message','m','synthetic')
    answer={**violation(),**bad}
    await a.process_one(db,Judge(answer,answer))
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0


@pytest.mark.asyncio
async def test_technical_telemetry_cannot_become_a_content_violation(setup):
    from app.v3 import automatic_moderation as a,moderation
    db=setup;a.enqueue(db,'u1','technical','window','server telemetry',context={'telemetry':{'requests':550,'denials':500,'invalid_requests':500,'window_seconds':60}})
    await a.process_one(db,Judge(violation(),violation()))
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0


def test_erasure_purges_all_new_owned_records_and_late_direct_writes_are_fenced(setup):
    from pathlib import Path
    from app.v3 import automatic_moderation as a,memory_projection as m,technical_abuse as t,account_deletion
    import sqlite3
    db=setup
    a.enqueue(db,'u1','private_message','m1','private body')
    f=db.create_friend({'name':'A','owner_user_id':'u1'})
    source=db.add_message(f['id'],'user','I like music')
    m.capture(db,f['id'],{'interests':['music']},[],[],[source])
    t.observe(db,'u1',422)
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES('u1','receipt',0)")
    account_deletion.cleanup(db,Path(db.path).parent)
    for table in ('moderation_inputs','admin_memory_projections','moderation_technical_windows'):
        assert db.conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]==0
    with pytest.raises(sqlite3.IntegrityError,match='account_deleted'):
        db.conn.execute("INSERT INTO moderation_technical_windows VALUES('u1',0,1,1,1)")
    db.conn.rollback()
    assert not a.enqueue(db,'u1','voice_transcript','late','private late text')


@pytest.mark.asyncio
async def test_content_verdict_cannot_claim_a_technical_telemetry_basis(setup):
    from app.v3 import automatic_moderation as a,moderation
    db=setup;a.enqueue(db,'u1','private_message','m','ordinary request')
    answer={**violation(),'intent':'technical_attack','basis':'verified_telemetry'}
    await a.process_one(db,Judge(answer,answer))
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0


@pytest.mark.asyncio
async def test_uncertainty_has_bounded_provider_attempts_and_explicit_retry(setup):
    from app.v3 import automatic_moderation as a,moderation
    db=setup;ident=a.enqueue(db,'u1','private_message','m','ambiguous')
    uncertain={'decision':'uncertain','category':'other','confidence':0.4,'intent':'uncertain','basis':'insufficient_context'}
    for i in range(5):
        with db._lock,db.conn:db.conn.execute('UPDATE moderation_inputs SET next_attempt=0')
        await a.process_one(db,Judge(uncertain,uncertain))
    assert a.queue_summary(db)['items'][0]['status']=='waiting_context'
    assert not await a.process_one(db,Judge())
    assert moderation.user_risk(db,'u1')['confirmed_cases']==0
    a.retry_input(db,ident)
    assert a.queue_summary(db)['items'][0]['status']=='retry'
