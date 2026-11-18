from types import SimpleNamespace
import json
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.admin import workshop
from app.admin.router import router
from app.v2.db import DB
from app.v3.schema import ensure_schema

@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'delete.db'));value.init();ensure_schema(value,seed=False)
    workshop.ensure_schema(value)
    with value._lock,value.conn:
        value.conn.execute("INSERT INTO personas(id,nickname,status) VALUES('one','Role One','active'),('other','Other','active')")
    yield value
    value.close()

def test_delete_draft_does_not_delete_role_or_other_drafts(db):
    draft=workshop.create(db,'one');other=workshop.create(db,'one')
    assert workshop.delete_draft(db,draft['id'],draft['revision'])['deleted']
    assert workshop.delete_draft(db,draft['id'],draft['revision'])['deleted'] is False
    assert workshop.get(db,other['id'])
    assert db.conn.execute("SELECT 1 FROM personas WHERE id='one'").fetchone()

def test_delete_draft_rejects_stale_revision_and_activated_draft(db):
    draft=workshop.create(db)
    with db._lock,db.conn:db.conn.execute('UPDATE workshop_drafts SET revision=1 WHERE id=?',(draft['id'],))
    with pytest.raises(ValueError,match='draft_changed_retry'):workshop.delete_draft(db,draft['id'],0)
    with db._lock,db.conn:db.conn.execute("UPDATE workshop_drafts SET status='activated' WHERE id=?",(draft['id'],))
    with pytest.raises(ValueError,match='draft_already_activated'):workshop.delete_draft(db,draft['id'],1)

def test_delete_unused_role_cleans_only_owned_records_and_blocks_late_writes(db):
    from app.v3 import daily_schedules,publisher
    daily_schedules.ensure(db,'one','2026-11-16');publisher.ensure(db)
    draft=workshop.create(db,'one')
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO post_queue(id,persona_id,content) VALUES('q1','one','draft'),('q2','other','other')")
        db.conn.execute("INSERT INTO v3_meta(key,value) VALUES('life_events_day:keep','retained')")
    value=workshop.delete_role(db,'one')
    assert value['deleted']
    assert db.conn.execute("SELECT 1 FROM personas WHERE id='one'").fetchone() is None
    assert db.conn.execute("SELECT 1 FROM workshop_drafts WHERE id=?",(draft['id'],)).fetchone() is None
    assert db.conn.execute("SELECT 1 FROM role_daily_schedules WHERE persona_id='one'").fetchone() is None
    assert db.conn.execute("SELECT id FROM post_queue").fetchone()[0]=='q2'
    assert db.conn.execute("SELECT value FROM v3_meta WHERE key='life_events_day:keep'").fetchone()[0]=='retained'
    import sqlite3
    with pytest.raises(sqlite3.IntegrityError,match='persona_deleted'):
        with db._lock,db.conn:db.conn.execute("INSERT INTO post_queue(id,persona_id) VALUES('late','one')")
    assert workshop.delete_role(db,'one')['deleted'] is False

def test_delete_role_refuses_existing_friend_and_preserves_message(db):
    friend=db.create_friend({'name':'Role One','persona_id':'one'})
    message=db.add_message(friend['id'],'user','keep this chat')
    with pytest.raises(ValueError,match='persona_in_use'):workshop.delete_role(db,'one')
    assert db.get_message(message['id'])['transcript']=='keep this chat'
    assert db.get_friend(friend['id'])

def test_friendship_reference_blocks_role_deletion_even_if_friend_row_is_missing(db):
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO friendships(id,user_id,persona_id,status,created_at,updated_at) VALUES('link','u1','one','accepted','2026-11-16','2026-11-16')")
    with pytest.raises(ValueError,match='persona_in_use'):workshop.delete_role(db,'one')
    assert db.conn.execute("SELECT 1 FROM personas WHERE id='one'").fetchone()

def test_old_activation_cannot_recreate_deleted_role(db,monkeypatch):
    draft=workshop.create(db,'one')
    with db._lock,db.conn:
        db.conn.execute('UPDATE workshop_drafts SET payload=? WHERE id=?',(json.dumps({'nickname':'One'}),draft['id']))
    assert workshop.delete_role(db,'one')['deleted']
    with pytest.raises(ValueError,match='draft_not_found'):workshop.activate(db,draft['id'])

def test_delete_endpoints_require_confirmation_and_are_audited(db,monkeypatch):
    monkeypatch.delenv('SE_ADMIN_PASSWORD',raising=False);monkeypatch.delenv('SE_ADMIN_TOKEN',raising=False)
    app=FastAPI();app.include_router(router);app.state.v2=SimpleNamespace(db=db);app.state.v3=None
    draft=workshop.create(db,'one')
    with TestClient(app) as client:
        path=f"/api/admin/workshop/drafts/{draft['id']}"
        assert client.request('DELETE',path,json={'revision':draft['revision']}).status_code==422
        assert client.request('DELETE',path,json={'confirm':draft['id'],'revision':draft['revision']}).json()['deleted']
        assert client.request('DELETE','/api/admin/workshop/roles/one',json={}).status_code==422
        assert client.request('DELETE','/api/admin/workshop/roles/one',json={'confirm':'one'}).json()['deleted']
    actions={row[0] for row in db.conn.execute('SELECT action FROM admin_audit')}
    assert {'workshop.draft.delete','workshop.role.delete'}<=actions
