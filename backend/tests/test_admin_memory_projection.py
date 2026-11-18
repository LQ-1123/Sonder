"""Admin projections must never inherit account-wide or legacy private facts."""
import json
import pytest
from app.v2.db import DB


@pytest.fixture
def db(tmp_path):
    db = DB(str(tmp_path / 'projection.db')); db.init()
    yield db
    db.close()


def test_projection_only_new_grounded_friend_categories_and_never_raw_text(db):
    from app.v3 import memory_projection as m
    friend = db.create_friend({'name':'A','owner_user_id':'u1'})
    other = db.create_friend({'name':'B','owner_user_id':'u1','shared_episodes':['Legacy secret diagnosis']})
    db.update_profile(user_id='u1', fact_sheet={'interests':['Private diagnosis at 123 Main Street']})
    assert m.for_user(db,'u1') == []
    source=db.add_message(friend['id'],'user','I like music and struggle with past tense. My exam is Friday.')
    m.capture(db, friend['id'], {'interests':['I love music. Email private@example.com'],
               'language_profile':{'weaknesses':['past tense']}},
              ['I discussed music with Alice at 123 Main Street'],
              [{'event':'exam on Friday at secret school'}],
              [source])
    items = m.for_user(db,'u1')
    encoded = json.dumps(items)
    assert len(items) == 1 and items[0]['friend_id'] == friend['id']
    assert items[0]['interests'] == ['音乐']
    assert items[0]['learning'] == ['时态练习']
    assert items[0]['follow_up'] == ['学习进展']
    assert all(value not in encoded for value in ['Alice','Main','Friday','private@','diagnosis','secret'])
    assert m.for_user(db,'u2') == []


def test_projection_requires_persisted_source_of_this_friend(db):
    from app.v3 import memory_projection as m
    friend=db.create_friend({'name':'A','owner_user_id':'u1'})
    m.capture(db,friend['id'],{'interests':['music']},[],[],
              [{'id':'invented','sender':'user','transcript':'music'}])
    assert m.for_user(db,'u1')==[]
    source=db.add_message(friend['id'],'user','ordinary unrelated greeting')
    m.capture(db,friend['id'],{'interests':['music']},[],[],[{**source,'transcript':'music'}])
    assert m.for_user(db,'u1')==[]


def test_projection_rejects_foreign_message_provenance_and_is_deletion_fenced(db):
    from app.v3 import memory_projection as m, account_deletion
    f = db.create_friend({'name':'A','owner_user_id':'u1'})
    m.capture(db, f['id'], {'interests':['music']}, [], [],
              [{'id':'m','friend_id':'different','sender':'user','transcript':'music'}])
    assert m.for_user(db,'u1') == []
    m.ensure_schema(db)
    with db._lock, db.conn:
        db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES('u1','receipt',0)")
    m.capture(db,f['id'],{'interests':['music']},[],[],[{'id':'m','sender':'user','transcript':'music'}])
    assert m.for_user(db,'u1') == []


@pytest.mark.asyncio
async def test_admin_projection_access_is_audited_even_for_empty_legacy(db):
    from types import SimpleNamespace
    from app.admin.api.users import user_memory
    request=SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(v2=SimpleNamespace(db=db))),
                            client=SimpleNamespace(host='127.0.0.1'))
    result=await user_memory(request,'u1')
    assert result['items']==[]
    assert db.conn.execute("SELECT action,target FROM admin_audit").fetchone()[:]==('users.memory-projection.read','u1')


@pytest.mark.asyncio
async def test_memory_engine_writes_new_friend_projection_without_global_fact_leak(db):
    from app.v2.memory import MemoryManager
    from app.v3 import memory_projection as m
    from app.v3.identity import set_current_user,reset_current_user
    token=set_current_user('u1')
    class Extractor:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):
            return json.dumps({'fact_sheet':{'interests':['music','hiking']},'shared_episodes':['Discussed music']})
    try:
        f=db.create_friend({'name':'A'})
        db.update_profile(fact_sheet={'profile':{'city':'Private City'},'interests':['hiking']})
        db.add_message(f['id'],'user','I like music')
        await MemoryManager(db,Extractor()).after_turn(f)
        projection=m.for_user(db,'u1')
        assert projection[0]['interests']==['音乐']
        assert 'Private City' not in json.dumps(projection)
    finally:reset_current_user(token)


def test_user_clear_prevents_inflight_old_extraction_from_resurrecting_projection(db):
    from app.v3 import memory_projection as m
    friend=db.create_friend({'name':'A','owner_user_id':'u1'})
    old=db.add_message(friend['id'],'user','I like music')
    m.capture(db,friend['id'],{'interests':['music']},[],[],[old])
    m.clear_friend(db,friend['id'])
    m.capture(db,friend['id'],{'interests':['music']},[],[],[old])
    assert m.for_user(db,'u1')==[]
    new=db.add_message(friend['id'],'user','I enjoy reading')
    m.capture(db,friend['id'],{'interests':['music','reading']},[],[],[old,new])
    assert m.for_user(db,'u1')[0]['interests']==['阅读']
    m.clear_user(db,'u1')
    assert m.for_user(db,'u1')==[]
