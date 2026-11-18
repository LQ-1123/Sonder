"""Search evidence, fallbacks and cache must describe actual web access."""
import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import httpx
import pytest

from app.v2.db import DB
from app.websearch import config, service, transports


@pytest.fixture
def db(tmp_path):
    value = DB(str(tmp_path / "search.db"))
    value.init()
    yield value
    value.close()


def native_model():
    return SimpleNamespace(cfg=SimpleNamespace(base_url="https://api.openai.com/v1",api_key="offline-fixture",model="fixture"))


def source(text="A verified tournament update", stamp="2026-11-15T02:00:00+00:00"):
    return {"url": "https://example.org/news", "title": "Tournament", "content": text, "published_at": stamp}


@pytest.mark.asyncio
async def test_dedicated_encrypted_search_pool_uses_own_endpoint_and_never_llm_key(db, tmp_path, monkeypatch):
    from app.providers.store import ProviderStore
    from app.providers.pool import ProviderPool
    store = ProviderStore(db,tmp_path)
    row = store.create({'provider':'websearch','name':'search','api_key':'only-search-secret','model':'tavily','base_url':'https://search.example.org'})
    store.verification_result(row['id'],row['revision'],True)
    store.set_provider_enabled('websearch',True)
    pool = ProviderPool(store)
    await pool.reload()
    calls=[]
    async def fake(url,key,payload,**kwargs):
        calls.append((url,key,payload))
        return {'results':[source()]}
    monkeypatch.setattr(transports,'post_json',fake)
    model=native_model();model.provider_pool=pool
    config.save(db, {'enabled':True,'native_protocol':'disabled'})
    result=await service.search(db,model,'news',scope='world:pool',now='2026-11-15T03:00:00Z')
    assert result['status']=='ok' and result['provider']=='websearch'
    assert calls[0][0]=='https://search.example.org/search'
    assert calls[0][1]=='only-search-secret'
    assert 'only-search-secret' not in str(result)
    await pool.aclose()


def test_search_key_is_encrypted_and_not_returned(db):
    saved = config.save(db, {"enabled": True, "fallback_key": "private-search-key"})
    assert saved["has_fallback_key"] is True
    assert "private-search-key" not in str(saved)
    assert "private-search-key" not in str(db.conn.execute("SELECT * FROM web_search_settings").fetchall())
    assert config.load(db, secret=True)["fallback_key"] == "private-search-key"
    assert config.save(db, {"cache_seconds": 90})["has_fallback_key"] is True


@pytest.mark.asyncio
async def test_native_search_wins_and_fallback_is_not_called(db, monkeypatch):
    config.save(db, {"enabled": True, "native_protocol": "openai_responses", "fallback_key": "fallback"})
    calls = []
    async def native(*args, **kwargs):
        calls.append("native")
        return [source()]
    async def fallback(*args, **kwargs):
        calls.append("fallback")
        return [source()]
    monkeypatch.setattr(transports, "native_search", native)
    monkeypatch.setattr(transports, "fallback_search", fallback)
    result = await service.search(db, native_model(), "tournament latest", scope="world:event", now="2026-11-15T03:00:00Z")
    assert result["status"] == "ok" and result["provider"] == "native"
    assert calls == ["native"]


@pytest.mark.asyncio
async def test_native_without_sources_falls_back_and_rejects_future_sources(db, monkeypatch):
    config.save(db, {"enabled": True, "fallback_key": "fallback"})
    async def native(*args, **kwargs): return []
    async def fallback(*args, **kwargs):
        return [source(), source("future winner", "2026-11-16T00:00:00Z")]
    monkeypatch.setattr(transports, "native_search", native)
    monkeypatch.setattr(transports, "fallback_search", fallback)
    result = await service.search(db, native_model(), "tournament", scope="world:event", now="2026-11-15T03:00:00Z")
    assert result["provider"] == "tavily"
    assert len(result["sources"]) == 1 and "future winner" not in str(result)


@pytest.mark.asyncio
async def test_cache_is_private_and_concurrent_requests_share_one_refresh(db, monkeypatch):
    config.save(db, {"enabled": True})
    calls = []
    async def native(*args, **kwargs):
        calls.append(1)
        await asyncio.sleep(0.02)
        return [source()]
    monkeypatch.setattr(transports, "native_search", native)
    args = dict(now="2026-11-15T03:00:00Z")
    a, b = await asyncio.gather(*[service.search(db, native_model(), "same topic", scope="chat:u1:p1:f1", **args) for _ in range(2)])
    assert a["sources"] == b["sources"] and len(calls) == 1
    await service.search(db, native_model(), "same topic", scope="chat:u2:p1:f1", **args)
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_search_failure_is_not_saved_as_success_and_cancellation_propagates(db, monkeypatch):
    config.save(db, {"enabled": True, "fallback_key": "fallback"})
    async def failure(*args, **kwargs): raise httpx.ConnectError("credential must not be logged")
    monkeypatch.setattr(transports, "native_search", failure)
    monkeypatch.setattr(transports, "fallback_search", failure)
    result = await service.search(db, native_model(), "latest", scope="world:event")
    assert result["status"] == "unavailable" and not result["sources"]
    assert "credential" not in str(result)
    async def cancelled(*args, **kwargs): raise asyncio.CancelledError()
    monkeypatch.setattr(transports, "native_search", cancelled)
    with pytest.raises(asyncio.CancelledError):
        await service.search(db, native_model(), "other", scope="world:event")


@pytest.mark.asyncio
async def test_event_window_blocks_refresh_before_and_after(db, monkeypatch):
    config.save(db, {"enabled": True})
    async def unexpected(*args, **kwargs): pytest.fail("Outside event window must not access the network")
    monkeypatch.setattr(transports, "native_search", unexpected)
    for now in ["2026-11-15T00:00:00Z", "2026-11-15T05:00:00Z"]:
        result = await service.search(db, native_model(), "topic", scope="world:e", now=now,
            starts_at="2026-11-15T01:00:00Z", ends_at="2026-11-15T04:00:00Z")
        assert result["status"] == "outside_window" and not result["sources"]


@pytest.mark.asyncio
async def test_responses_native_requires_actual_tool_call_and_citations(monkeypatch):
    llm = SimpleNamespace(cfg=SimpleNamespace(base_url="https://api.openai.com/v1", api_key="secret", model="gpt-test"))
    payloads = []
    async def send(url, key, payload, **kwargs):
        payloads.append(payload)
        return {"output": [{"type": "message", "content": [{"type": "output_text", "text": "I searched and found a result", "annotations": []}]}]}
    monkeypatch.setattr(transports, "post_json", send)
    assert await transports.native_search(llm, "topic", protocol="openai_responses", timeout=4) == []
    assert payloads[0]["tools"][0]["type"] == "web_search"


@pytest.mark.asyncio
async def test_responses_native_extracts_only_cited_tool_results(monkeypatch):
    llm=SimpleNamespace(cfg=SimpleNamespace(base_url="https://api.openai.com/v1",api_key="secret",model="gpt-test"))
    async def send(*args,**kwargs):
        return {"output":[{"type":"web_search_call","status":"completed"},{"type":"message","content":[{
            "type":"output_text","text":"Official result remains pending.","annotations":[{
                "type":"url_citation","url":"https://example.org/official","title":"Official update"}]}]}]}
    monkeypatch.setattr(transports,"post_json",send)
    result=await transports.native_search(llm,"topic",protocol="openai_responses",timeout=4)
    assert result[0]["url"]=="https://example.org/official"
    assert result[0]["content"]=="Official result remains pending."


@pytest.mark.asyncio
async def test_deepseek_search_api_reuses_llm_endpoint_and_key(monkeypatch):
    llm=SimpleNamespace(cfg=SimpleNamespace(base_url="https://api.deepseek.com/v1",api_key="secret",model="deepseek-flash"))
    captured={}
    async def send(url,key,payload,**kwargs):
        captured.update(url=url,key=key,payload=payload)
        return {"results":[{"url":"https://example.org/deepseek","title":"Official","summary":"A current update","date":"2026-11-15T00:00:00+00:00"}]}
    monkeypatch.setattr(transports,"post_json",send)
    result=await transports.native_search(llm,"latest update",protocol="auto",timeout=4)
    assert captured["url"]=="https://api.deepseek.com/v1/tools/search"
    assert captured["key"]=="secret"
    assert captured["payload"]=={"query":"latest update","count":8,"need_content":True}
    assert result[0]["url"]=="https://example.org/deepseek"


def test_deepseek_is_detected_as_native_search_endpoint():
    assert transports.protocol_for("https://api.deepseek.com/v1","auto")=="deepseek_search"


@pytest.mark.asyncio
async def test_daily_query_budget_is_shared_by_different_users(db,monkeypatch):
    config.save(db,{"enabled":True,"daily_limit":1})
    calls=[]
    async def native(*args,**kwargs):calls.append(1);return [source()]
    monkeypatch.setattr(transports,"native_search",native)
    first=await service.search(db,native_model(),"topic",scope="chat:u1:p:f",now="2026-11-15T03:00:00Z")
    second=await service.search(db,native_model(),"topic",scope="chat:u2:p:f",now="2026-11-15T03:00:00Z")
    assert first["status"]=="ok" and second["status"]=="budget_exhausted"
    assert len(calls)==1


@pytest.mark.asyncio
async def test_cached_evidence_survives_closed_event_window_without_search(db,monkeypatch):
    config.save(db,{"enabled":True})
    calls=[]
    async def native(*args,**kwargs):calls.append(1);return [source(stamp="2026-11-15T01:00:00Z")]
    monkeypatch.setattr(transports,"native_search",native)
    args=dict(scope="world:ended",starts_at="2026-11-15T00:00:00Z",ends_at="2026-11-15T04:00:00Z")
    await service.search(db,native_model(),"topic",now="2026-11-15T03:00:00Z",**args)
    after=await service.search(db,native_model(),"topic",now="2026-11-15T05:00:00Z",**args)
    assert after["status"]=="outside_window" and after["sources"] and len(calls)==1
