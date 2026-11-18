import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.admin import workshop
from app.admin.api.personas import router
from app.v2.db import DB
from app.v3 import content_budget,lexicon
from app.v3.schema import ensure_schema


@pytest.fixture
def db(tmp_path,monkeypatch):
    folder=tmp_path/'lexicons';folder.mkdir()
    monkeypatch.setattr(lexicon,'lexicon_dir',lambda:str(folder))
    from app.v3 import speech_dna
    (folder/'dna.json').write_text(json.dumps({'version':1,'fields':{
        key:{'default':speech_dna.DEFAULT_DNA[key],'values':{value:{'enabled':True} for value in values}}
        for key,values in speech_dna.DNA_ENUMS.items()}}),encoding='utf-8')
    value=DB(str(tmp_path/'speech-profile.db'));value.init();ensure_schema(value,seed=False)
    yield value
    value.close()


def draft(db):
    value=workshop.create(db)
    workshop.save_step(db,value['id'],1,dict(nickname='Lucia',occupation='Museum curator',country='Italy',city='Rome',timezone='Europe/Rome',birthday='1995-06-12',language='it',gender='female'))
    return workshop.save_step(db,value['id'],2,dict(bio='Curates small exhibitions and collects handwritten notes.',personality='Reserved, precise, quietly playful.',interests=['art','history']))


class Model:
    uses_mock=False
    def __init__(self):self.inputs=[]
    async def complete_json(self,messages,**kwargs):
        value=json.loads(messages[1]['content']);self.inputs.append(value)
        assert kwargs['max_tokens']>=3000
        return json.dumps({'speech_dna':{key:options[0] for key,options in value['dimensions'].items()},
            'summary':'表达克制、用词准确，偶尔带一点轻巧幽默。',
            'reasons':{key:'根据简介中的工作方式与内敛个性推断。' for key in value['dimensions']}})


async def test_speech_profile_uses_unsaved_public_persona_and_returns_all_dimensions_without_writes(db):
    from app.admin import speech_profile
    value=draft(db);model=Model();before=workshop.get(db,value['id'])
    result=await speech_profile.suggest(db,value['id'],model,{
        'personality':'Calm and precise, with dry humor.','bio':'Writes exhibition labels and reads poetry.',
        'speech_dna':{'verbosity':'short','signature_phrases':['private optional phrase'],'note':'private note'},
        'fact_sheet':{'private':'hidden'},'messages':['secret'],'voice_id':'must-not-enter-model'})
    assert model.inputs[0]['persona']['personality']=='Calm and precise, with dry humor.'
    assert 'secret' not in json.dumps(model.inputs) and 'private' not in json.dumps(model.inputs)
    assert 'voice_id' not in model.inputs[0]['persona']
    assert set(result['speech_dna'])==set(model.inputs[0]['dimensions'])
    assert len(result['speech_dna'])==13 and result['summary']
    assert workshop.get(db,value['id'])==before
    assert db.conn.execute('SELECT COUNT(*) FROM personas').fetchone()[0]==0


@pytest.mark.parametrize('patch',['missing','wrong-value','malformed','wrong-type','missing-reason'])
async def test_speech_profile_rejects_incomplete_or_invalid_model_output(db,patch):
    from app.admin import speech_profile
    value=draft(db)
    class Bad(Model):
        async def complete_json(self,*args,**kwargs):
            data=json.loads(await super().complete_json(*args,**kwargs))
            if patch=='missing':data['speech_dna'].pop(next(iter(data['speech_dna'])))
            if patch=='wrong-value':data['speech_dna']['verbosity']='unknown-enum'
            if patch=='malformed':return 'not-json'
            if patch=='wrong-type':data['speech_dna']['verbosity']=.85
            if patch=='missing-reason':data['reasons'].pop(next(iter(data['reasons'])))
            return data
    with pytest.raises(ValueError,match='speech_profile_invalid'):await speech_profile.suggest(db,value['id'],Bad())
    assert workshop.get(db,value['id'])['revision']==value['revision']


async def test_late_speech_profile_cannot_apply_to_changed_draft_or_new_lexicon(db,monkeypatch):
    from app.admin import speech_profile
    value=draft(db)
    class Edited(Model):
        async def complete_json(self,*args,**kwargs):
            raw=await super().complete_json(*args,**kwargs)
            workshop.save_step(db,value['id'],2,{'bio':'New public biography'})
            return raw
    with pytest.raises(ValueError,match='draft_changed_retry'):await speech_profile.suggest(db,value['id'],Edited())
    original=lexicon.load
    class ChangedLexicon(Model):
        async def complete_json(self,*args,**kwargs):
            raw=await super().complete_json(*args,**kwargs)
            def load(name,**kwargs):
                data=__import__('copy').deepcopy(original(name,**kwargs))
                if name=='dna':data['fields']['verbosity']['values'].pop(next(iter(data['fields']['verbosity']['values'])))
                return data
            monkeypatch.setattr(lexicon,'load',load)
            return raw
    with pytest.raises(ValueError,match='speech_profile_options_changed'):await speech_profile.suggest(db,value['id'],ChangedLexicon())


def test_speech_profile_endpoint_returns_suggestion_without_saving_or_leaking_provider_errors(db):
    value=draft(db);app=FastAPI();app.include_router(router,prefix='/api/admin');app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=Model()))
    client=TestClient(app)
    result=client.post(f'/api/admin/workshop/drafts/{value["id"]}/suggest-speech',json={})
    assert result.status_code==200,result.text
    assert len(result.json()['suggestion']['speech_dna'])==13
    class Broken:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):raise RuntimeError('private-provider-body')
    app.state.v2.engines.llm=Broken()
    failed=client.post(f'/api/admin/workshop/drafts/{value["id"]}/suggest-speech',json={})
    assert failed.status_code==503 and 'private-provider-body' not in failed.text
    assert workshop.get(db,value['id'])['revision']==value['revision']


async def test_speech_profile_model_budget_is_not_silently_bypassed(db):
    from app.admin import speech_profile
    value=draft(db);content_budget.configure(db,{'llm_limit':1})
    with content_budget.scope(db):content_budget.reserve('llm')
    class Limited(Model):
        async def complete_json(self,*args,**kwargs):content_budget.reserve('llm');return await super().complete_json(*args,**kwargs)
    with pytest.raises(content_budget.BudgetExhausted):await speech_profile.suggest(db,value['id'],Limited())


async def test_disabled_dimension_values_and_new_custom_dimension_use_live_lexicon(db):
    from app.admin import speech_profile
    value=draft(db);definition=lexicon.load('dna',fresh=True)
    definition['fields']['verbosity']['values']['long']['enabled']=False
    definition['fields']['custom_public_tone']={'default':'reflective','values':{'reflective':{'enabled':True},'quick':{'enabled':False}}}
    __import__('pathlib').Path(lexicon.path_for('dna')).write_text(json.dumps(definition),encoding='utf-8')
    model=Model();result=await speech_profile.suggest(db,value['id'],model)
    assert result['speech_dna']['custom_public_tone']=='reflective'
    assert 'long' not in model.inputs[0]['dimensions']['verbosity']
    assert 'quick' not in model.inputs[0]['dimensions']['custom_public_tone']


async def test_deleted_draft_during_speech_inference_cannot_return_stale_result(db):
    from app.admin import speech_profile
    value=draft(db)
    class Deleted(Model):
        async def complete_json(self,*args,**kwargs):
            raw=await super().complete_json(*args,**kwargs)
            workshop.delete_draft(db,value['id'],value['revision'])
            return raw
    with pytest.raises(ValueError,match='draft_not_found'):await speech_profile.suggest(db,value['id'],Deleted())
