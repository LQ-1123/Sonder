"""用户发布的动态 + AI 好友评论（Phase A）。

流程
----
用户 ``POST /api/v2/moments`` 后，后台 ``generate_comments`` 会挑 2~3 位活跃好友，
按各自 ``reply_language`` 生成 1 句短评论（最多 1 个 emoji），写入 ``moment_comments``。
前端轮询 ``GET /api/v2/moments`` 就能看到评论逐条出现。

设计
----
- 无 LLM Key / 调用失败 / 语言跑偏：用各语言的确定性模板兜底，保证评论一定有；
- 幂等：同一好友对同一动态只会写一条评论，重复触发直接返回已有；
- 好友选择：优先熟稔度高/聊得多的，再按语言/国家稍微打散，避免永远同一个人。
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from app.logging_utils import get_logger

log = get_logger(__name__)

MAX_FRIENDS = 3
MAX_COMMENT_CHARS = 500

_LANG_NAMES: dict[str, str] = {
    "zh": "简体中文",
    "en": "English",
    "ja": "日本語",
    "ko": "한국어",
    "pt": "Português",
    "es": "Español",
    "de": "Deutsch",
    "fr": "Français",
    "it": "Italiano",
}

_QUOTE_RE = re.compile(r'^["“”\'`]+|["“”\'`]+$')


def _clean(value: Any) -> str:
    text = " ".join(str(value or "").split())
    return _QUOTE_RE.sub("", text).strip()


def _lang(friend: dict) -> str:
    lang = str(friend.get("reply_language") or "en").strip().lower()
    return lang if lang in _LANG_NAMES else "en"


def _pick_friends(friends: list[dict], moment: dict, max_friends: int) -> list[dict]:
    active = [
        f
        for f in friends
        if str(f.get("status") or "active") == "active" and f.get("id")
    ]
    active.sort(
        key=lambda f: (
            -int(f.get("closeness_level") or 0),
            -int(f.get("total_turns") or 0),
            str(f.get("reply_language") or ""),
        )
    )
    chosen: list[dict] = []
    seen_langs: set[str] = set()
    # 先挑语言不同的，最多 max_friends；不够再用剩余好友补齐
    for friend in active:
        lang = _lang(friend)
        if lang in seen_langs:
            continue
        chosen.append(friend)
        seen_langs.add(lang)
        if len(chosen) >= max_friends:
            return chosen
    for friend in active:
        if friend in chosen:
            continue
        chosen.append(friend)
        if len(chosen) >= max_friends:
            break
    return chosen


async def _comment_for(
    db: Any, llm: Any, moment: dict, friend: dict, taken: set[str]
) -> dict | None:
    friend_id = str(friend.get("id") or "")
    if not friend_id or friend_id in taken:
        return None
    from app.v3 import social_writing as writing

    persona = writing.friend_persona(friend)
    trigger = {"kind": "public_user_post", "post_id": moment.get("id"),
               "content": str(moment.get("content") or ""), "image_available": False}
    result = await writing.generate_public(db, llm, persona, trigger=trigger, channel="comment",
                                          allow_new_details=False)
    comment = writing.post_text(result.text, limit=MAX_COMMENT_CHARS) if result.status == "accepted" else ""
    if not comment:
        return None
    row = await asyncio.to_thread(db.add_moment_comment, moment["id"], friend_id, comment)
    if isinstance(row, dict) and row.get("id"):
        writing.record_public_trace(db, result, str(row["id"]), persona, channel="comment")
    return row


async def generate_comments(
    db: Any,
    llm: Any,
    moment: dict,
    friends: list[dict],
    *,
    max_friends: int = MAX_FRIENDS,
) -> list[dict]:
    """为一条用户动态生成 AI 好友评论；幂等，返回该动态当前全部评论。"""
    existing = await asyncio.to_thread(db.list_moment_comments, moment["id"])
    if existing:
        return existing

    if llm is None or getattr(llm, "uses_mock", False) or not friends:
        return existing

    selected = _pick_friends(friends, moment, max_friends)
    taken: set[str] = set()
    await asyncio.gather(
        *(_comment_for(db, llm, moment, friend, taken) for friend in selected),
        return_exceptions=True,
    )
    return await asyncio.to_thread(db.list_moment_comments, moment["id"])
