import asyncio
from types import SimpleNamespace

import pytest

from app.v2.chat_service import ChatService
from app.v2.db import DB
from app.v3 import message_buffer, penpal
from app.v3.identity import reset_current_user, set_current_user


def _make_db(tmp_path):
    db = DB(tmp_path / "buf.db")
    db.init()
    penpal.ensure_schema(db)
    return db


def test_rule_completeness():
    assert message_buffer.evaluate_completeness_rules([]) == "incomplete"
    assert message_buffer.evaluate_completeness_rules(["我"]) == "incomplete"
    assert message_buffer.evaluate_completeness_rules(["那个"]) == "incomplete"
    assert message_buffer.evaluate_completeness_rules(["我刚才看到"]) == "incomplete"
    assert message_buffer.evaluate_completeness_rules(["因为", "昨天"]) == "incomplete"
    assert message_buffer.evaluate_completeness_rules(["你好"]) == "complete"
    assert message_buffer.evaluate_completeness_rules(["在吗"]) == "complete"
    assert message_buffer.evaluate_completeness_rules(["嗯"]) == "complete"
    assert message_buffer.evaluate_completeness_rules(["我", "喜欢", "你"]) == "complete"
    assert message_buffer.evaluate_completeness_rules(["a", "b", "c", "d", "e", "f"]) == "complete"


@pytest.mark.asyncio
async def test_llm_judge_context_and_timeout_fallback(tmp_path):
    db = _make_db(tmp_path)
    tok = set_current_user("u_buf_llm")
    try:
        res = penpal.quick_start_companion(db, "u_buf_llm", gender="female", request_id="r-llm")
        fid = res["penpal"]["friend_id"]
        db.add_message(fid, "friend", "怎么称呼你？", msg_type="text")
        message_buffer.enqueue_user_message(db, fid, "阿林", "c-1")

        class FakeFastLLM:
            uses_mock = False

            async def chat(self, messages, **kwargs):
                assert "怎么称呼你" in str(messages)
                return '{"status":"complete","reason":"answers question"}'

        ev = await message_buffer.evaluate_buffer(db, FakeFastLLM(), fid)
        assert ev["status"] == "complete"
        assert ev["judge"] == "llm"

        class FakeCompleteJsonLLM:
            uses_mock = False

            async def complete_json(self, messages, **kwargs):
                assert "怎么称呼你" in str(messages)
                return {"status": "complete", "reason": "direct answer"}

        ev_json = await message_buffer.evaluate_buffer(db, FakeCompleteJsonLLM(), fid)
        assert ev_json["status"] == "complete"
        assert ev_json["judge"] == "llm"

        class FakeSlowLLM:
            uses_mock = False

            async def chat(self, messages, **kwargs):
                await asyncio.sleep(3.5)
                return '{"status":"incomplete"}'

        ev_fb = await message_buffer.evaluate_buffer(db, FakeSlowLLM(), fid, timeout_s=0.05)
        assert ev_fb["status"] == "complete"
        assert ev_fb["judge"] == "fallback"
    finally:
        reset_current_user(tok)


@pytest.mark.asyncio
async def test_enqueue_idempotency_and_buffered_reply_turn_counting(tmp_path):
    db = _make_db(tmp_path)
    tok = set_current_user("u_buf_turn")
    try:
        res = penpal.quick_start_companion(db, "u_buf_turn", gender="female", request_id="r-turn")
        fid = res["penpal"]["friend_id"]

        m1, ins1 = message_buffer.enqueue_user_message(db, fid, "我", "cid-1")
        m1_dup, ins1_dup = message_buffer.enqueue_user_message(db, fid, "我", "cid-1")
        m2, _ = message_buffer.enqueue_user_message(db, fid, "喜欢", "cid-2")
        m3, _ = message_buffer.enqueue_user_message(db, fid, "你", "cid-3")
        assert ins1 is True and ins1_dup is False and m1["id"] == m1_dup["id"]

        class FakeStreamLLM:
            uses_mock = False

            async def stream_chat(self, messages, **kwargs):
                yield "你突然这么说，"
                yield "我还真愣了一下。"

        memory_calls = []

        class FakeMemory:
            def build_context(self, friend, review_expressions=None):
                return ""

            async def after_turn(self, friend, recent_messages=None):
                memory_calls.append(friend["id"])

        engines = SimpleNamespace(llm=FakeStreamLLM(), tts=None, stt=None)
        svc = ChatService(engines, db, FakeMemory(), None, None, None)
        before_user_rows = len([m for m in db.recent_messages(fid, 50) if m["sender"] == "user"])
        assert before_user_rows == 3

        events = [
            ev async for ev in svc.handle_buffered_reply_stream(
                fid, [m1["id"], m2["id"], m3["id"]], mode="normal"
            )
        ]
        done = [e for e in events if e["type"] == "done"][-1]
        assert done["total_turns"] == 1
        assert len([m for m in db.recent_messages(fid, 50) if m["sender"] == "user"]) == 3
        assert db.get_friend(fid)["total_turns"] == 1

        # 幂等重放同一批气泡
        replay = [
            ev async for ev in svc.handle_buffered_reply_stream(
                fid, [m1["id"], m2["id"], m3["id"]], mode="normal"
            )
        ]
        assert replay[-1]["type"] == "done"
        assert replay[-1]["friend_messages"][0]["id"] == done["friend_messages"][0]["id"]

        # incomplete_timeout 不增轮次、不触发 memory.after_turn
        m4, _ = message_buffer.enqueue_user_message(db, fid, "我刚才", "cid-4")
        memory_calls.clear()
        to_events = [
            ev async for ev in svc.handle_buffered_reply_stream(
                fid, [m4["id"]], mode="incomplete_timeout"
            )
        ]
        to_done = [e for e in to_events if e["type"] == "done"][-1]
        assert to_done["total_turns"] == 1
        assert db.get_friend(fid)["total_turns"] == 1
        assert memory_calls == []
    finally:
        reset_current_user(tok)
