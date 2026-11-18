import pytest
from app.admin import workshop,voice_pool
from app.v2.db import DB
from app.v3.schema import ensure_schema

@pytest.fixture
def db(tmp_path,monkeypatch):
    value=DB(str(tmp_path/'voices.db'));value.init();ensure_schema(value,seed=False)
    monkeypatch.setattr(voice_pool,'load_pool',lambda:[{'reference_id':'male-v','name':'Male','gender':'male','language':'en'},
        {'reference_id':'female-v','name':'Female','gender':'female','language':'en'}, {'reference_id':'unknown','name':'Unknown','gender':''}])
    yield value
    value.close()

def draft_at_voice(db,gender='male'):
    draft=workshop.create(db)
    workshop.save_step(db,draft['id'],1,dict(nickname='Role',occupation='Teacher',timezone='Asia/Tokyo',birthday='1997-06-12',language='en',gender=gender))
    workshop.save_step(db,draft['id'],2,dict(bio='Teacher',personality='Patient',interests=['art']))
    return draft['id']

@pytest.mark.parametrize('voice',['female-v','unknown','not-in-library'])
def test_male_role_rejects_female_and_unknown_fish_voice(db,voice):
    did=draft_at_voice(db)
    with pytest.raises(ValueError,match='voice_gender'):
        workshop.save_step(db,did,3,{'fish_voice_id':voice,'speech_dna':{'verbosity':'short'}})

def test_matching_gender_voice_saves_and_activation_rechecks_changed_metadata(db,monkeypatch):
    did=draft_at_voice(db)
    result=workshop.save_step(db,did,3,{'fish_voice_id':'male-v','speech_dna':{'verbosity':'short'}})
    assert result['payload']['fish_voice_id']=='male-v'
    monkeypatch.setattr(voice_pool,'load_pool',lambda:[{'reference_id':'male-v','gender':'female'}])
    with pytest.raises(ValueError,match='voice_gender_mismatch'):workshop.preview(db,did)

def test_edge_fallback_must_also_match_role_gender(db):
    did=draft_at_voice(db)
    with pytest.raises(ValueError,match='voice_gender_mismatch'):
        workshop.save_step(db,did,3,{'voice_id':'en-US-JennyNeural','speech_dna':{'verbosity':'short'}})
    assert workshop.save_step(db,did,3,{'voice_id':'en-US-GuyNeural','speech_dna':{'verbosity':'short'}})['step']==4

def test_changing_saved_gender_clears_both_persisted_voice_choices(db):
    did=draft_at_voice(db)
    workshop.save_step(db,did,3,{'fish_voice_id':'male-v','speech_dna':{'verbosity':'short'}})
    changed=workshop.save_step(db,did,1,{'gender':'female'})
    assert changed['payload'].get('fish_voice_id','')==''
    assert changed['payload'].get('voice_id','')==''
    assert workshop.get(db,did)['payload'].get('fish_voice_id','')==''

def test_remote_catalog_retains_explicit_gender_and_late_gender_tag():
    import httpx
    from app.voice.fish_tts import _catalog_output
    rows=_catalog_output(httpx.Response(200,json={'items':[
        {'id':'one','gender':'male','tags':['warm']},
        {'id':'two','tags':['a','b','c','d','e','f','male']},
    ]}))
    assert rows[0]['gender']=='male'
    assert 'male' in rows[1]['tags']

def test_remote_catalog_endpoint_includes_assignment_counts(db,monkeypatch):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.api.personas import router
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,fish_voice_id) VALUES('p','P','male-v')")
    async def models(**kwargs):return [{'id':'male-v','gender':'male','tags':['warm']}]
    monkeypatch.setattr(voice_pool,'list_all_models',models)
    app=FastAPI();app.include_router(router,prefix='/api/admin');app.state.v2=SimpleNamespace(db=db)
    row=TestClient(app).get('/api/admin/voice-pool/models').json()['models'][0]
    assert row['assigned']==1
