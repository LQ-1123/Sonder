from datetime import datetime, timedelta, timezone
import asyncio
import sqlite3

import pytest
from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import sleep_chat


@pytest.fixture
def relationship(tmp_path):
    db = DB(str(tmp_path/'sleep.db')); db.init(); ensure_schema(db, seed=False)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,timezone,status) VALUES('p','P','UTC','active')")
    friend = db.create_friend({'name':'P','persona_id':'p'})
    yield db, friend
    db.close()


def test_wake_is_scoped_idle_and_capped(relationship):
    db, friend = relationship
    now = datetime(2026,11,15,23,50,tzinfo=timezone.utc)
    sleeping = sleep_chat.status(db, friend, now=now)
    assert sleeping['state'] == 'waiting_sleep'
    wake = sleep_chat.wake(db, friend, now=now)
    assert wake['state'] == 'awake'
    assert sleep_chat.status(db,friend,now=now+timedelta(minutes=31))['state']=='waiting_sleep'
    for minutes in (20,40,60,80,100,119):
        sleep_chat.touch(db,friend,now=now+timedelta(minutes=minutes))
    assert sleep_chat.status(db,friend,now=now+timedelta(hours=2,seconds=1))['state']=='waiting_sleep'
    another=db.create_friend({'name':'P','persona_id':'p'})
    assert sleep_chat.status(db,another,now=now)['state']=='waiting_sleep'


def test_queue_retries_and_crash_recovery_keep_batch(relationship):
    db, friend = relationship
    sleep_chat.ensure_schema(db)
    msg=db.add_message(friend['id'],'user','hello',client_message_id='same')
    sleep_chat.enqueue(db,friend,msg); sleep_chat.enqueue(db,friend,msg)
    first=sleep_chat.claim(db,friend)
    assert first and first['message_ids']==[msg['id']]
    assert sleep_chat.claim(db,friend) is None
    sleep_chat.release(db,first['id'])
    again=sleep_chat.claim(db,friend)
    assert again['id']==first['id']
    sleep_chat.complete(db,again['id'])
    assert sleep_chat.claim(db,friend) is None


def test_regeneration_preserves_current_and_stable_ids(relationship):
    from app.v3 import daily_schedules as s
    db,_=relationship
    now=datetime(2026,11,15,12,tzinfo=timezone.utc)
    before=s.ensure(db,'p','2026-11-15',now=now)
    current=next(e for e in before['entries'] if datetime.fromisoformat(e['start_at'])<=now<datetime.fromisoformat(e['end_at']))
    after=s.ensure(db,'p','2026-11-15',now=now,replace_future=True)
    assert current in after['entries']
    assert after['revision']==before['revision']+1
    assert len({e['id'] for e in after['entries']})==len(after['entries'])


def test_atomic_media_ingress_and_merged_delivery_retry(tmp_path,monkeypatch):
    from backend.tests.test_chat_idempotency import _client
    client,services,db=_client(tmp_path)
    friend=db.create_friend({'name':'P'})
    monkeypatch.setattr(sleep_chat,'status',lambda *a,**k: {'state':'waiting_sleep','next_wake_at':'2030-01-01T08:00:00+00:00','wake_until':None})
    monkeypatch.setattr(services.media,'save_image',lambda *a:'image.jpg')
    monkeypatch.setattr(services.audio,'decode_upload',lambda *a:{'pcm16':b'pcm','duration_ms':100,'audio_filename':'voice.wav'})
    async def transcribe(*a,**k):return 'voice words',{'backend':'fake'}
    monkeypatch.setattr(services.chat,'_transcribe',transcribe)
    headers={'X-Chat-Protocol':'sleep-v1'}
    for _ in range(2):
        result=client.post(f"/api/v2/chat/{friend['id']}/text",json={'text':'hello','client_message_id':'text-key-1'},headers=headers)
        assert result.status_code==200,result.text
        assert result.json()['state']=='waiting_sleep'
        assert result.json()['friend_messages']==[]
        result=client.post(f"/api/v2/chat/{friend['id']}/voice",files={'audio':('x.wav',b'fake','audio/wav')},data={'client_message_id':'v1'},headers=headers)
        assert result.status_code==200,result.text
        result=client.post(f"/api/v2/chat/{friend['id']}/image",files={'image':('x.jpg',b'fake','image/jpeg')},data={'client_message_id':'i1','text':'a photo'},headers=headers)
        assert result.status_code==200,result.text
    assert db.conn.execute('SELECT COUNT(*) FROM sleep_chat_queue').fetchone()[0]==3
    monkeypatch.setattr(sleep_chat,'status',lambda *a,**k:{'state':'awake'})
    seen=[]
    async def reply(*args,**kwargs):seen.append(args[1]);return 'One merged answer.'
    monkeypatch.setattr(services.chat,'_llm_reply_with_image',reply)
    side_effects=[]
    async def ad(*a,**k):side_effects.append('ad')
    monkeypatch.setattr(services.chat,'_maybe_ad_message',ad)
    async def drain():
        async with services.chat.foreground_turn('local'):
            return await sleep_chat.drain(services.chat,friend)
    replies=asyncio.run(drain())
    assert len(replies)==1
    assert all(word in seen[0] for word in ('hello','voice words','a photo'))
    batch=db.conn.execute('SELECT id FROM sleep_chat_batches').fetchone()[0]
    with db._lock,db.conn:db.conn.execute("UPDATE sleep_chat_batches SET state='pending' WHERE id=?",(batch,))
    again=asyncio.run(drain())
    assert again[0]['id']==replies[0]['id']
    assert len(seen)==1
    assert side_effects==['ad']
    assert db.get_friend(friend['id'])['total_turns']==3
    stored=db.conn.execute('SELECT generation,reply_text FROM sleep_chat_batches').fetchone()
    assert tuple(stored)==('','')
    retried=client.post(f"/api/v2/chat/{friend['id']}/text",json={'text':'hello','client_message_id':'text-key-1'},headers=headers)
    assert retried.status_code==200,retried.text
    assert retried.json()['friend_messages'][0]['id']==replies[0]['id']
    retried=client.post(f"/api/v2/chat/{friend['id']}/voice",files={'audio':('x.wav',b'fake','audio/wav')},data={'client_message_id':'v1'},headers=headers)
    assert retried.status_code==200,retried.text
    assert retried.json()['friend_messages'][0]['id']==replies[0]['id']
    retried=client.post(f"/api/v2/chat/{friend['id']}/image",files={'image':('x.jpg',b'fake','image/jpeg')},data={'client_message_id':'i1','text':'a photo'},headers=headers)
    assert retried.status_code==200,retried.text
    assert retried.json()['friend_messages'][0]['id']==replies[0]['id']
    assert db.conn.execute("SELECT COUNT(*) FROM messages WHERE sender='friend'").fetchone()[0]==1
    assert side_effects==['ad']
    assert len(seen)==1
    for row in db.conn.execute('SELECT message_id FROM sleep_chat_queue'):
        assert sleep_chat.replies_for(db,friend,row[0])[0]['id']==replies[0]['id']
    asyncio.run(services.chat.aclose());db.close()


def test_awake_protocol_uses_original_ads_reviews_and_turn_pipeline(tmp_path,monkeypatch):
    from backend.tests.test_chat_idempotency import _client
    client,services,db=_client(tmp_path)
    friend=db.create_friend({'name':'P'})
    monkeypatch.setattr(sleep_chat,'status',lambda *a,**k:{'state':'awake'})
    calls=[]
    async def ad(*a,**k):calls.append('ad')
    monkeypatch.setattr(services.chat,'_maybe_ad_message',ad)
    result=client.post(f"/api/v2/chat/{friend['id']}/text",json={'text':'hello','client_message_id':'awake-key'},headers={'X-Chat-Protocol':'sleep-v1'})
    assert result.status_code==200,result.text
    assert len(result.json()['friend_messages'])==1
    assert result.json()['total_turns']==1
    assert db.get_friend(friend['id'])['total_turns']==1
    assert calls==['ad']
    assert db.conn.execute('SELECT COUNT(*) FROM sleep_chat_queue').fetchone()[0]==0
    asyncio.run(services.chat.aclose());db.close()


def test_friend_deletion_cascades_wake_queue_and_generation(relationship):
    db,friend=relationship
    sleep_chat.record(db,friend,'private',client_message_id='delete-key')
    batch=sleep_chat.claim(db,friend)
    with db._lock,db.conn:
        db.conn.execute("UPDATE sleep_chat_batches SET generation='private-generation' WHERE id=?",(batch['id'],))
        db.conn.execute("INSERT INTO sleep_chat_wakes(user_id,friend_id,sleep_start,started,touched) VALUES('local',?,'interval',1,1)",(friend['id'],))
    db.delete_friend(friend['id'])
    for table in ('sleep_chat_wakes','sleep_chat_queue','sleep_chat_batches','sleep_insomnia_events'):
        assert db.conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]==0
    with pytest.raises(sqlite3.IntegrityError,match='friend_deleted'):
        with db._lock,db.conn:db.conn.execute("INSERT INTO sleep_chat_wakes(user_id,friend_id,sleep_start,started,touched) VALUES('local',?,'late',1,1)",(friend['id'],))


def test_unlinked_proactive_message_cannot_complete_sleep_batch(tmp_path,monkeypatch):
    from backend.tests.test_chat_idempotency import _client
    _,services,db=_client(tmp_path)
    friend=db.create_friend({'name':'P'})
    msg=sleep_chat.record(db,friend,'real question',client_message_id='question-key')
    proactive=db.add_message(friend['id'],'friend','An unrelated proactive note')
    monkeypatch.setattr(sleep_chat,'status',lambda *a,**k:{'state':'awake'})
    async def reply(*a,**k):return 'Actual batch answer.'
    monkeypatch.setattr(services.chat,'_llm_reply',reply)
    async def check():
        async with services.chat.foreground_turn('local'):return await sleep_chat.drain(services.chat,friend)
    result=asyncio.run(check())
    assert result[0]['id']!=proactive['id']
    assert result[0]['reply_to_message_id']==msg['id']
    asyncio.run(services.chat.aclose());db.close()


def test_schedule_cancellation_after_provider_does_not_persist_fallback(relationship):
    from app.jobs import _job_is_current,JobCancelled
    from app.v3 import daily_schedules as s
    db,_=relationship
    active=True
    class Planner:
        async def complete_json(self,*a,**k):
            nonlocal active
            active=False
            raise JobCancelled('cancelled')
    token=_job_is_current.set(lambda:active)
    try:
        with pytest.raises(JobCancelled):asyncio.run(s.run_due(db,Planner(),now=datetime(2026,11,15,3,tzinfo=timezone.utc)))
    finally:_job_is_current.reset(token)
    assert db.conn.execute('SELECT COUNT(*) FROM role_daily_schedules').fetchone()[0]==0


def test_deletion_fences_queue_and_wake(relationship):
    db,friend=relationship
    sleep_chat.ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES('local','receipt',1)")
    with pytest.raises(sqlite3.IntegrityError,match='account_deleted'):
        sleep_chat.record(db,friend,'late',client_message_id='late')
    assert db.conn.execute('SELECT COUNT(*) FROM sleep_chat_queue').fetchone()[0]==0


def test_flexible_schedule_edit_revision_and_continuity(relationship):
    from app.v3 import daily_schedules as s
    db,_=relationship
    now=datetime(2026,11,15,3,tzinfo=timezone.utc)
    before=s.ensure(db,'p','2026-11-15',now=now)
    entries=before['entries'];entry=entries[2]
    midpoint=datetime.fromisoformat(entry['start_at'])+timedelta(hours=2)
    proposed=entries[:2]+[{**entry,'end_at':midpoint.isoformat()},
        {'kind':'leisure','title':'Public gallery visit','start_at':midpoint.isoformat(),'end_at':entry['end_at']}]+entries[3:]
    after=s.edit(db,'p','2026-11-15',proposed,before['revision'],now=now)
    assert len(after['entries'])==7
    assert after['entries'][0]==before['entries'][0]
    assert any(e['title']=='Public gallery visit' for e in after['entries'])
    with pytest.raises(ValueError,match='changed_retry'):s.edit(db,'p','2026-11-15',proposed,before['revision'],now=now)
    invalid=[dict(e) for e in proposed];invalid[2]['end_at']=invalid[2]['start_at']
    with pytest.raises(ValueError,match='gap_or_overlap'):s.validate_entries({'id':'p','timezone':'UTC'},invalid)


def test_independent_worker_drains_after_natural_wake_without_maintenance(tmp_path,monkeypatch):
    from backend.tests.test_chat_idempotency import _client
    _,services,db=_client(tmp_path)
    friend=db.create_friend({'name':'P'})
    sleep_chat.record(db,friend,'waiting hello',client_message_id='natural-key')
    monkeypatch.setattr(sleep_chat,'status',lambda *a,**k:{'state':'awake'})
    async def reply(*a,**k):return 'A natural wake reply.'
    monkeypatch.setattr(services.chat,'_llm_reply',reply)
    async def check():
        worker=asyncio.create_task(sleep_chat.run_worker(services))
        try:
            for _ in range(200):
                await asyncio.sleep(.01)
                row=db.conn.execute('SELECT state FROM sleep_chat_batches').fetchone()
                if row and row[0]=='done':break
            assert row and row[0]=='done'
            assert db.conn.execute("SELECT COUNT(*) FROM messages WHERE sender='friend'").fetchone()[0]==1
        finally:
            worker.cancel()
            with pytest.raises(asyncio.CancelledError):await worker
            await services.chat.aclose()
    asyncio.run(check());db.close()


@pytest.mark.parametrize('raw',[False,True])
def test_sleep_generation_accepts_flexible_public_timeline(relationship,raw):
    from app.v3 import daily_schedules as s
    db,_=relationship
    class Planner:
        async def complete_json(self,messages,**kwargs):
            import json
            entries=json.loads(messages[1]['content'])['blocks']
            activity=entries[2]
            mid=datetime.fromisoformat(activity['start_at'])+timedelta(hours=2)
            value={'entries':entries[:2]+[{**activity,'end_at':mid.isoformat()},
                {**activity,'title':'Gallery session','start_at':mid.isoformat()}]+entries[3:]}
            return json.dumps(value) if raw else value
    result=asyncio.run(s.run_due(db,Planner(),now=datetime(2026,11,15,3,tzinfo=timezone.utc)))
    assert result['planned']==1
    record=s.read(db,'p','2026-11-15')
    assert len(record['entries'])==7
    assert any(e['title']=='Gallery session' for e in record['entries'])
