"""Sonder v2 · 微信式分段消息缓冲、混合语义完整度判定与合并流式回复。

核心流程（方案 A）：
1. ``POST /api/v3/chat/{friend_id}/enqueue``：逐条独立气泡立即落库（幂等，不触发 LLM）；
2. ``POST /api/v3/chat/{friend_id}/evaluate-buffer``：先跑零延迟规则秒判，不确定短语再调轻量
   LLM（仅传最近 1 条 AI 消息 + 合并文本，``max_tokens=40``，超时 ``2.5s`` 安全回退 ``complete``）；
3. ``POST /api/v3/chat/{friend_id}/reply/stream``：合并整批未回复气泡流式生成回复（NDJSON），
   ``mode="normal"`` 只记 1 轮，``mode="incomplete_timeout"`` 不增轮次且跳过记忆提炼。
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.logging_utils import get_logger
from app.v3.calls import require_user
from app.v3.identity import current_user_id, reset_current_user, set_current_user

log = get_logger(__name__)

router = APIRouter(prefix="/api/v3/chat", tags=["chat-buffer"])

DEFAULT_INCOMPLETE_WAIT_SECONDS = 60
DEFAULT_LLM_JUDGE_TIMEOUT_S = 2.5

_SINGLE_DANGLING_WORDS = frozenset({"我", "你", "他", "她", "它", "这", "那", "咱"})

_DANGLING_PREFIX_OR_WORDS = frozenset({
    "那个", "就是", "其实", "等下", "等一下", "稍等", "话说", "我跟你说", "告诉你",
    "因为", "但是", "不过", "如果", "虽然", "所以", "而且", "然后", "顺便", "比如",
    "刚才", "突然", "好像", "本来", "我想问", "我想说",
})

_STANDALONE_COMPLETE = frozenset({
    "你好", "嗨", "哈喽", "在吗", "在", "嗯", "嗯嗯", "哦", "好", "好的", "行", "可以",
    "哈哈", "哈哈哈", "没事", "没关系", "晚安", "早安", "午安", "谢谢", "谢了", "多谢",
    "对", "对的", "是的", "不是", "没有", "知道", "知道了", "明白", "明白了", "收到",
    "再见", "拜拜", "ok", "hi", "hello", "hey", "yes", "no", "yeah", "nope", "thanks",
})

_DANGLING_END_CHARS = ("、", "，", ",", "：", ":", "—", "－", "-")
_TERMINAL_END_CHARS = ("。", "？", "?", "！", "!", "~", "～", "）", ")", "”", "\"")
_DANGLING_PHRASE_RE = re.compile(
    r"(刚才看到|刚刚看到|我想问你个|我想问你|我喜|我喜欢上|其实我|因为昨天|如果明天|我跟你讲|跟你说个|就是那个)$"
)
_COMPLETE_VERB_OBJECT_RE = re.compile(
    r"^(我喜欢你|我也喜欢你|我爱你|我想你|我同意|我懂了|我知道了|我没事|我到了|我睡了|我先睡了|我在家|我在忙|刚下班|刚吃完|吃过了|还没吃)$"
)
_OPEN_CLOSE_PAIRS = (("(", ")"), ("（", "）"), ("“", "”"), ("\"", "\""))


def combine_bubbles(bubbles: list[str]) -> str:
    """将多条连续短气泡合并为便于判断语义和喂给模型的自然文本。"""
    cleaned = [str(b or "").strip() for b in bubbles if str(b or "").strip()]
    if not cleaned:
        return ""
    if len(cleaned) == 1:
        return cleaned[0]
    # 全为短中文碎片（无句末标点且单条很短）时直接紧凑拼接，如 ["我", "喜欢", "你"] -> "我喜欢你"
    if all(
        len(part) <= 4 and not part.endswith(_TERMINAL_END_CHARS) and re.fullmatch(r"[\u4e00-\u9fff]+", part)
        for part in cleaned
    ):
        return "".join(cleaned)
    return " ".join(cleaned)


def _has_unclosed_pair(text: str) -> bool:
    for left, right in _OPEN_CLOSE_PAIRS:
        if left == right:
            if text.count(left) % 2 == 1:
                return True
        elif text.count(left) > text.count(right):
            return True
    return False


def evaluate_completeness_rules(
    bubbles: list[str],
) -> Literal["complete", "incomplete", "ambiguous"]:
    """Layer 1 零延迟规则判断：明显完整/明显残片秒判，边界口语交 Layer 2。"""
    cleaned = [str(b or "").strip() for b in bubbles if str(b or "").strip()]
    if not cleaned:
        return "incomplete"

    combined = combine_bubbles(cleaned)
    compact = re.sub(r"[\s。？！?!.,，、~～]+$", "", combined)
    lower_compact = compact.lower()

    # 防无限挂起上限：>= 6 条气泡或合并 >= 60 字且非悬空标点结尾 -> 视为完整
    if (len(cleaned) >= 6 or len(combined) >= 60) and not combined.endswith(_DANGLING_END_CHARS):
        return "complete"

    if _has_unclosed_pair(combined):
        return "incomplete"

    if combined.endswith(_DANGLING_END_CHARS):
        return "incomplete"

    if compact in _SINGLE_DANGLING_WORDS or lower_compact in _DANGLING_PREFIX_OR_WORDS:
        return "incomplete"

    if any(compact.startswith(prefix) and len(compact) <= len(prefix) + 2 for prefix in ("因为", "但是", "不过", "如果", "虽然", "所以")):
        return "incomplete"

    if _DANGLING_PHRASE_RE.search(compact):
        return "incomplete"

    if lower_compact in _STANDALONE_COMPLETE or _COMPLETE_VERB_OBJECT_RE.match(compact):
        return "complete"

    # 句末有明确终结标点且长度大于 1 字
    if combined.endswith(_TERMINAL_END_CHARS) and len(compact) >= 2:
        return "complete"

    # 较长中文/英文陈述句（>= 8 字符且未命中悬空规则）通常表达完整
    if len(compact) >= 8:
        return "complete"

    return "ambiguous"


def enqueue_user_message(
    db: Any,
    friend_id: str,
    text: str,
    client_message_id: str = "",
) -> tuple[dict[str, Any], bool]:
    """将单条用户气泡立即幂等写入 ``messages`` 表，不触发 LLM 回复。"""
    clean = str(text or "").strip()
    if not clean:
        raise ValueError("消息不能为空")
    cid = str(client_message_id or "").strip() or None
    owner = current_user_id()

    with db._lock:  # noqa: SLF001
        friend = db.get_friend(friend_id, owner_user_id=owner)
        if friend is None:
            raise KeyError(friend_id)
        if cid:
            existing = db.get_message_by_client_id(friend_id, cid)
            if existing is not None:
                return existing, False
    row = db.add_message(
        friend_id,
        "user",
        clean,
        msg_type="text",
        is_read=True,
        client_message_id=cid,
    )
    return row, True


def get_pending_user_messages(
    db: Any,
    friend_id: str,
    message_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    """获取当前尚未被 AI 回复的连续用户文本气泡（按 ``rowid ASC`` 排序）。"""
    owner = current_user_id()
    with db._lock:  # noqa: SLF001
        friend = db.get_friend(friend_id, owner_user_id=owner)
        if friend is None:
            raise KeyError(friend_id)
        if message_ids:
            clean_ids = [str(mid).strip() for mid in message_ids if str(mid).strip()]
            if not clean_ids:
                return []
            ph = ",".join("?" for _ in clean_ids)
            rows = db.conn.execute(
                f"SELECT * FROM messages WHERE friend_id=? AND sender='user' AND msg_type='text' AND id IN ({ph}) ORDER BY rowid ASC",
                (friend_id, *clean_ids),
            ).fetchall()
            return [db._row_to_dict(r, "messages") for r in rows]  # noqa: SLF001

        last_friend = db.conn.execute(
            "SELECT MAX(rowid) FROM messages WHERE friend_id=? AND sender='friend'",
            (friend_id,),
        ).fetchone()
        after_rowid = int(last_friend[0] or 0) if last_friend else 0
        rows = db.conn.execute(
            "SELECT * FROM messages WHERE friend_id=? AND sender='user' AND msg_type='text' AND rowid>? ORDER BY rowid ASC",
            (friend_id, after_rowid),
        ).fetchall()
        return [db._row_to_dict(r, "messages") for r in rows]  # noqa: SLF001


def _latest_friend_text(db: Any, friend_id: str) -> str:
    with db._lock:  # noqa: SLF001
        row = db.conn.execute(
            "SELECT transcript FROM messages WHERE friend_id=? AND sender='friend' ORDER BY rowid DESC LIMIT 1",
            (friend_id,),
        ).fetchone()
    return str(row[0] or "").strip() if row else ""


def _parse_judge_status(raw: str) -> Literal["complete", "incomplete"] | None:
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        data = json.loads(text)
        status = str(data.get("status") or "").strip().lower()
        if status in ("complete", "incomplete"):
            return status  # type: ignore[return-value]
    except Exception:  # noqa: BLE001
        pass
    match = re.search(r'"status"\s*:\s*"(complete|incomplete)"', text, re.I)
    if match:
        return match.group(1).lower()  # type: ignore[return-value]
    return None


async def evaluate_buffer(
    db: Any,
    llm: Any,
    friend_id: str,
    message_ids: list[str] | None = None,
    *,
    timeout_s: float = DEFAULT_LLM_JUDGE_TIMEOUT_S,
) -> dict[str, Any]:
    """混合判定当前未回复用户气泡是否组成了语义完整的一句话。"""
    pending = await asyncio.to_thread(get_pending_user_messages, db, friend_id, message_ids)
    bubbles = [str(m.get("transcript") or "").strip() for m in pending if str(m.get("transcript") or "").strip()]
    pending_ids = [str(m["id"]) for m in pending]
    combined = combine_bubbles(bubbles)

    rule_result = evaluate_completeness_rules(bubbles)
    if rule_result in ("complete", "incomplete"):
        return {
            "status": rule_result,
            "pending_ids": pending_ids,
            "combined_text": combined,
            "wait_seconds": DEFAULT_INCOMPLETE_WAIT_SECONDS,
            "judge": "rule",
        }

    # Layer 2: 轻量 LLM 上下文判断（真实客户端用 complete_json；兼容 mock .chat；超时或 mock 一律安全回退 complete）
    has_complete_json = hasattr(llm, "complete_json") if llm is not None else False
    has_chat = hasattr(llm, "chat") if llm is not None else False
    if llm is None or getattr(llm, "uses_mock", False) or (not has_complete_json and not has_chat):
        return {
            "status": "complete",
            "pending_ids": pending_ids,
            "combined_text": combined,
            "wait_seconds": DEFAULT_INCOMPLETE_WAIT_SECONDS,
            "judge": "fallback",
        }

    prev_friend = await asyncio.to_thread(_latest_friend_text, db, friend_id)
    prompt_messages = [
        {
            "role": "system",
            "content": (
                "你是微信私聊断句判断器。结合对方上一句，判断用户刚发出的消息合起来是否已经"
                "组成一个逻辑通顺、可以自然回复的表达（包括省略主语但能接上上一句的简短回答）。"
                '只输出 JSON：{"status":"complete"} 或 {"status":"incomplete"}。'
            ),
        },
        {
            "role": "user",
            "content": f"对方上一句：{prev_friend or '（无）'}\n用户当前已发气泡：{bubbles}\n合并文本：{combined}",
        },
    ]
    try:
        if has_complete_json:
            raw_obj = await asyncio.wait_for(
                llm.complete_json(prompt_messages, temperature=0.0, max_tokens=40),
                timeout=timeout_s,
            )
            parsed = _parse_judge_status(
                json.dumps(raw_obj, ensure_ascii=False) if isinstance(raw_obj, dict) else str(raw_obj or "")
            )
        else:
            raw = await asyncio.wait_for(
                llm.chat(prompt_messages, temperature=0.0, max_tokens=40),
                timeout=timeout_s,
            )
            parsed = _parse_judge_status(str(raw or ""))
        if parsed in ("complete", "incomplete"):
            return {
                "status": parsed,
                "pending_ids": pending_ids,
                "combined_text": combined,
                "wait_seconds": DEFAULT_INCOMPLETE_WAIT_SECONDS,
                "judge": "llm",
            }
    except Exception as exc:  # noqa: BLE001
        log.debug("evaluate_buffer llm fallback: %s", type(exc).__name__)

    return {
        "status": "complete",
        "pending_ids": pending_ids,
        "combined_text": combined,
        "wait_seconds": DEFAULT_INCOMPLETE_WAIT_SECONDS,
        "judge": "fallback",
    }


class EnqueueBody(BaseModel):
    text: str = Field(default="")
    client_message_id: str = Field(default="")


class EvaluateBufferBody(BaseModel):
    message_ids: list[str] | None = Field(default=None)


class BufferedReplyBody(BaseModel):
    buffered_message_ids: list[str] = Field(default_factory=list)
    mode: Literal["normal", "incomplete_timeout"] = Field(default="normal")
    client_reply_id: str = Field(default="")


@router.post("/{friend_id}/enqueue")
async def enqueue_endpoint(friend_id: str, body: EnqueueBody, request: Request) -> dict[str, Any]:
    from app.v2.router import _message_public

    uid = await require_user(request)
    token = set_current_user(uid)
    try:
        row, inserted = await asyncio.to_thread(
            enqueue_user_message,
            request.app.state.v2.db,
            friend_id,
            body.text,
            body.client_message_id,
        )
        return {"message": _message_public(row), "inserted": inserted}
    except KeyError:
        raise HTTPException(status_code=404, detail="好友不存在") from None
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    finally:
        reset_current_user(token)


@router.post("/{friend_id}/evaluate-buffer")
async def evaluate_buffer_endpoint(
    friend_id: str, body: EvaluateBufferBody, request: Request
) -> dict[str, Any]:
    uid = await require_user(request)
    token = set_current_user(uid)
    try:
        v2 = request.app.state.v2
        return await evaluate_buffer(v2.db, v2.engines.llm, friend_id, body.message_ids)
    except KeyError:
        raise HTTPException(status_code=404, detail="好友不存在") from None
    finally:
        reset_current_user(token)


@router.post("/{friend_id}/reply/stream")
async def buffered_reply_stream_endpoint(
    friend_id: str, body: BufferedReplyBody, request: Request
) -> StreamingResponse:
    from app.v2.router import _message_public, _turn_public

    uid = await require_user(request)
    v2 = request.app.state.v2

    async def _gen():
        token = set_current_user(uid)
        try:
            async for event in v2.chat.handle_buffered_reply_stream(
                friend_id,
                body.buffered_message_ids,
                mode=body.mode,
                client_reply_id=body.client_reply_id,
            ):
                etype = event.get("type")
                if etype == "done":
                    payload = {"type": "done", **_turn_public(event)}
                else:
                    payload = event
                yield (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        except KeyError:
            yield (json.dumps({"type": "error", "detail": "好友不存在"}, ensure_ascii=False) + "\n").encode("utf-8")
        except Exception as exc:  # noqa: BLE001
            log.warning("缓冲流式回复失败: %s", type(exc).__name__)
            yield (json.dumps({"type": "error", "detail": "回复生成失败，请重试"}, ensure_ascii=False) + "\n").encode("utf-8")
        finally:
            reset_current_user(token)

    return StreamingResponse(
        _gen(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
