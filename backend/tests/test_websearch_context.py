import asyncio
import json
from types import SimpleNamespace
import pytest
from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.websearch import config, context, service


@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/"context.db"));value.init();ensure_schema(value,seed=True)
    yield value
    value.close()


class Planner:
    cfg=SimpleNamespace(model="model",base_url="https://api.openai.com/v1",api_key="synthetic-test-key")
    uses_mock=False
    def __init__(self, query): self.query=query;self.calls=[]
    async def complete_json(self,messages,**kwargs):
        self.calls.append(messages)
        return json.dumps({"needs_search":True,"public_query":self.query})


@pytest.mark.asyncio
async def test_private_chat_search_receives_only_extracted_public_topic(db,monkeypatch):
    config.save(db,{"enabled":True})
    seen=[]
    async def search(db,llm,query,**kwargs):
        seen.append((query,kwargs["scope"]))
        return {"status":"ok","sources":[{"url":"https://example.org/news","content":"public fact"}]}
    monkeypatch.setattr(service,"search",search)
    llm=Planner("BLG GenG final latest score")
    value={"user_id":"u1","persona_id":"p1","conversation_id":"f1","user_text":"我邮箱是secret@example.com。昨晚BLG比赛结果如何？","history":[{"content":"private memory"}],"now":"2026-11-15T03:00:00Z"}
    enriched=await context.enrich(db,llm,value)
    assert seen==[("BLG GenG final latest score","chat:u1:p1:f1")]
    assert enriched["external_information"]["status"]=="ok"
    assert "private memory" not in str(llm.calls)
    assert "secret@example.com" not in str(llm.calls)


@pytest.mark.asyncio
async def test_planner_cannot_send_private_identifiers_to_search(db,monkeypatch):
    config.save(db,{"enabled":True})
    async def unexpected(*args,**kwargs): pytest.fail("Private identifier must not reach search provider")
    monkeypatch.setattr(service,"search",unexpected)
    result=await context.enrich(db,Planner("private@example.com 最新消息"),{"user_id":"u","persona_id":"p","user_text":"帮我查一下最新消息"})
    assert result["external_information"]["status"]=="invalid_query"


@pytest.mark.asyncio
async def test_smalltalk_never_calls_search_planner(db):
    llm=Planner("not expected")
    result=await context.enrich(db,llm,{"user_text":"晚安","user_id":"u","persona_id":"p"})
    assert not llm.calls


@pytest.mark.asyncio
async def test_search_cancellation_reaches_chat_caller(db,monkeypatch):
    config.save(db,{"enabled":True})
    async def cancelled(*args,**kwargs): raise asyncio.CancelledError()
    monkeypatch.setattr(service,"search",cancelled)
    with pytest.raises(asyncio.CancelledError):
        await context.enrich(db,Planner("public news"),{"user_id":"u","persona_id":"p","user_text":"今天有什么新闻？"})


@pytest.mark.asyncio
async def test_followup_uses_only_the_same_conversations_remembered_sources(db,monkeypatch):
    from app.websearch import transports
    config.save(db,{"enabled":True})
    async def native(*args,**kwargs):return [{"url":"https://example.org/news","content":"Public report"}]
    monkeypatch.setattr(transports,"native_search",native)
    await service.search(db,Planner("unused"),"public topic",scope="chat:u1:p:f1",now="2026-11-15T03:00:00Z")
    llm=Planner("should not re-search")
    result=await context.enrich(db,llm,{"user_id":"u1","persona_id":"p","conversation_id":"f1","user_text":"给我出处","now":"2026-11-15T03:01:00Z"})
    assert result["external_information"]["sources"][0]["url"]=="https://example.org/news" and not llm.calls
    assert service.latest_snapshot(db,"chat:u2:p:f1",now="2026-11-15T03:01:00Z") is None


@pytest.mark.asyncio
async def test_future_world_event_cannot_pretend_to_have_a_result_through_chat(db,monkeypatch):
    from app.v3 import world_events
    from app.websearch import transports
    world_events.save_event(db,{"title":"英雄联盟决赛","description":"等待比分","tags":["BLG"],
        "start_at":"2026-11-16T03:00","end_at":"2026-11-16T08:00","timezone":"Asia/Shanghai"})
    async def unexpected(*args,**kwargs):pytest.fail("Chat must respect known event window")
    monkeypatch.setattr(transports,"native_search",unexpected)
    llm=Planner("BLG latest")
    result=await context.enrich(db,llm,{"user_id":"u","persona_id":"p","user_text":"BLG比分如何？","now":"2026-11-15T03:00:00Z"})
    assert result["external_information"]["status"]=="outside_window" and not llm.calls
