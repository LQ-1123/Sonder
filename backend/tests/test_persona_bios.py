"""Biographies belong to an individual profile, never to a language bucket."""
import json
from types import SimpleNamespace
import pytest
from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import persona_bios
from app.admin import persona_studio as studio


@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'bios.db'));value.init();ensure_schema(value,seed=True)
    yield value
    value.close()


class Model:
    uses_mock=False
    def __init__(self,*answers):self.answers=iter(answers);self.calls=[]
    async def complete_json(self,messages,**kwargs):
        self.calls.append(messages)
        value=next(self.answers)
        if isinstance(value,Exception):raise value
        return json.dumps(value)


@pytest.mark.asyncio
async def test_bio_uses_selected_persons_tags_and_not_shared_language_template(db):
    person={'id':'new','nickname':'Robin','language':'en','occupation':'mechanic','city':'Leeds','interests':['cycling','music'],'personality':'direct and reserved'}
    llm=Model({'bio':'Fixing bikes in Leeds. Usually listening to something loud.'},{'valid':True})
    value=await persona_bios.generate(db,llm,person)
    assert value=='Fixing bikes in Leeds. Usually listening to something loud.'
    submitted=json.loads(llm.calls[0][1]['content'])
    assert submitted['persona']['occupation']=='mechanic'
    assert submitted['persona']['interests']==['cycling','music']
    assert 'Slow mornings' not in submitted['persona'].get('bio','')


@pytest.mark.asyncio
async def test_duplicate_bio_is_retried_and_existing_profiles_are_unchanged(db):
    old='Slow mornings, second-hand books and a kettle that never stops.'
    llm=Model({'bio':old},{'bio':'Camera packed; still choosing which trail to take.'},{'valid':True})
    value=await persona_bios.generate(db,llm,{'id':'new','nickname':'Kit','language':'en','interests':['photography','hiking']})
    assert value!=old and len(llm.calls)==3


@pytest.mark.asyncio
async def test_unrelated_or_wrong_language_bio_is_not_silently_saved(db):
    llm=Model({'bio':'I am a surgeon with three children.'},{'valid':False},
              {'bio':'I own a hospital.'},{'valid':False})
    with pytest.raises(persona_bios.BioUnavailable):
        await persona_bios.generate(db,llm,{'id':'x','language':'en','occupation':'student','interests':['music']})


def test_material_profile_fallback_never_reuses_a_language_biography():
    from app.v3.daily_world import _fallback_persona,_FALLBACK_LANG
    for language in _FALLBACK_LANG:
        p=_fallback_persona(0,'2026-11-15',language)
        assert p['bio']!=_FALLBACK_LANG[language]['bio']
        assert p['bio']==''  # A material-only preview has not had a biography written yet.


@pytest.mark.asyncio
async def test_reroll_generates_bio_for_final_profile_before_writing(db,monkeypatch):
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    profile={'nickname':'Kit','language':'en','occupation':'ceramicist','city':'York','country':'UK','age':28,'gender':'female','interests':['art'],'personality':'quiet'}
    monkeypatch.setattr(studio,'_roll_profile',lambda *a,**kw:dict(profile,bio=''))
    llm=Model({'bio':'Clay on my sleeves. Based in York.'},{'valid':True})
    result=await studio.reroll_with_bio(db,pid,llm=llm,regen_voice=False)
    assert result['ok'] and result['persona']['bio']=='Clay on my sleeves. Based in York.'
    assert result['persona']['occupation']=='ceramicist'


@pytest.mark.asyncio
async def test_failed_bio_generation_does_not_change_existing_person(db):
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    before=dict(db.conn.execute('SELECT * FROM personas WHERE id=?',(pid,)).fetchone())
    llm=Model(RuntimeError('offline'),RuntimeError('offline'))
    result=await studio.reroll_with_bio(db,pid,llm=llm,regen_voice=False)
    after=dict(db.conn.execute('SELECT * FROM personas WHERE id=?',(pid,)).fetchone())
    assert result['ok'] is False and before==after


@pytest.mark.asyncio
async def test_recreate_validates_bios_before_deleting_old_world(db):
    before=db.conn.execute('SELECT count(*) FROM personas').fetchone()[0]
    llm=Model(RuntimeError('offline'),RuntimeError('offline'))
    result=await studio.rebuild_all(db,None,mode='recreate',count=3,confirm='RESET',llm=llm)
    assert result['ok'] is False
    assert db.conn.execute('SELECT count(*) FROM personas').fetchone()[0]==before


@pytest.mark.asyncio
async def test_repair_changes_only_retired_template_bios(db):
    from app.v3.daily_world import _FALLBACK_LANG
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    with db._lock,db.conn:
        db.conn.execute('UPDATE personas SET language=\'en\',bio=? WHERE id=?',(_FALLBACK_LANG['en']['bio'],pid))
    before={r['id']:dict(r) for r in db.conn.execute('SELECT * FROM personas')}
    llm=Model({'bio':'Usually outdoors with a camera. Still learning when to leave it at home.'},{'valid':True})
    result=await persona_bios.repair_legacy(db,llm)
    after={r['id']:dict(r) for r in db.conn.execute('SELECT * FROM personas')}
    assert result['updated']==1 and result['failed']==[]
    for key,person in before.items():
        if key!=pid:assert person==after[key]
        else:assert {k:v for k,v in person.items() if k!='bio'}=={k:v for k,v in after[key].items() if k!='bio'}


@pytest.mark.asyncio
async def test_repair_never_overwrites_an_operator_edit_while_waiting_for_model(db):
    from app.v3.daily_world import _FALLBACK_LANG
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    with db._lock,db.conn:db.conn.execute("UPDATE personas SET bio=?,language='en' WHERE id=?",(_FALLBACK_LANG['en']['bio'],pid))
    class EditingModel(Model):
        async def complete_json(self,*args,**kwargs):
            with db._lock,db.conn:db.conn.execute('UPDATE personas SET bio=? WHERE id=?',('My authored profile.',pid))
            return await super().complete_json(*args,**kwargs)
    result=await persona_bios.repair_legacy(db,EditingModel({'bio':'Taking the scenic route.'},{'valid':True}))
    assert result['updated']==0 and pid in result['skipped']
    assert db.conn.execute('SELECT bio FROM personas WHERE id=?',(pid,)).fetchone()[0]=='My authored profile.'


def test_bio_preview_endpoint_uses_current_tags_without_saving(db,monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.admin.router import router
    for key in ('SE_ADMIN_TOKEN','SE_ADMIN_PASSWORD','SE_ADMIN_SESSION_SECRET'):monkeypatch.delenv(key,raising=False)
    llm=Model({'bio':'A lens, a trail, and no hurry.'},{'valid':True})
    app=FastAPI();app.include_router(router)
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=llm))
    before=[dict(r) for r in db.conn.execute('SELECT * FROM personas')]
    with TestClient(app) as client:
        result=client.post('/api/admin/personas/bio-preview',json={'nickname':'Kit','language':'en','interests':['photography','hiking']})
    assert result.status_code==200 and result.json()['bio']=='A lens, a trail, and no hurry.'
    assert before==[dict(r) for r in db.conn.execute('SELECT * FROM personas')]


@pytest.mark.asyncio
async def test_deepseek_bio_disables_thinking_per_request_without_mutating_chat_settings(db):
    from app.config import LLMSettings
    class DeepSeekModel(Model):
        def __init__(self):
            super().__init__({'bio':'Coffee after the cycle home.'},{'valid':True})
            self.cfg=LLMSettings(base_url='https://api.deepseek.com/v1',api_key='fixture',model='deepseek-flash',extra_body={'enable_thinking':False})
        async def complete_json(self,*args,**kwargs):
            assert self.cfg.extra_body['thinking']=={'type':'disabled'}
            return await super().complete_json(*args,**kwargs)
    llm=DeepSeekModel()
    result=await persona_bios.generate(db,llm,{'language':'en','interests':['coffee','cycling']})
    assert result=='Coffee after the cycle home.'
    assert llm.cfg.extra_body=={'enable_thinking':False}
