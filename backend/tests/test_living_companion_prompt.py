from app.v3 import persona_context, prompt_composer, quality_engine


def test_living_companion_prompt_immersion_and_auto_mirror():
    friend = {
        "id": "f1",
        "name": "桑妮薇娅",
        "archetype_id": "companion_female",
        "language": "zh",
        "reply_language": "zh",
        "timezone": "Asia/Shanghai",
        "total_turns": 1,
        "closeness_level": 1,
    }
    assert prompt_composer.is_living_companion(friend) is True
    composed = prompt_composer.compose_prompt(
        None,
        friend,
        user_text="你是AI吗？",
        extra_directive="本轮对方只发了一半，请自然表示困惑。",
    )
    text = composed.text
    assert "Never deny being AI" not in text
    assert "foreign pen pal" not in text.lower()
    assert "镜像" in text or "mirror" in text.lower()
    assert "北京时间" in text or "Asia/Shanghai" in text
    assert "自来熟" in text
    assert "本轮对方只发了一半" in text
    assert quality_engine._language_valid("hi 你好 mixed", "auto") is True
    assert quality_engine._language_valid("hello world", "mirror") is True


def test_living_companion_examples_filter_allows_auto():
    rows = [{"user_line": "你好呀", "persona_line": "刚打开这个软件"}]
    assert persona_context._examples_for_language(rows, "auto") == rows
    assert persona_context._examples_for_language(rows, "mirror") == rows


def test_legacy_penpal_prompt_unchanged():
    legacy = {
        "id": "f2",
        "name": "Alice",
        "archetype_id": "penpal_en",
        "reply_language": "en",
    }
    assert prompt_composer.is_living_companion(legacy) is False
    composed = prompt_composer.compose_prompt(None, legacy, user_text="hello")
    assert "foreign pen pal" in composed.text.lower()
