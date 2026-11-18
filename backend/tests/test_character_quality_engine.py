import asyncio
import json
from types import SimpleNamespace

import pytest

from app.v3 import quality_engine as qe


class Scripted:
    uses_mock = False

    def __init__(self, *replies):
        self.replies = iter(replies)
        self.calls = []

    async def complete_json(self, messages, **kwargs):
        self.calls.append((messages, kwargs))
        result = next(self.replies)
        if isinstance(result, BaseException):
            raise result
        return json.dumps(result)


def draft(*texts):
    return {"decision": "publish", "intent": "share a small observation",
            "candidates": [{"content": t, "proposed_facts": [], "used_fact_ids": []} for t in texts]}


async def test_generates_then_selects_candidate_without_rewriting_voice():
    llm = Scripted(draft("Meh. Keeping the bookmark.", "A life lesson about books."),
                   {"decision": "accept", "candidate_index": 0, "issues": []})
    result = await qe.generate(llm, channel="post", context={"trigger": {"title": "Gave up reading"}}, language="en")
    assert result.status == "accepted"
    assert result.text == "Meh. Keeping the bookmark."
    assert len(llm.calls) == 2
    assert result.trace["calls"] == 2


async def test_explicit_skip_is_terminal_without_review():
    llm = Scripted({"decision": "skip", "reason": "nothing new", "candidates": []})
    result = await qe.generate(llm, channel="post", context={}, language="en")
    assert result.status == "declined" and result.text == ""
    assert len(llm.calls) == 1


async def test_repair_is_bounded_and_cannot_publish_failed_review():
    llm = Scripted(draft("Yesterday I flew to Paris.", "I flew to Rome yesterday."),
                   {"decision": "revise", "candidate_index": 0, "issues": ["unrecorded travel"]},
                   {"content": "Not going anywhere tonight.", "proposed_facts": [], "used_fact_ids": []})
    result = await qe.generate(llm, channel="chat", context={}, language="en")
    assert result.status == "accepted" and len(llm.calls) == 3
    assert "Paris" not in result.text
    assert result.trace["repaired"]


@pytest.mark.parametrize("review_decision", ["revise", "accept"])
async def test_repair_request_has_one_content_contract_through_real_llm_client(monkeypatch, review_decision):
    """A provider following the first requested JSON shape must return repaired text."""
    import httpx
    from openai import AsyncOpenAI
    from app.config import LLMSettings
    from app.llm.client import LLMClient
    from app.providers import runtime

    monkeypatch.setattr(runtime, "get_pool", lambda: None)
    requests = []
    data = draft("Hey, I just got promoted.", "Hi, I got a promotion.")
    for candidate in data["candidates"]:
        candidate["proposed_facts"] = [{"key": "career", "value": "I just got promoted", "kind": "detail"}]

    def response(request):
        body = json.loads(request.content)
        requests.append(body)
        # Behave like a model complying with the first explicit JSON output
        # contract. The old repair prompt requested a review decision first.
        shape = qe.extract_json(body["messages"][0]["content"])
        if "candidates" in shape:
            result = data
        elif "decision" in shape:
            result = {"decision": review_decision, "candidate_index": 0, "issues": ["unsupported promotion"]}
        else:
            assert set(shape) == {"content", "proposed_facts", "used_fact_ids"}
            result = {"content": "Hey. Good to see you.", "proposed_facts": [], "used_fact_ids": []}
        return httpx.Response(200, json={"id": "repair-contract", "object": "chat.completion", "created": 0,
            "model": "fixture", "choices": [{"index": 0, "message": {"role": "assistant",
                "content": json.dumps(result)}, "finish_reason": "stop"}]})

    llm = LLMClient(LLMSettings(base_url="https://fixture.invalid/v1", api_key="offline-fixture", model="fixture"))
    llm._client = AsyncOpenAI(base_url=llm.cfg.base_url, api_key="offline-fixture",
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(response)))

    async def validate(facts, text):
        return not facts

    try:
        result = await qe.generate(llm, channel="chat", context={}, language="en", fact_validator=validate)
        assert result.status == "accepted", result.reason
        assert result.text == "Hey. Good to see you." and result.proposed_facts == []
        assert result.trace["repaired"] and len(requests) == result.trace["calls"] == 3
    finally:
        await llm.aclose()


async def test_memory_rejected_optional_detail_uses_existing_repair_before_delivery(tmp_path):
    from app.v2.db import DB
    from app.v3 import character_memory
    db=DB(str(tmp_path/"repair.db"));db.init()
    data=draft("Hey, I just got promoted.","Hi, I got a promotion.")
    for candidate in data["candidates"]:
        candidate["proposed_facts"]=[{"key":"career","value":"I just got promoted","kind":"detail","scope":"character"}]
    llm=Scripted(data,{"decision":"accept","candidate_index":0,"issues":[]},
        {"content":"Hey. Good to see you.","proposed_facts":[],"used_fact_ids":[]})
    async def valid(facts,text):
        return len(character_memory.validate_output_details(db,{"id":"p_test"},facts,source_text=text))==len(facts)
    try:
        result=await qe.generate(llm,channel="chat",context={},language="en",fact_validator=valid)
        assert result.status=="accepted" and result.text=="Hey. Good to see you."
        assert result.proposed_facts==[] and len(llm.calls)==3 and result.trace["repaired"]
    finally:db.close()


async def test_repair_cannot_deliver_another_memory_rejected_detail():
    data=draft("I made tea.","Tea is ready.")
    data["candidates"][0]["proposed_facts"]=[{"key":"drink","value":"I made tea","kind":"detail"}]
    llm=Scripted(data,{"decision":"accept","candidate_index":0,"issues":[]},
        {"content":"I made tea.","proposed_facts":data["candidates"][0]["proposed_facts"],"used_fact_ids":[]})
    async def rejected(facts,text):return not facts
    result=await qe.generate(llm,channel="chat",context={},language="en",fact_validator=rejected)
    assert result.status=="invalid" and result.reason=="memory_rejected_details" and not result.text


@pytest.mark.parametrize("response", [{}, {"decision": "accept", "candidate_index": 9},
                                     {"decision": "accept", "candidate_index": "0"}])
async def test_malformed_reviewer_is_not_approval(response):
    result = await qe.generate(Scripted(draft("Hi.", "Hey."), response), channel="chat", context={}, language="en")
    assert result.status == "invalid" and not result.text


async def test_failure_is_not_a_canned_character_response():
    result = await qe.generate(Scripted(RuntimeError("offline")), channel="chat", context={}, language="en")
    assert result.status == "unavailable" and not result.text


async def test_broken_json_is_retryable_without_delivering_unreviewed_text():
    class BrokenReview(Scripted):
        async def complete_json(self,messages,**kwargs):
            if len(self.calls)==1:
                self.calls.append((messages,kwargs))
                return '{"decision":"accept",'
            return await super().complete_json(messages,**kwargs)
    llm=BrokenReview(draft('Taking a reading break.','A book before dinner.'))
    result=await qe.generate(llm,channel='post',context={},language='en')
    assert result.status=='unavailable' and result.reason=='invalid_json'
    assert not result.text and result.trace['calls']==2


@pytest.mark.parametrize('base_url,disable_reasoning', [('https://api.deepseek.com/v1',True),('https://gateway.example.org/v1',False)])
async def test_json_request_configuration_preserves_global_model_and_other_providers(base_url,disable_reasoning,monkeypatch):
    import httpx
    from openai import AsyncOpenAI
    from app.config import LLMSettings
    from app.llm.client import LLMClient
    from app.providers import runtime
    monkeypatch.setattr(runtime,'get_pool',lambda:None)
    bodies=[]
    def response(request):
        body=json.loads(request.content);bodies.append(body)
        reasoning_disabled=body.get('thinking')=={'type':'disabled'} and body.get('enable_thinking') is False
        # Mimic a reasoning model exhausting its bounded JSON output allowance.
        reply=draft('Taking a reading break.','A book before dinner.') if len(bodies)==1 else {'decision':'accept','candidate_index':0}
        text='' if disable_reasoning and not reasoning_disabled else json.dumps(reply)
        return httpx.Response(200,json={'id':'test','object':'chat.completion','created':0,'model':'deepseek-flash',
            'choices':[{'index':0,'message':{'role':'assistant','content':text},'finish_reason':'stop' if text else 'length'}]})
    cfg=LLMSettings(base_url=base_url,api_key='offline-fixture',model='deepseek-flash',extra_body={'enable_thinking':True,'custom_option':'keep'})
    llm=LLMClient(cfg)
    llm._client=AsyncOpenAI(base_url=base_url,api_key='offline-fixture',http_client=httpx.AsyncClient(transport=httpx.MockTransport(response)))
    try:
        result=await qe.generate(llm,channel='post',context={},language='en')
        assert result.status=='accepted' and result.trace['calls']==2
        assert cfg.extra_body=={'enable_thinking':True,'custom_option':'keep'}
        for body in bodies:
            assert body['custom_option']=='keep'
            assert body['enable_thinking'] is not disable_reasoning
            assert body.get('thinking')==({'type':'disabled'} if disable_reasoning else None)
    finally:await llm.aclose()


async def test_cancellation_propagates():
    with pytest.raises(asyncio.CancelledError):
        await qe.generate(Scripted(asyncio.CancelledError()), channel="chat", context={}, language="en")


async def test_unselected_facts_do_not_enter_result():
    data = draft("Tea's gone cold.", "Still on the coffee.")
    data["candidates"][0]["proposed_facts"] = [{"key": "drink", "value": "tea", "kind": "state"}]
    data["candidates"][1]["proposed_facts"] = [{"key": "drink", "value": "coffee", "kind": "state"}]
    result = await qe.generate(Scripted(data, {"decision": "accept", "candidate_index": 1}),
                               channel="chat", context={}, language="en")
    assert result.proposed_facts == data["candidates"][1]["proposed_facts"]


async def test_reviewer_cannot_add_unproposed_facts():
    result = await qe.generate(Scripted(draft("Hi.", "Hey."), {"decision": "accept", "candidate_index": 0,
                                  "proposed_facts": [{"key": "drink", "value": "coffee", "kind": "state"}]}),
                               channel="chat", context={}, language="en")
    assert result.status == "invalid"


async def test_public_output_rejects_relationship_facts():
    data = draft("Tea's gone cold.", "The tea is cooling down.")
    data["candidates"][0]["proposed_facts"] = [{"key": "drink", "value": "tea", "kind": "state", "scope": "relationship"}]
    result = await qe.generate(Scripted(data, {"decision": "accept", "candidate_index": 0}),
                               channel="post", context={}, language="en")
    assert result.status == "invalid"


async def test_role_selection_uses_configured_models(monkeypatch):
    monkeypatch.setenv("SE_CHARACTER_WRITER_MODEL", "writer-model")
    monkeypatch.setenv("SE_CHARACTER_REVIEWER_MODEL", "review-model")
    llm = Scripted(draft("Fine by me.", "That works."), {"decision": "accept", "candidate_index": 0})
    await qe.generate(llm, channel="chat", context={}, language="en")
    assert [call[1]["model"] for call in llm.calls] == ["writer-model", "review-model"]


async def test_plan_speech_returns_no_unspoken_fact_commit():
    llm = Scripted({"directive": "Answer their question about tea.",
                   "facts": [{"key": "drink", "value": "tea", "kind": "state", "scope": "character"}]})
    result = await qe.plan_speech(llm, context={"user_text": "What are you drinking?"}, language="en")
    assert result["status"] == "accepted"
    assert result["facts"][0]["value"] == "tea"
    assert len(llm.calls) == 1


async def test_image_context_reaches_both_writer_and_reviewer_as_image_parts():
    llm = Scripted(draft("A blue mug?", "Is that a blue mug?"), {"decision": "accept", "candidate_index": 0})
    image_url = "data:image/jpeg;base64,aGVsbG8="
    result = await qe.generate(llm, channel="chat", context={"images": [image_url], "user_text": "Look"}, language="en")
    assert result.status == "accepted"
    for messages, _ in llm.calls:
        assert isinstance(messages[1]["content"], list)
        assert messages[1]["content"][1]["image_url"]["url"] == image_url


async def test_single_candidate_cannot_skip_the_two_candidate_contract():
    llm = Scripted(draft("Hi."), {"decision": "accept", "candidate_index": 0})
    result = await qe.generate(llm, channel="chat", context={}, language="en")
    assert result.status == "invalid" and result.reason == "invalid_candidates"
    assert len(llm.calls) == 1


async def test_accept_cannot_drop_the_selected_texts_declared_details():
    data = draft("I made cinnamon tea.", "The tea is still warm.")
    fact = {"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}
    data["candidates"][0]["proposed_facts"] = [fact]
    llm = Scripted(data, {"decision": "accept", "candidate_index": 0, "proposed_facts": []})
    result = await qe.generate(llm, channel="chat", context={}, language="en")
    assert result.status == "invalid" and not result.text


async def test_accept_may_repeat_the_unchanged_selected_details():
    data = draft("I made cinnamon tea.", "The tea is still warm.")
    fact = {"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}
    data["candidates"][0]["proposed_facts"] = [fact]
    llm = Scripted(data, {"decision": "accept", "candidate_index": 0, "proposed_facts": [dict(fact)]})
    result = await qe.generate(llm, channel="chat", context={}, language="en")
    assert result.status == "accepted" and result.proposed_facts == [fact]
