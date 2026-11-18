import asyncio
import json
from datetime import date
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.admin import workshop
from app.admin.api.personas import router
from app.v2.db import DB
from app.v3.schema import ensure_schema


@pytest.fixture
def db(tmp_path):
    database=DB(str(tmp_path/'identity.db'));database.init();ensure_schema(database,seed=False)
    yield database
    database.close()


IDENTITY={'nickname':'Mina','occupation':'English teacher','country':'Japan','city':'Osaka',
          'timezone':'UTC','birthday':'1997-06-12','language':'en','gender':'female','avatar_seed':'mina-osaka'}


def test_blank_draft_accepts_raw_json_identity_without_saving_or_exposing_private_fields(db):
    draft=workshop.create(db)
    class Model:
        async def complete_json(self,messages,**kwargs):
            public=json.loads(messages[1]['content'])
            assert public['fixed_fields']=={'nickname':'Paul'}
            assert public['today']==date.today().isoformat()
            assert 'private' not in json.dumps(public)
            return json.dumps({**IDENTITY,'nickname':'Wrong name','secret':'must not return','voice_id':'must not return'})
    app=FastAPI();app.include_router(router,prefix='/api/admin')
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Model()))
    response=TestClient(app).post(f"/api/admin/workshop/drafts/{draft['id']}/suggest-identity",
                                json={'nickname':'Paul','fact_sheet':{'private':'hidden'},'secret':'private'})
    assert response.status_code==200,response.text
    result=response.json()['suggestion']
    assert result['nickname']=='Paul' and result['timezone']=='Asia/Tokyo'
    assert set(result)==set(IDENTITY)
    assert 'must not return' not in json.dumps(result)
    after=workshop.get(db,draft['id'])
    assert after['payload']=={} and after['revision']==draft['revision'] and after['step']==1


def test_preserves_human_fields_and_derives_city_timezone(db):
    draft=workshop.create(db)
    class Model:
        async def complete_json(self,*args,**kwargs):return json.dumps(IDENTITY)
    fixed={'nickname':'My name','city':'Sydney','country':'Australia','language':'de','gender':'male','birthday':'1995-03-04'}
    result=asyncio.run(workshop.suggest_identity(db,draft['id'],Model(),fixed))
    assert all(result[key]==value for key,value in fixed.items())
    assert result['timezone']=='Australia/Sydney'


@pytest.mark.parametrize('patch',[{'birthday':'2099-01-01'},{'birthday':'not-a-date'},{'gender':'invalid'},{'language':'not-a-language'},
                                   {'nickname':[]},{'city':''},{'occupation':''},{'timezone':'Mars/Invalid','city':'Unknown town'}])
def test_malformed_identity_never_enters_form_or_saved_draft(db,patch):
    draft=workshop.create(db)
    class Model:
        async def complete_json(self,*args,**kwargs):return json.dumps({**IDENTITY,**patch})
    with pytest.raises(ValueError,match='identity_suggestion_invalid'):
        asyncio.run(workshop.suggest_identity(db,draft['id'],Model()))
    assert workshop.get(db,draft['id'])['payload']=={}


def test_complete_form_and_unavailable_model_do_not_invent_success(db):
    draft=workshop.create(db)
    class Never:
        async def complete_json(self,*args,**kwargs):raise AssertionError('must not request model')
    result=asyncio.run(workshop.suggest_identity(db,draft['id'],Never(),{**IDENTITY,'timezone':'Asia/Tokyo'}))
    assert result=={**IDENTITY,'timezone':'Asia/Tokyo'}
    with pytest.raises(ValueError,match='suggestion_unavailable'):
        asyncio.run(workshop.suggest_identity(db,draft['id'],None))


def test_late_identity_suggestion_rejects_deleted_or_edited_draft(db):
    draft=workshop.create(db)
    class Model:
        async def complete_json(self,*args,**kwargs):
            workshop.delete_draft(db,draft['id'],draft['revision'])
            return json.dumps(IDENTITY)
    with pytest.raises(ValueError,match='draft_not_found'):
        asyncio.run(workshop.suggest_identity(db,draft['id'],Model()))

def test_can_fill_again_after_clearing_one_field_and_keeps_all_other_values(db):
    draft=workshop.create(db)
    calls=[]
    class Model:
        async def complete_json(self,messages,**kwargs):
            calls.append(json.loads(messages[1]['content'])['fixed_fields'])
            return json.dumps({**IDENTITY,'occupation':'Architect'})
    initial={**IDENTITY,'nickname':'Human name','occupation':''}
    result=asyncio.run(workshop.suggest_identity(db,draft['id'],Model(),initial))
    assert result['nickname']=='Human name' and result['occupation']=='Architect'
    again=asyncio.run(workshop.suggest_identity(db,draft['id'],Model(),result))
    assert again==result and len(calls)==1
