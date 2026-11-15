import asyncio
import importlib

import httpx


def test_models_deduplicate_and_failure_returns_manual_fallback():
    discovery=importlib.import_module("app.providers.discovery")
    seen=[]
    def transport(request):
        seen.append((str(request.url),request.headers.get("Authorization")))
        return httpx.Response(200,json={"data":[{"id":"model-a"},{"id":"model-a"},{"id":"model-b"}]})
    result=asyncio.run(discovery.models("https://llm.example/v1","not-real",transport=httpx.MockTransport(transport)))
    assert result["models"] == ["model-a","model-b"]
    assert seen == [("https://llm.example/v1/models","Bearer not-real")]
    failed=asyncio.run(discovery.models("https://llm.example/v1","not-real",transport=httpx.MockTransport(lambda request:httpx.Response(404,text="secret-not-real"))))
    assert failed["manual_allowed"] is True and failed["models"] == []
    assert "secret-not-real" not in str(failed)


def test_voice_metadata_unknown_is_not_guessed_and_manual_overrides_survive(tmp_path,monkeypatch):
    from app.admin import voice_pool
    monkeypatch.setattr(voice_pool,"_pool_path",lambda:tmp_path/"voices.json")
    discovery=importlib.import_module("app.providers.discovery")
    metadata=discovery.voice_metadata({"id":"voice1","title":"Demo","languages":["en","zh"],"tags":["calm","female"]})
    voice_pool.merge_metadata("voice1",metadata)
    voice_pool.edit_metadata("voice1",{"name":"My name","gender":"male","tags":["custom"]})
    voice_pool.merge_metadata("voice1",discovery.voice_metadata({"id":"voice1","title":"Changed","tags":["female","bright"]}))
    item=voice_pool.load_pool()[0]
    assert (item["name"],item["gender"],item["tags"]) == ("My name","male",["custom"])
    assert discovery.voice_metadata({"id":"empty"})["gender"] == ""
    assert metadata["gender_source"] == "inferred_from_tags"
