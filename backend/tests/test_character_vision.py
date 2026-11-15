import json

import pytest

from app.v3.vision import inspect_image


class VisionModel:
    uses_mock = False

    def __init__(self, response):
        self.response = response
        self.calls = []

    async def complete_json(self, messages, **kwargs):
        self.calls.append((messages, kwargs))
        return json.dumps(self.response)


async def test_no_vision_model_does_not_claim_to_have_seen_image(monkeypatch):
    monkeypatch.delenv("SE_CHARACTER_VISION_MODEL", raising=False)
    llm = VisionModel({})
    result = await inspect_image(llm, "https://example.org/image.jpg", metadata={"title": "Book"})
    assert result["status"] == "metadata_only" and not result["facts"]
    assert llm.calls == []


async def test_vision_sends_actual_image_and_uses_dedicated_role(monkeypatch):
    monkeypatch.setenv("SE_CHARACTER_VISION_MODEL", "vision-model")
    llm = VisionModel({"facts": ["A closed book on a table"], "alt": "Closed book on a table", "confidence": 0.9})
    result = await inspect_image(llm, "https://example.org/image.jpg", metadata={"title": "Book"})
    assert result["status"] == "verified" and result["facts"] == ["A closed book on a table"]
    user = llm.calls[0][0][1]["content"]
    assert user[1]["image_url"]["url"] == "https://example.org/image.jpg"
    assert llm.calls[0][1]["model"] == "vision-model"


@pytest.mark.parametrize("response", [{}, {"facts": ["book"], "confidence": 0.3},
                                      {"facts": [123], "alt": "Book", "confidence": 1}])
async def test_uncertain_vision_never_becomes_verified(response, monkeypatch):
    monkeypatch.setenv("SE_CHARACTER_VISION_MODEL", "vision-model")
    result = await inspect_image(VisionModel(response), "https://example.org/image.jpg")
    assert result["status"] != "verified" and result["facts"] == []
