"""The chat/call boundary preserves real turns, facts and playback evidence."""
from types import SimpleNamespace
import asyncio
import json

import pytest

from app.v2.chat_service import ChatService
from app.v3 import behavior, persona_context, prompt_composer
from app.v2.db import DB
from app.v3.schema import ensure_schema


@pytest.fixture
def quality_chat(tmp_path, monkeypatch):
    database = DB(str(tmp_path / "quality-chat.db"))
    database.init()
    ensure_schema(database, seed=False)
    database.conn.execute("INSERT INTO personas(id,nickname) VALUES ('p_mara','Mara')")
    database.conn.commit()
    friend = database.create_friend({"name": "Mara", "persona_id": "p_mara", "reply_language": "en"})
    chat = ChatService(SimpleNamespace(llm=SimpleNamespace(uses_mock=False)), database,
                       SimpleNamespace(build_context=lambda *a, **k: ""), None, None, None)
    monkeypatch.setenv("SE_CHARACTER_QUALITY", "1")
    monkeypatch.setenv("SE_QUALITY_CHAT_MODE", "sync")
    from app.v3 import quality_engine as module
    monkeypatch.setattr(module, "record_trace", lambda *a, **k: None)
    monkeypatch.setattr(module, "generate", None)
    yield chat, friend, database, module
    database.close()


@pytest.mark.asyncio
async def test_chat_quality_receives_full_recent_history_and_original_query(quality_chat):
    chat, friend, database, engine = quality_chat
    history = [{"sender": "user" if i % 2 == 0 else "friend", "transcript": "完整内容" + str(i)} for i in range(24)]
    captured = []

    async def generate(llm, **kwargs):
        captured.append(kwargs)
        return SimpleNamespace(status="accepted", text="I made cinnamon tea.", proposed_facts=[], trace={})

    engine.generate = generate
    reply = await chat._llm_reply(friend, "你刚才喝了什么？", history, [])
    assert reply == "I made cinnamon tea."
    context = captured[0]["context"]
    assert captured[0]["channel"] == "chat"
    assert context["query"] == "你刚才喝了什么？"
    assert len(context["history"]) == 20
    assert context["history"][0]["content"] == "完整内容4"
    assert isinstance(context["persona"], dict)
    assert isinstance(context["known_facts"], dict)


@pytest.mark.asyncio
async def test_failed_quality_never_becomes_a_successful_mock_reply(quality_chat):
    chat, friend, database, engine = quality_chat

    async def generate(*args, **kwargs):
        return SimpleNamespace(status="unavailable", text="", proposed_facts=[], reason="timeout", trace={})

    engine.generate = generate
    with pytest.raises(RuntimeError, match="model-unavailable"):
        await chat._llm_reply(friend, "hi", [], [])
    assert database.recent_messages(friend["id"], 20) == []


@pytest.mark.asyncio
async def test_missing_model_requires_explicit_offline_demo_in_quality_mode(quality_chat, monkeypatch):
    chat, friend, database, engine = quality_chat
    monkeypatch.setenv("SE_CHARACTER_OFFLINE_DEMO", "0")
    chat.engines.llm.uses_mock = True
    with pytest.raises(RuntimeError, match="model-unavailable"):
        await chat._llm_reply(friend, "hi", [], [])
    assert database.recent_messages(friend["id"], 20) == []


@pytest.mark.asyncio
async def test_new_details_commit_only_after_the_actual_friend_message_is_saved(quality_chat, monkeypatch):
    from app.v3 import character_memory

    chat, friend, database, engine = quality_chat
    proposed = [{"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}]
    captured = []

    async def generate(*args, **kwargs):
        return SimpleNamespace(status="accepted", text="I made cinnamon tea.", proposed_facts=proposed, trace={})

    def commit(db, persona, facts, **kwargs):
        message_id = kwargs["source_ref"].removeprefix("chat:")
        row = db.conn.execute("SELECT * FROM messages WHERE id=?", (message_id,)).fetchone()
        assert row is not None and row["sender"] == "friend"
        captured.append((persona, facts, kwargs))
        return ["stored-fact"]

    async def store(friend, display, speech, **kwargs):
        assert captured == []
        return database.add_message(friend["id"], "friend", display, msg_type="text",
                                    reply_to_message_id=kwargs.get("reply_to", ""))

    engine.generate = generate
    monkeypatch.setattr(character_memory, "commit_details", commit)
    monkeypatch.setattr(chat, "store_friend_voice", store)
    monkeypatch.setattr(chat, "_maybe_refer", lambda *a: _empty())
    monkeypatch.setattr(chat, "_maybe_ad_message", lambda *a: _empty())
    monkeypatch.setattr(chat, "_schedule_memory", lambda *a: None)
    monkeypatch.setattr(chat, "spawn_bg", lambda coro: coro.close())
    result = await chat._handle_user_text(friend, "What did you drink?", msg_type="text")
    assert captured[0][1] == proposed
    assert captured[0][2]["source_ref"] == "chat:" + result["friend_messages"][0]["id"]


async def _empty():
    return None


@pytest.mark.asyncio
async def test_saved_text_details_are_committed_before_waiting_for_audio(quality_chat, monkeypatch):
    from app.v3 import character_memory

    chat, friend, database, engine = quality_chat
    observed = []

    async def generate(*args, **kwargs):
        return SimpleNamespace(status="accepted", text="I made cinnamon tea.", trace={}, proposed_facts=[
            {"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}])

    async def synth(*args, **kwargs):
        observed.append(character_memory.context_for(database, "p_mara")["facts"])
        return None, 0

    engine.generate = generate
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "0")
    monkeypatch.setattr(chat, "_synth_friend_audio", synth)
    monkeypatch.setattr(chat, "_maybe_refer", lambda *a: _empty())
    monkeypatch.setattr(chat, "_maybe_ad_message", lambda *a: _empty())
    monkeypatch.setattr(chat, "_schedule_memory", lambda *a: None)
    monkeypatch.setattr(chat, "spawn_bg", lambda coro: coro.close())
    await chat._handle_user_text(friend, "What did you drink?", msg_type="text")
    assert observed[0] and observed[0][0]["value"] == "I made cinnamon tea"


@pytest.mark.asyncio
async def test_speech_plans_once_before_streaming_and_exposes_pending_facts(quality_chat, monkeypatch):
    from app.v3 import call_runtime

    chat, friend, database, engine = quality_chat
    facts = [{"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}]
    events = []

    async def plan(llm, **kwargs):
        events.append("planned")
        assert kwargs["context"]["history"][0]["content"] == "What did you drink?"
        return {"status": "accepted", "directive": "Answer with the drink", "facts": facts, "trace": {}}

    async def stream(messages, **kwargs):
        assert events == ["planned"]
        assert "Answer with the drink" in messages[0]["content"]
        yield "I made cinnamon tea. "
        yield "It was warm."

    async def synth(*args, **kwargs):
        return {"url": "/audio/test.wav", "duration_ms": 100}

    monkeypatch.setattr(engine, "plan_speech", plan)
    chat.engines.llm.stream_chat = stream
    monkeypatch.setattr(chat, "_synth_sentence", synth)
    items = [item async for item in call_runtime.reply_audio(chat, friend, "What did you drink?",
             [{"role": "user", "content": "What did you drink?"}])]
    assert [item["text"] for item in items] == ["I made cinnamon tea.", "It was warm."]
    assert items[0]["quality"]["facts"] == facts
    assert database.conn.execute("SELECT COUNT(*) FROM character_facts").fetchone()[0] == 0


def test_speech_details_commit_only_on_owner_playback_ack(quality_chat):
    from app.v3.call_runtime import CallRuntime
    from app.v3 import character_memory

    chat, friend, database, engine = quality_chat
    facts = [{"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}]
    runtime = CallRuntime(user_id="owner")
    quality = {"facts": facts, "context": {"persona": {"id": "p_mara"}, "user_id": "owner"}, "trace": {}}
    runtime.begin_turn("one", "What did you drink?")
    runtime.offer_audio("a", "one", "I made cinnamon tea.", 0, quality=quality)
    assert not character_memory.context_for(database, "p_mara")["facts"]
    assert not runtime.acknowledge("a", "one", db=database, source_ref="call:c:one", user_id="stranger")
    assert runtime.acknowledge("a", "one", db=database, source_ref="call:c:one", user_id="owner")
    remembered = character_memory.context_for(database, "p_mara")["facts"]
    assert remembered[0]["value"] == "I made cinnamon tea"
    assert not runtime.acknowledge("a", "one", db=database, source_ref="call:c:one", user_id="owner")
    assert database.conn.execute("SELECT COUNT(*) FROM character_facts").fetchone()[0] == 1
    runtime.begin_turn("two", "And then?")
    runtime.offer_audio("b", "two", "I ate an apple.", 0, quality={**quality, "facts": [
        {"key": "food", "value": "I ate an apple", "kind": "detail", "scope": "character"}]})
    runtime.interrupt()
    assert not runtime.acknowledge("b", "two", db=database, source_ref="call:c:two", user_id="owner")
    assert database.conn.execute("SELECT COUNT(*) FROM character_facts").fetchone()[0] == 1


@pytest.mark.asyncio
async def test_concurrent_user_replies_keep_their_own_pending_details(quality_chat, monkeypatch):
    from app.v3 import character_memory
    from app.v3.identity import set_current_user, reset_current_user

    chat, first_friend, database, engine = quality_chat
    token = set_current_user("other-user")
    try:
        other_friend = database.create_friend({"name": "Mara", "persona_id": "p_mara", "reply_language": "en"})
    finally:
        reset_current_user(token)
    started = []
    both_started = asyncio.Event()

    async def generate(llm, **kwargs):
        context = kwargs["context"]
        value = "I call you tea buddy" if context["user_id"] == "local" else "I call you shelf buddy"
        started.append(value)
        if len(started) == 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), 1)
        return SimpleNamespace(status="accepted", text=value + ".", trace={}, proposed_facts=[{
            "key": "nickname_for_user", "value": value, "kind": "detail", "scope": "relationship"}])

    async def store(friend, display, speech, **kwargs):
        return database.add_message(friend["id"], "friend", display, msg_type="text")

    async def turn(user, friend):
        token = set_current_user(user)
        try:
            return await chat._handle_user_text(friend, "What do you call me?", msg_type="text")
        finally:
            reset_current_user(token)

    engine.generate = generate
    monkeypatch.setattr(chat, "store_friend_voice", store)
    monkeypatch.setattr(chat, "_maybe_refer", lambda *a: _empty())
    monkeypatch.setattr(chat, "_maybe_ad_message", lambda *a: _empty())
    monkeypatch.setattr(chat, "_schedule_memory", lambda *a: None)
    monkeypatch.setattr(chat, "spawn_bg", lambda coro: coro.close())
    await asyncio.gather(turn("local", first_friend), turn("other-user", other_friend))
    local = character_memory.context_for(database, "p_mara", user_id="local")["facts"]
    other = character_memory.context_for(database, "p_mara", user_id="other-user")["facts"]
    assert [fact["value"] for fact in local] == ["I call you tea buddy"]
    assert [fact["value"] for fact in other] == ["I call you shelf buddy"]


def test_unspecified_turn_index_uses_the_actual_friend_turns(monkeypatch):
    captured = []
    original = behavior.choose_behavior

    def choose(value, **kwargs):
        captured.append(value)
        return original(value, **kwargs)

    monkeypatch.setattr(behavior, "choose_behavior", choose)
    persona_context.build_turn_plan(None, {"total_turns": 9}, "hello")
    assert captured[-1].turn_index == 9
    assert not captured[-1].is_first_turn
    persona_context.build_turn_plan(None, {"total_turns": 9}, "hello", turn_index=0)
    assert captured[-1].is_first_turn


def test_call_turn_plan_uses_call_history_instead_of_friend_chat_count(monkeypatch):
    captured = []

    def build(*args, **kwargs):
        captured.append(kwargs["turn_index"])

    monkeypatch.setattr(persona_context, "build_call_plan", build)
    chat = object.__new__(ChatService)
    history = [{"role": "user", "content": "first"},
               {"role": "assistant", "content": "heard"},
               {"role": "user", "content": "current"}]
    chat._call_turn_plan({"total_turns": 90}, "current", history=history)
    assert captured == [1]
    chat._call_turn_plan({"total_turns": 90}, "current", history=history, turn_index=35)
    assert captured[-1] == 35


@pytest.mark.parametrize("mode", ["text", "call"])
def test_character_card_keeps_configured_concerns_goals_and_public_boundaries(mode):
    plan = SimpleNamespace(persona={"nickname": "Mara", "ai_config": {"character_life": {
        "concerns": [{"key": "shelf", "text": "Fix the loose shelf", "visibility": "public"}],
        "small_goals": ["Read a few pages"],
        "public_boundaries": ["Keep family details private"],
    }}})
    card = prompt_composer.compose_prompt(None, {"name": "Mara"}, plan=plan, mode=mode).module("character_card").text
    assert "Fix the loose shelf" in card
    assert "Read a few pages" in card
    assert "Keep family details private" in card


def test_budget_compresses_repeated_instructions_before_losing_the_asked_fact(monkeypatch):
    fact = "- DONE: I sent the repair request to the landlord on Tuesday; the shelf is still loose."
    plan = SimpleNamespace(persona={"nickname": "Mara"},
                           life_block="[Your life: things that already happened]\n" + fact)
    friend = {"name": "Mara", "total_turns": 8}
    full = prompt_composer.compose_prompt(None, friend, user_text="What happened with the shelf?", plan=plan)
    monkeypatch.setattr(prompt_composer, "MAX_TEXT_CHARS", len(full.text) - 100)
    limited = prompt_composer.compose_prompt(None, friend, user_text="What happened with the shelf?", plan=plan)
    assert fact in limited.text
    assert len(limited.text) <= prompt_composer.MAX_TEXT_CHARS


def test_unstructured_memory_never_ends_with_a_partial_fact():
    memory = "- Sent the repair request.\n- " + "A long unrelated fact. " * 15
    result = prompt_composer._trim_memory_context(memory, 80)
    assert result == "- Sent the repair request."


def test_memory_can_be_rebudgeted_without_losing_complete_inline_sections():
    memory = "[SharedEpisodes]\n- Yesterday: kept the bookmark.\n[OpenLoops]\n- Ask about the interview."
    once = prompt_composer._trim_memory_context(memory, 160)
    assert prompt_composer._trim_memory_context(once, 160) == once


@pytest.mark.parametrize("mode", ["text", "call"])
def test_fact_policy_allows_approved_ordinary_details_without_inventing_shared_history(mode):
    prompt = prompt_composer.compose_prompt(None, {"name": "Mara"}, mode=mode)
    rules = prompt.module("global").text.lower()
    assert "approved" in rules
    assert "shared" in rules
    assert "only recorded life facts are true" not in prompt.text.lower()
    assert "never invent others" not in prompt.text.lower()


@pytest.mark.parametrize("mode", ["text", "call"])
def test_character_life_card_and_quality_context_do_not_expose_another_relationship(mode):
    persona = {"id": "p_mara", "nickname": "Mara", "ai_config": {"character_life": {
        "concerns": [{"text": "Public shelf repair", "scope": "character"},
                     {"text": "Secret birthday for A", "scope": "relationship", "user_id": "user-a"}],
        "small_goals": [{"text": "Read a few pages", "scope": "character"}],
    }}}
    plan = SimpleNamespace(persona=persona, persona_id="p_mara", user_id="user-b")
    friend = {"name": "Mara"}
    card = prompt_composer.compose_prompt(None, friend, mode=mode, plan=plan).module("character_card").text
    assert "Public shelf repair" in card
    assert "Secret birthday for A" not in card
    chat = object.__new__(ChatService)
    context = chat._quality_context(friend, "hi", [], plan, channel="call" if mode == "call" else "chat")
    assert "Secret birthday for A" not in json.dumps(context, default=str)


@pytest.mark.asyncio
async def test_image_reply_quality_receives_actual_photo_and_forbids_new_character_details(quality_chat, tmp_path):
    from app.v2.media_store import MediaStore

    chat, friend, database, engine = quality_chat
    chat.media = MediaStore(str(tmp_path))
    image_path = tmp_path / "photo.png"
    image_path.write_bytes(b"actual uploaded image")
    chat.media.path_for = lambda name: str(image_path)
    captured = []

    async def generate(llm, **kwargs):
        captured.append(kwargs)
        return SimpleNamespace(status="accepted", text="The red handle stands out.", proposed_facts=[], trace={})

    engine.generate = generate
    reply = await chat._llm_reply_with_image(friend, "What do you think?", [], [], "photo.png")
    assert reply == "The red handle stands out."
    assert captured[0]["context"]["images"] == ["data:image/png;base64,YWN0dWFsIHVwbG9hZGVkIGltYWdl"]
    assert captured[0]["context"]["user_text"] == "What do you think?"
    assert captured[0]["allow_new_details"] is False
    assert captured[0]["channel"] == "chat"


@pytest.mark.asyncio
async def test_failed_image_quality_never_falls_back_to_fake_photo_praise(quality_chat, tmp_path):
    chat, friend, database, engine = quality_chat
    image_path = tmp_path / "photo.png"
    image_path.write_bytes(b"actual uploaded image")
    chat.media = SimpleNamespace(path_for=lambda name: str(image_path), mime_for=lambda name: "image/png")

    async def generate(llm, **kwargs):
        return SimpleNamespace(status="unavailable", text="", proposed_facts=[], reason="model failure", trace={})

    engine.generate = generate
    with pytest.raises(RuntimeError, match="model-unavailable"):
        await chat._llm_reply_with_image(friend, "What is this?", [], [], "photo.png")


@pytest.mark.asyncio
async def test_image_reply_records_quality_trace_after_the_friend_message_is_saved(quality_chat, tmp_path, monkeypatch):
    from app.v2.media_store import MediaStore
    from backend.tests.test_v2_image import PNG_BYTES

    chat, friend, database, engine = quality_chat
    chat.media = MediaStore(str(tmp_path))
    traces = []

    async def generate(llm, **kwargs):
        return SimpleNamespace(status="accepted", text="The red handle stands out.", proposed_facts=[], trace={})

    def record(db, result, **kwargs):
        source = kwargs["source_ref"].removeprefix("chat:")
        row = db.conn.execute("SELECT transcript FROM messages WHERE id=?", (source,)).fetchone()
        assert row[0] == "The red handle stands out."
        traces.append(kwargs)

    async def synth(*args, **kwargs):
        return None, 0

    engine.generate = generate
    monkeypatch.setattr(engine, "record_trace", record)
    monkeypatch.setattr(chat, "_synth_friend_audio", synth)
    monkeypatch.setattr(chat, "_maybe_refer", lambda *a: _empty())
    monkeypatch.setattr(chat, "_schedule_memory", lambda *a: None)
    monkeypatch.setattr(chat, "spawn_bg", lambda coro: coro.close())
    result = await chat._handle_image(friend["id"], PNG_BYTES, "photo.png", "image/png", "What is this?")
    assert traces[0]["source_ref"] == "chat:" + result["friend_messages"][0]["id"]
    assert database.conn.execute("SELECT COUNT(*) FROM character_facts").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_legacy_call_plans_with_full_history_and_never_commits_details(quality_chat, tmp_path, monkeypatch):
    import wave

    chat, friend, database, engine = quality_chat
    for i in range(24):
        database.add_message(friend["id"], "user" if i % 2 == 0 else "friend", "Earlier turn " + str(i))
    chat.audio = SimpleNamespace(audio_dir=str(tmp_path))
    path = tmp_path / "call.wav"
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        audio.writeframes(b"\0" * 320)
    captured = []

    async def plan(llm, **kwargs):
        captured.append(kwargs["context"])
        return {"status": "accepted", "directive": "Answer directly from the known context", "facts": []}

    async def stream(messages, **kwargs):
        assert "Answer directly from the known context" in messages[0]["content"]
        yield "A quiet evening."

    async def synth(*args, **kwargs):
        return {"path": str(path), "url": "/audio/call.wav", "duration_ms": 10}

    monkeypatch.setattr(engine, "plan_speech", plan)
    monkeypatch.setattr(chat, "_synth_sentence", synth)
    monkeypatch.setattr(chat, "_schedule_memory", lambda *a: None)
    chat.engines.llm.stream_chat = stream
    events = [item async for item in chat.handle_call_turn_stream(friend["id"], b"", "call.wav", transcript="How are you?")]
    assert len(captured[0]["history"]) == 20
    assert captured[0]["allow_new_details"] is False
    assert captured[0]["playback_ack"] is False
    assert events[-1]["type"] == "done"
    assert database.conn.execute("SELECT COUNT(*) FROM character_facts").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_conflicting_generated_details_are_rechecked_before_saving_either_message(quality_chat, monkeypatch):
    chat, friend, database, engine = quality_chat
    replies = iter(["I made cinnamon tea", "I made mint tea"])

    async def generate(llm, **kwargs):
        text = next(replies)
        return SimpleNamespace(status="accepted", text=text + ".", trace={}, proposed_facts=[{
            "key": "drink", "value": text, "kind": "detail", "scope": "character"}])

    async def synth(*args, **kwargs):
        return None, 0

    engine.generate = generate
    monkeypatch.setenv("SE_CHAT_TEXT_DEFAULT", "0")
    monkeypatch.setattr(chat, "_synth_friend_audio", synth)
    first = await chat._llm_reply(friend, "What did you drink?", [], [])
    second = await chat._llm_reply(friend, "What did you drink?", [], [])
    results = await asyncio.gather(
        chat.store_friend_voice(friend, first, generation=first),
        chat.store_friend_voice(friend, second, generation=second), return_exceptions=True)
    assert sum(isinstance(result, RuntimeError) for result in results) == 1
    saved = database.conn.execute("SELECT transcript FROM messages WHERE sender='friend'").fetchall()
    assert len(saved) == 1
    assert saved[0][0] in (str(first), str(second))


@pytest.mark.asyncio
async def test_fact_commit_failure_rolls_back_the_new_friend_message(quality_chat, monkeypatch):
    from app.v3 import character_memory

    chat, friend, database, engine = quality_chat

    async def generate(llm, **kwargs):
        return SimpleNamespace(status="accepted", text="I made cinnamon tea.", trace={}, proposed_facts=[{
            "key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}])

    def fail(*args, **kwargs):
        raise RuntimeError("write failed")

    engine.generate = generate
    reply = await chat._llm_reply(friend, "What did you drink?", [], [])
    monkeypatch.setattr(character_memory, "commit_details", fail)
    with pytest.raises(RuntimeError):
        await chat.store_friend_voice(friend, reply, generation=reply)
    assert not database.conn.execute("SELECT 1 FROM messages WHERE sender='friend'").fetchall()


@pytest.mark.asyncio
async def test_speech_reservation_blocks_conflicts_until_played_or_interrupted(quality_chat, monkeypatch):
    from app.v3 import call_runtime, character_memory

    chat, friend, database, engine = quality_chat
    facts = [{"key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}]

    async def plan(*args, **kwargs):
        return {"status": "accepted", "directive": "Mention the tea", "facts": facts}

    async def stream(*args, **kwargs):
        yield "I made cinnamon tea."

    async def synth(*args, **kwargs):
        return {"url": "/audio/tea.wav", "duration_ms": 100}

    monkeypatch.setattr(engine, "plan_speech", plan)
    monkeypatch.setattr(chat, "_synth_sentence", synth)
    chat.engines.llm.stream_chat = stream
    runtime = call_runtime.CallRuntime(user_id="local")
    runtime.begin_turn("one", "What did you drink?")
    items = [item async for item in call_runtime.reply_audio(chat, friend, "What did you drink?", [],
                                                            reservation_id="call:test:one")]
    pending = items[0]
    runtime.offer_audio("audio", "one", pending["text"], 0, quality=pending["quality"])
    runtime.finish_generation("one")
    other = [{**facts[0], "value": "I made mint tea"}]
    assert not character_memory.validate_details(database, {"id": "p_mara"}, other, user_id="other")
    assert not character_memory.context_for(database, "p_mara")["facts"]
    runtime.interrupt()
    assert character_memory.validate_details(database, {"id": "p_mara"}, other, user_id="other")
    assert database.conn.execute("SELECT COUNT(*) FROM character_detail_reservations").fetchone()[0] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("reserve_stage", ["before_write", "after_write"])
@pytest.mark.parametrize("repeat_cancellation", [False, True])
async def test_cancellation_while_reserving_waits_for_the_write_then_releases_it(
        quality_chat, monkeypatch, reserve_stage, repeat_cancellation):
    import threading
    from app.v3 import call_runtime, character_reservations

    chat, friend, database, engine = quality_chat
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    real_reserve = character_reservations.reserve_details

    def reserve(*args, **kwargs):
        try:
            result = real_reserve(*args, **kwargs) if reserve_stage == "after_write" else None
            entered.set()
            release.wait(2)
            return real_reserve(*args, **kwargs) if reserve_stage == "before_write" else result
        finally:
            finished.set()

    async def plan(*args, **kwargs):
        return {"status": "accepted", "directive": "Mention the tea", "facts": [{
            "key": "drink", "value": "I made cinnamon tea", "kind": "detail", "scope": "character"}]}

    monkeypatch.setattr(engine, "plan_speech", plan)
    monkeypatch.setattr(character_reservations, "reserve_details", reserve)
    stream = call_runtime.reply_audio(chat, friend, "What did you drink?", [], reservation_id="call:cancelled")
    task = asyncio.create_task(anext(stream))
    assert await asyncio.to_thread(entered.wait, 2)
    task.cancel()
    if repeat_cancellation:
        await asyncio.sleep(0)
        task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert await asyncio.to_thread(finished.wait, 2)
    await stream.aclose()
    assert database.conn.execute("SELECT COUNT(*) FROM character_detail_reservations").fetchone()[0] == 0
