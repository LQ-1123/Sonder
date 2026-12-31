"""In-memory TTL store for live companion micro-actions and manual activity overrides."""
from __future__ import annotations

import threading
import time
from collections.abc import Iterable
from typing import Any

from app.v3 import daily_schedules

DEFAULT_MICRO_TTL_SECONDS = 120.0
DEFAULT_OVERRIDE_TTL_SECONDS = 300.0

ALLOWED_MICRO_ACTIONS = ("tea", "relaxing")

_DEFAULT_MICRO_LABELS: dict[str, str] = {
    "tea": "刚端起热茶抿了一口",
    "relaxing": "刚后靠舒展了一下，看了看窗外",
}

_UNSET: Any = object()
_LOCK = threading.Lock()
_STATE: dict[tuple[str, str], dict[str, dict[str, Any]]] = {}


def _now_ts(now: float | None) -> float:
    return float(time.time() if now is None else now)


def _prune_key(key: tuple[str, str], ts: float) -> dict[str, dict[str, Any]]:
    entry = _STATE.get(key)
    if not entry:
        return {}
    micro = entry.get("micro_action")
    if micro and (ts - float(micro.get("updated_at", 0.0))) >= DEFAULT_MICRO_TTL_SECONDS:
        entry.pop("micro_action", None)
    override = entry.get("override_activity")
    if override and (ts - float(override.get("updated_at", 0.0))) >= DEFAULT_OVERRIDE_TTL_SECONDS:
        entry.pop("override_activity", None)
    if not entry:
        _STATE.pop(key, None)
        return {}
    return entry


def _snapshot(entry: dict[str, dict[str, Any]] | None) -> dict[str, dict[str, Any] | None]:
    if not entry:
        return {"micro_action": None, "override_activity": None}
    micro = entry.get("micro_action")
    override = entry.get("override_activity")
    return {
        "micro_action": dict(micro) if micro else None,
        "override_activity": dict(override) if override else None,
    }


def record_pulse(
    user_id: str,
    friend_id: str,
    *,
    micro_action: str | None = _UNSET,
    label: str = "",
    override_activity: str | None = _UNSET,
    override_label: str = "",
    now: float | None = None,
) -> dict[str, dict[str, Any] | None]:
    """Record or clear short-lived companion micro-action / activity override channels.

    Omitting a channel leaves it untouched (subject to TTL expiry). Explicitly passing
    ``None`` clears that channel. Invalid kinds or activities raise ``ValueError``.
    """
    ts = _now_ts(now)
    key = (str(user_id), str(friend_id))

    new_micro: Any = _UNSET
    if micro_action is None:
        new_micro = None
    elif micro_action is not _UNSET:
        if not isinstance(micro_action, str):
            raise ValueError("invalid_micro_action")
        kind = micro_action.strip()
        if kind not in ALLOWED_MICRO_ACTIONS:
            raise ValueError("invalid_micro_action")
        clean_label = str(label or "").strip()[:120] or _DEFAULT_MICRO_LABELS[kind]
        new_micro = {
            "kind": kind,
            "label": clean_label,
            "active": True,
            "updated_at": ts,
        }

    new_override: Any = _UNSET
    if override_activity is None:
        new_override = None
    elif override_activity is not _UNSET:
        if not isinstance(override_activity, str):
            raise ValueError("invalid_override_activity")
        act = override_activity.strip()
        if act not in daily_schedules.ALLOWED_SCHEDULE_ACTIVITIES:
            raise ValueError("invalid_override_activity")
        clean_override_label = str(override_label or "").strip()[:120]
        new_override = {
            "activity": act,
            "label": clean_override_label,
            "updated_at": ts,
        }

    with _LOCK:
        entry = _prune_key(key, ts)
        if not entry and (new_micro is _UNSET or new_micro is None) and (new_override is _UNSET or new_override is None):
            return {"micro_action": None, "override_activity": None}
        if not entry:
            entry = {}
            _STATE[key] = entry
        if new_micro is None:
            entry.pop("micro_action", None)
        elif new_micro is not _UNSET:
            entry["micro_action"] = new_micro
        if new_override is None:
            entry.pop("override_activity", None)
        elif new_override is not _UNSET:
            entry["override_activity"] = new_override
        if not entry:
            _STATE.pop(key, None)
            return {"micro_action": None, "override_activity": None}
        return _snapshot(entry)


def get_recent(
    user_id: str,
    friend_id: str,
    *,
    now: float | None = None,
) -> dict[str, dict[str, Any] | None]:
    ts = _now_ts(now)
    key = (str(user_id), str(friend_id))
    with _LOCK:
        entry = _prune_key(key, ts)
        return _snapshot(entry)


def clear_friend(user_id: str, friend_id: str) -> None:
    key = (str(user_id), str(friend_id))
    with _LOCK:
        _STATE.pop(key, None)


def clear_friends(friend_ids: Iterable[str]) -> None:
    ids = {str(fid) for fid in friend_ids if fid}
    if not ids:
        return
    with _LOCK:
        stale = [key for key in _STATE if key[1] in ids]
        for key in stale:
            _STATE.pop(key, None)
