"""Legacy friends feed: optional native-language posts without fabricated fallback lives.

Per-friend limits are ceilings, not quotas. Private chats are not public material.
Missing or invalid output produces no post; no national stereotypes or filler.
"""

from __future__ import annotations

import asyncio
import sqlite3
from datetime import datetime, timezone
from typing import Any

from app.logging_utils import get_logger
from app.v2 import timeutil
from app.v3.social_writing import duplicate_post, post_text

log = get_logger(__name__)
MAX_CHARS = 2000


def _as_str(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ("" if value is None else str(value).strip())


def _clean_text(text: Any) -> str:
    return " ".join(_as_str(text).split()).strip().strip('"').strip("“”").strip()


def _existing_for_date(db: Any, feed_date: str) -> list[dict]:
    try:
        moments = db.list_moments(limit=100) or []
    except Exception as exc:  # noqa: BLE001
        log.warning("list_moments failed: %s", exc)
        return []
    return [m for m in moments if isinstance(m, dict) and _as_str(m.get("feed_date")) == feed_date]


def _friends_for_feed(friends: list[dict]) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for friend in friends or ():
        if not isinstance(friend, dict):
            continue
        friend_id = _as_str(friend.get("id"))
        if not friend_id or friend_id in seen:
            continue
        if _as_str(friend.get("status") or "active").lower() != "active":
            continue
        seen.add(friend_id)
        out.append(friend)
    return out


async def _generate(
    db: Any, llm: Any, friends: list[dict], *, feed_date: str,
    per_friend_max: int, now: datetime | None,
) -> list[dict]:
    active = _friends_for_feed(friends)
    if not active:
        return []
    now_utc = now or datetime.now(timezone.utc)
    now_utc = now_utc.replace(tzinfo=timezone.utc) if now_utc.tzinfo is None else now_utc.astimezone(timezone.utc)
    feed_date = _as_str(feed_date) or timeutil.local_date_str(
        _as_str(active[0].get("timezone")) or "UTC", now_utc,
    )
    existing = _existing_for_date(db, feed_date)
    if existing:
        return existing
    if llm is None or getattr(llm, "uses_mock", False):
        return []
    per_friend = max(1, int(per_friend_max or 1))
    try:
        previous = db.list_moments(limit=100) or []
    except Exception:  # noqa: BLE001
        previous = []
    by_id = {_as_str(friend.get("id")): dict(friend) for friend in active}
    for friend_id, friend in by_id.items():
        friend["recent_public_posts"] = [
            _as_str(item.get("content")) for item in previous
            if isinstance(item, dict) and item.get("friend_id") == friend_id
        ][:6]
    from app.v3 import social_writing as writing

    created: list[dict] = []
    for friend_id, friend in by_id.items():
        persona = writing.friend_persona(friend)
        pid = str(persona.get("id") or "")
        # Legacy friends without a world identity have no independently established
        # public life source. A private conversation is never a substitute.
        if not friend.get("persona_id"):
            continue
        for _ in range(per_friend):
            trigger = writing.pending_public_event(db, pid)
            if not trigger:
                break
            result = await writing.generate_public(db, llm, persona, trigger=trigger,
                                                  recent=friend["recent_public_posts"])
            if result.status != "accepted":
                writing.generation_record(db, str(trigger.get("id") or ""), pid, result)
            content = post_text(result.text, limit=MAX_CHARS) if result.status == "accepted" else ""
            if not content or duplicate_post(content, friend["recent_public_posts"]):
                break
            def publish():
                # The event decision is the legacy feed's durable source claim.
                prior = writing.generation_record(db, str(trigger.get("id") or ""), pid)
                if prior.get("status") in ("accepted", "declined", "invalid"):
                    return None
                moment = db.add_moment(
                    friend_id, content, mood_tag="", feed_date=feed_date, commit=False,
                    local_time_str=timeutil.moment_local_label(
                        _as_str(friend.get("timezone")) or "UTC", _as_str(friend.get("city")), now_utc),
                )
                writing.generation_record(db, str(trigger.get("id") or ""), pid, result, commit=False)
                return moment

            try:
                moment = writing.publish_with_details(db, persona, result, publish)
            except (sqlite3.Error, ValueError) as exc:
                from app.v3.quality_engine import GenerationResult

                writing.generation_record(db, str(trigger.get("id") or ""), pid,
                    GenerationResult("unavailable" if isinstance(exc, sqlite3.Error) else "invalid", reason=type(exc).__name__))
                continue
            if isinstance(moment, dict):
                created.append(moment)
                writing.record_public_trace(db, result, str(moment["id"]), persona)
                friend["recent_public_posts"].append(content)
    return created


async def generate_daily(
    db: Any, llm: Any, friends: list[dict], *, feed_date: str,
    per_friend_max: int = 1, now: datetime | None = None,
) -> list[dict]:
    """Generate optional posts; existing daily entries are returned unchanged on retry."""
    try:
        return await _generate(
            db, llm, friends, feed_date=feed_date, per_friend_max=per_friend_max, now=now,
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("generate_daily failed (%s: %s)", type(exc).__name__, exc)
        return []


def moment_for_prompt(moment: dict) -> str:
    if not isinstance(moment, dict):
        return ""
    content = _clean_text(moment.get("content"))
    label = _clean_text(moment.get("local_time_str"))
    mood = _clean_text(moment.get("mood_tag"))
    bits: list[str] = []
    if label:
        bits.append(f"at {label}")
    if content:
        bits.append(f'"{content}"')
    if mood:
        bits.append(f"(mood: {mood})")
    return "Friend's moment " + " ".join(bits) if bits else ""


__all__ = ["MAX_CHARS", "generate_daily", "moment_for_prompt"]
