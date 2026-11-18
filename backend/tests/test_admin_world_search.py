from types import SimpleNamespace
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app.admin.router import router
from app.v2.db import DB
from app.v3.schema import ensure_schema


@pytest.fixture
def client(tmp_path,monkeypatch):
    for key in ("SE_ADMIN_PASSWORD","SE_ADMIN_TOKEN","SE_ADMIN_SESSION_SECRET"):
        monkeypatch.delenv(key,raising=False)
    db=DB(str(tmp_path/"admin.db"));db.init();ensure_schema(db,seed=True)
    app=FastAPI();app.include_router(router)
    app.state.v2=SimpleNamespace(db=db,engines=SimpleNamespace(llm=SimpleNamespace(uses_mock=True)))
    with TestClient(app) as c: yield c
    db.close()


def test_admin_search_settings_mask_key_and_reject_bad_protocol(client):
    response=client.put("/api/admin/world-search/config",json={"fallback_key":"private-key","native_protocol":"disabled"})
    assert response.status_code==200
    assert response.json()["has_fallback_key"] is True
    assert "private-key" not in client.get("/api/admin/world-search/config").text
    assert client.put("/api/admin/world-search/config",json={"native_protocol":"invented"}).status_code==400


def test_admin_world_event_save_details_and_pause(client):
    response=client.post("/api/admin/world-search/events",json={"title":"总决赛","description":"等待比赛进展", "tags":["电竞"],
        "start_at":"2026-11-15T03:00","end_at":"2026-11-15T08:00","timezone":"Asia/Shanghai"})
    assert response.status_code==200
    event=response.json()["event"]
    assert event["starts_at"]=="2026-11-14T19:00:00+00:00"
    detail=client.get("/api/admin/world-search/events/"+event["id"]).json()
    assert detail["event"]["id"]==event["id"] and isinstance(detail["matches"],list)
    assert client.patch("/api/admin/world-search/events/"+event["id"],json={"status":"paused"}).status_code==200
    assert client.get("/api/admin/world-search/events").json()["items"][0]["status"]=="paused"


def test_missing_search_credentials_are_not_reported_as_connected(client):
    client.put("/api/admin/world-search/config",json={"native_protocol":"disabled","clear_fallback_key":True})
    response=client.post("/api/admin/world-search/test",json={"query":"latest public news"})
    assert response.status_code==200
    assert response.json()["ok"] is False


def test_manual_collection_reuses_active_job_and_status_recovers_it(client):
    from app.jobs import DurableJobQueue
    db=client.app.state.v2.db
    queue=DurableJobQueue(db.conn,lock=db._lock)
    client.app.state.background_jobs=queue
    first=client.post('/api/admin/world-search/collect').json()
    second=client.post('/api/admin/world-search/collect').json()
    assert first['job_id']==second['job_id']
    state=client.get('/api/admin/world-search/collection').json()
    assert state['job']['id']==first['job_id'] and state['job']['status']=='queued'
    assert 'payload' not in state['job']
    assert 'manual_key' in __import__('json').loads(queue.get(first['job_id'])['payload'])


def test_admin_news_sources_have_no_keys_and_can_be_configured(client):
    response=client.get('/api/admin/world-search/news-sources')
    assert response.status_code==200 and len(response.json()['settings']['sources'])>=6
    saved=client.put('/api/admin/world-search/news-sources',json={'gdelt_enabled':False,'sources':[
        {'id':'custom','name':'Example science','field':'science','url':'https://example.org/rss','enabled':True}]})
    assert saved.status_code==200
    assert client.get('/api/admin/world-search/news-sources').json()['settings']['sources'][0]['name']=='Example science'
    assert client.put('/api/admin/world-search/news-sources',json={'sources':[{'id':'local','name':'Local','field':'science','url':'https://127.0.0.1/rss'}]}).status_code==400
