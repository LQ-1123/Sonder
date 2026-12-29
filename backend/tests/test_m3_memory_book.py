"""M3 · F4 记忆本「TA 眼里的你」按条查看/修改/删除、防回写、并发竞态与多用户隔离测试。"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.jobs import DurableJobQueue
from app.v2.db import DB
from app.v2.memory import MemoryManager
from app.v3 import (
    account_deletion,
    accounts,
    character_memory,
    memory_book,
    memory_projection,
    penpal,
    prompt_composer,
)
from app.v3.identity import reset_current_user, set_current_user
from app.v3.schema import ensure_schema
from app.v3.security import register_user


class _StubLLM:
    uses_mock = False

    def __init__(self, payload: dict, *, gate: asyncio.Event | None = None, entered: asyncio.Event | None = None) -> None:
        self.payload = payload
        self.gate = gate
        self.entered = entered

    async def complete_json(self, messages, **kwargs):
        if self.entered is not None:
            self.entered.set()
        if self.gate is not None:
            await self.gate.wait()
        return json.dumps(self.payload, ensure_ascii=False)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_EMAIL_CODE_AUTH", "0")
    monkeypatch.setenv("SE_REQUIRE_AUTH", "0")
    monkeypatch.setenv("SE_SINGLE_PENPAL_MODE", "1")
    db = DB(str(tmp_path / "m3_memory.db"))
    db.init()
    ensure_schema(db, seed=False)
    accounts.ensure_accounts_schema(db)
    penpal.ensure_schema(db)
    memory_book.ensure_schema(db)
    memory_projection.ensure_schema(db)
    character_memory.ensure_tables(db)
    account_deletion.ensure_schema(db)

    user_a = register_user(db, "dev_m3_a", "Alice")
    user_b = register_user(db, "dev_m3_b", "Bob")
    created_a = penpal.create_and_lock(
        db,
        user_a["user_id"],
        {
            "nickname": "Lukas",
            "country": "Germany",
            "city": "Berlin",
            "language": "de",
            "personality": "冷静直接",
            "occupation": "建筑设计师",
            "request_id": "m3-a",
        },
    )
    created_b = penpal.create_and_lock(
        db,
        user_b["user_id"],
        {
            "nickname": "Hana",
            "country": "Japan",
            "city": "Tokyo",
            "language": "ja",
            "personality": "温和细致",
            "occupation": "咖啡师",
            "request_id": "m3-b",
        },
    )

    app = FastAPI()
    app.state.v2 = SimpleNamespace(db=db)
    app.include_router(memory_book.router)

    headers_a = {"X-User-Id": user_a["user_id"], "X-User-Token": user_a["token"]}
    headers_b = {"X-User-Id": user_b["user_id"], "X-User-Token": user_b["token"]}
    with TestClient(app) as http:
        yield SimpleNamespace(
            http=http,
            db=db,
            user_a=user_a,
            user_b=user_b,
            headers_a=headers_a,
            headers_b=headers_b,
            friend_a=created_a["penpal"]["friend"],
            persona_a_id=created_a["penpal"]["persona_id"],
            friend_b=created_b["penpal"]["friend"],
        )
    db.close()


def test_crud_privacy_safe_tombstone_and_prompt_removal(env):
    secret_fact = "SensitiveAllergyToPeanutsXYZ"
    # 1. 通过 after_turn 自动提炼写入一条敏感记忆 + 一条兴趣 + 一条待跟进
    db = env.db
    fid = env.friend_a["id"]
    uid = env.user_a["user_id"]
    db.add_message(fid, "user", f"I have {secret_fact} and love vinyl records and have an exam next week.")

    llm = _StubLLM({
        "fact_sheet": {
            "profile": {"city": "Shanghai", "major_or_job": "", "routine": "", "nickname": ""},
            "interests": ["vinyl records"],
            "language_profile": {"target": "de", "weaknesses": []},
            "recent_events": [secret_fact],
        },
        "shared_episodes": [f"2026-12-29: {secret_fact}"],
        "open_loops": [{"event": "期末考试", "follow_up_after": "2026-12-30T10:00:00+00:00", "status": "pending"}],
    })
    mgr = MemoryManager(db, llm)
    tok = set_current_user(uid)
    try:
        asyncio.run(mgr.after_turn(env.friend_a))
    finally:
        reset_current_user(tok)

    # 同时往 character_facts 和 background_jobs 写入关联副本，验证删除同步清理
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO character_facts(id,persona_id,user_id,key,value,kind,scope,ttl_hours,valid_from,expires_at,source_ref,created_at) "
            "VALUES ('cf_secret',?,?,'note',?,'detail','relationship',24,'2026-01-01T00:00:00+00:00','2099-01-01T00:00:00+00:00','chat:1','2026-12-29T00:00:00+00:00')",
            (env.persona_a_id, uid, secret_fact),
        )
    queue = DurableJobQueue(db.conn, lock=db._lock)
    queue.enqueue(
        "followup",
        {"user_id": uid, "friend_id": fid, "event": "期末考试", "follow_up_after": "2026-12-30T10:00:00+00:00"},
        dedupe_key="followup:m3-test",
    )

    # 2. 按条查询接口返回稳定 ID 与来源
    listed = env.http.get("/api/v3/memories", headers=env.headers_a)
    assert listed.status_code == 200, listed.text
    items = listed.json()["items"]
    secret_items = [it for it in items if secret_fact in it["content"]]
    loop_items = [it for it in items if it["category"] == "open_loop"]
    assert len(secret_items) >= 1
    assert secret_items[0]["source"] == "auto"
    assert len(loop_items) == 1

    # 3. 删除敏感记忆与待跟进事项
    for it in secret_items:
        resp = env.http.delete(f"/api/v3/memories/{it['id']}", headers=env.headers_a)
        assert resp.status_code == 200
    resp_loop = env.http.delete(f"/api/v3/memories/{loop_items[0]['id']}", headers=env.headers_a)
    assert resp_loop.status_code == 200

    # 4. 墓碑表中绝不保存被删原文，但存在不可逆哈希
    tomb_rows = [dict(r) for r in db.conn.execute("SELECT * FROM user_memory_tombstones WHERE user_id=?", (uid,))]
    assert len(tomb_rows) >= 2
    assert secret_fact not in json.dumps(tomb_rows, ensure_ascii=False)

    # 5. 所有副本（fact_sheet / shared_episodes / open_loops / character_facts / background_jobs / prompt）均不再包含被删内容
    tok = set_current_user(uid)
    try:
        fresh_friend = db.get_friend(fid)
        fresh_profile = db.get_profile()
        ctx_text = mgr.build_context(fresh_friend)
        composed = prompt_composer.compose_prompt(db, fresh_friend, memory_context=ctx_text).text
    finally:
        reset_current_user(tok)

    assert secret_fact not in json.dumps(fresh_profile, ensure_ascii=False)
    assert secret_fact not in json.dumps(fresh_friend["shared_episodes"], ensure_ascii=False)
    assert secret_fact not in ctx_text
    assert secret_fact not in composed
    assert fresh_friend["open_loops"] == []
    assert db.conn.execute("SELECT COUNT(*) FROM character_facts WHERE id='cf_secret'").fetchone()[0] == 0
    assert db.conn.execute("SELECT COUNT(*) FROM background_jobs WHERE dedupe_key='followup:m3-test'").fetchone()[0] == 0

    # 6. 后续新一轮 after_turn 再次提炼出相同内容（即便换了日期前缀或换分类）→ 必须被墓碑拦截，绝不回写
    db.add_message(fid, "user", "Just chatting about daily stuff.")
    llm_retry = _StubLLM({
        "fact_sheet": {
            "profile": {},
            "interests": [secret_fact],  # 换分类尝试回写
            "language_profile": {"target": "de", "weaknesses": []},
            "recent_events": [secret_fact],
        },
        "shared_episodes": [f"2026-12-30: {secret_fact}"],  # 换日期前缀尝试回写
        "open_loops": [{"event": "期末考试", "follow_up_after": "2026-12-31T10:00:00+00:00", "status": "pending"}],
    })
    tok = set_current_user(uid)
    try:
        asyncio.run(MemoryManager(db, llm_retry).after_turn(fresh_friend))
        after_items = env.http.get("/api/v3/memories", headers=env.headers_a).json()["items"]
        after_ctx = mgr.build_context(db.get_friend(fid))
    finally:
        reset_current_user(tok)

    assert all(secret_fact not in it["content"] for it in after_items)
    assert all(it["category"] != "open_loop" for it in after_items)
    assert secret_fact not in after_ctx


@pytest.mark.asyncio
async def test_inflight_extraction_cannot_resurrect_deleted_memory(env):
    db = env.db
    fid = env.friend_a["id"]
    uid = env.user_a["user_id"]
    db.add_message(fid, "user", "I live in Nanjing and play chess.")

    # 先创建一条记忆
    created = env.http.post(
        "/api/v3/memories",
        json={"category": "interest", "content": "chess"},
        headers=env.headers_a,
    ).json()["item"]

    # 启动一个在途的后台 after_turn（停在 LLM await 上）
    entered = asyncio.Event()
    release = asyncio.Event()
    slow_llm = _StubLLM(
        {
            "fact_sheet": {"profile": {}, "interests": ["chess", "board games"], "language_profile": {"target": "de", "weaknesses": []}, "recent_events": []},
            "shared_episodes": [],
            "open_loops": [],
        },
        gate=release,
        entered=entered,
    )
    mgr = MemoryManager(db, slow_llm)
    tok = set_current_user(uid)
    try:
        task = asyncio.create_task(mgr.after_turn(env.friend_a))
        await asyncio.wait_for(entered.wait(), 2.0)

        # 在途期间用户删除了 "chess"
        del_resp = env.http.delete(f"/api/v3/memories/{created['id']}", headers=env.headers_a)
        assert del_resp.status_code == 200

        # 放行在途提炼任务完成写回
        release.set()
        await task
    finally:
        reset_current_user(tok)

    items = env.http.get("/api/v3/memories", headers=env.headers_a).json()["items"]
    contents = [it["content"] for it in items]
    # 被删的 chess 以及同批在途读取旧消息产出的 interest 均不得在删后回写
    assert "chess" not in contents
    assert "board games" not in contents


def test_user_edited_memory_not_overwritten_by_auto_extraction(env):
    db = env.db
    fid = env.friend_a["id"]
    uid = env.user_a["user_id"]
    db.add_message(fid, "user", "I live in Shanghai.")

    tok = set_current_user(uid)
    try:
        asyncio.run(MemoryManager(db, _StubLLM({
            "fact_sheet": {"profile": {"city": "Shanghai"}, "interests": [], "language_profile": {"target": "de", "weaknesses": []}, "recent_events": []},
            "shared_episodes": [],
            "open_loops": [],
        })).after_turn(env.friend_a))
    finally:
        reset_current_user(tok)

    city_item = next(
        it for it in env.http.get("/api/v3/memories", headers=env.headers_a).json()["items"]
        if it["slot_key"] == "profile:city"
    )
    assert city_item["content"] == "Shanghai"

    # 用户把城市修改为 Hangzhou
    patched = env.http.patch(
        f"/api/v3/memories/{city_item['id']}",
        json={"content": "Hangzhou"},
        headers=env.headers_a,
    )
    assert patched.status_code == 200
    assert patched.json()["item"]["content"] == "Hangzhou"
    assert patched.json()["item"]["user_edited"] is True

    # 后续自动提炼试图把 city 改回 Shanghai 或覆盖为 Beijing → 必须保留用户修改的 Hangzhou
    db.add_message(fid, "user", "Talked about travel.")
    tok = set_current_user(uid)
    try:
        asyncio.run(MemoryManager(db, _StubLLM({
            "fact_sheet": {"profile": {"city": "Beijing"}, "interests": ["Shanghai"], "language_profile": {"target": "de", "weaknesses": []}, "recent_events": []},
            "shared_episodes": [],
            "open_loops": [],
        })).after_turn(env.friend_a))
        profile_now = db.get_profile()
    finally:
        reset_current_user(tok)

    items_now = env.http.get("/api/v3/memories", headers=env.headers_a).json()["items"]
    city_after = next(it for it in items_now if it["slot_key"] == "profile:city")
    assert city_after["content"] == "Hangzhou"
    assert profile_now["fact_sheet"]["profile"]["city"] == "Hangzhou"
    # 旧的错误值 Shanghai 也被墓碑拦截，不能以其他分类重新冒出来
    assert all(it["content"] != "Shanghai" for it in items_now)


def test_cross_user_isolation_and_account_deletion_cleanup(env):
    item_a = env.http.post(
        "/api/v3/memories",
        json={"category": "interest", "content": "rock climbing"},
        headers=env.headers_a,
    ).json()["item"]

    # 用户 B 无法按 friend_id 读取、修改或删除用户 A 的记忆
    assert env.http.get(f"/api/v3/memories?friend_id={env.friend_a['id']}", headers=env.headers_b).status_code == 404
    assert env.http.patch(f"/api/v3/memories/{item_a['id']}", json={"content": "hacked"}, headers=env.headers_b).status_code == 404
    assert env.http.delete(f"/api/v3/memories/{item_a['id']}", headers=env.headers_b).status_code == 404

    # 删一条留下墓碑，然后执行账号注销清理 → items 与 tombstones 均应清零
    item_a2 = env.http.post(
        "/api/v3/memories",
        json={"category": "interest", "content": "jazz"},
        headers=env.headers_a,
    ).json()["item"]
    assert env.http.delete(f"/api/v3/memories/{item_a2['id']}", headers=env.headers_a).status_code == 200

    uid = env.user_a["user_id"]
    fid = env.friend_a["id"]
    with env.db._lock, env.db.conn:
        env.db.conn.execute("INSERT INTO account_deleted_friends VALUES (?,?)", (fid, uid))
        account_deletion._erase_rows(env.db, uid)

    assert env.db.conn.execute("SELECT COUNT(*) FROM user_memory_items WHERE user_id=?", (uid,)).fetchone()[0] == 0
    assert env.db.conn.execute("SELECT COUNT(*) FROM user_memory_tombstones WHERE user_id=?", (uid,)).fetchone()[0] == 0
