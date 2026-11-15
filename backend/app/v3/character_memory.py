"""Bounded ordinary character details and owned, persistent life threads.

Validation is a read-only permission check. Only ``commit_details`` records a
detail, after the caller has stored the reply/post that actually said it.
Identity, major history and actions attributed to other people are never
invented through this deliberately small memory channel.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import unicodedata
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from typing import Any


_DEFAULT_TTL = {"state": 2, "detail": 24, "preference": 24 * 30}
_FINAL_THREADS = {"resolved", "abandoned", "completed"}
_THREAD_STATES = {"open", "active", "progressed", "resolved", "abandoned"}
_DDL = (
    """CREATE TABLE IF NOT EXISTS character_facts (
        id TEXT PRIMARY KEY, persona_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL, value TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL,
        ttl_hours REAL NOT NULL, valid_from TEXT NOT NULL, expires_at TEXT NOT NULL,
        source_ref TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(persona_id, scope, user_id, key, source_ref, value)
    )""",
    "CREATE INDEX IF NOT EXISTS idx_character_facts_owner ON character_facts(persona_id,user_id,expires_at)",
    """CREATE TABLE IF NOT EXISTS character_life_threads (
        id TEXT PRIMARY KEY, persona_id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'character', title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open', visibility TEXT NOT NULL DEFAULT 'private',
        source_event_id TEXT NOT NULL, last_event_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL DEFAULT ''
    )""",
    "CREATE INDEX IF NOT EXISTS idx_character_threads_owner ON character_life_threads(persona_id,user_id,status,updated_at)",
)

# Both the key and the statement are checked: a harmless key must not be a
# loophole for inventing a career, a diagnosis or somebody else's actions.
_IDENTITY_KEY = re.compile(
    r"(?:occupation|career|profession|employer|salary|income|wealth|finance|identity|"
    r"birth|hometown|nationality|citizenship|address|residence|(?<![a-z])age(?![a-z])|gender|marriage|"
    r"partner|diagnos|disease|medical|travel|trip|credential|degree|biography|history|"
    r"职业|身份|年龄|住址|国籍|学历|疾病|收入|财务|婚姻|旅行|履历)", re.I,
)
_ORDINARY = re.compile(
    r"(?:drink|coffee|tea|snack|meal|food|breakfast|lunch|dinner|dessert|recipe|cook|bak|"
    r"book|read|music|song|playlist|movie|film|game|hobby|sketch|paint|draw|craft|"
    r"garden|plant|walk|run|workout|exercise|sleep|rest|desk|mug|umbrella|shoe|shelf|"
    r"laundry|errand|commute|routine|mood|energy|tired|weather|outfit|small_goal|"
    r"project_progress|current_activity|nickname_for_user|conversation_style|"
    r"茶|咖啡|饭|餐|点心|书|阅读|音乐|歌|电影|画|花|植物|散步|跑步|运动|"
    r"睡|休息|桌|杯|伞|架子|洗衣|心情|天气|衣服|称呼)", re.I,
)
_MAJOR = re.compile(
    r"\b(?:doctor|surgeon|lawyer|engineer|professor|ceo|millionaire|diagnos\w*|"
    r"cancer|diabetes|hospitali\w*|pregnan\w*|divorc\w*|married|engaged|bankrupt\w*|"
    r"inherit\w*|fired|promoted|hired|salary|debt|mortgage|degree|graduat\w*|"
    r"passport|citizenship|flew|flight|abroad|visa)\b|"
    r"\b(?:moved|relocat\w*|traveled|travelled)\s+(?:to|from|in)|"
    r"\b(?:bought|sold)\s+(?:(?:a|my|the|new)\s+)*(?:house|home|flat|car)|"
    r"\b(?:broke up|new boyfriend|new girlfriend|got a job|lost my job)|"
    r"(?:医生|律师|工程师|教授|总裁|确诊|癌症|糖尿病|住院|怀孕|流产|结婚|离婚|"
    r"订婚|分手|男朋友|女朋友|破产|买.{0,5}(?:房|车)|收入|工资|贷款|遗产|"
    r"辞职|失业|升职|入职|毕业|学位|搬家|搬到|移居|出国|旅游|旅行|飞到|飞去|"
    r"医師|弁護士|結婚|離婚|引っ越|転職|病気|医者|病院|海外|旅行|"
    r"médecin|médecine|avocat|déménag|divorc|enceinte|marié|"
    r"médico|abogado|mudé|embarazada|casad[oa]|enfermedad|"
    r"arzt|ärztin|anwalt|umgezogen|verheiratet|schwanger)", re.I,
)
_OTHERS = re.compile(
    r"\b(?:he|she|they|the user|your (?:mother|father|friend|partner)|"
    r"my (?:mother|father|friend|partner|colleague|boss|sister|brother))\b|"
    r"(?:他|她|他们|她们|用户|你在|你要|你的|我(?:朋友|同事|妈妈|爸爸|姐姐|哥哥)|"
    r"彼女|彼は|あなた|友達が)|\b(?:él|ella|ellos|elle|il|ils|sie|er)\b", re.I,
)
_UNCONFIRMED = re.compile(
    r"\b(?:tomorrow|next (?:week|month|year)|will|might|maybe|perhaps|would|"
    r"plan(?:ning)? to|hope to|want to|going to|if|suppose|imagine|wish|"
    r"did not|didn't|haven't|have not|never|not|no|don't|doesn't|isn't|wasn't|could|should)\b|"
    r"(?:明天|后天|下周|下个月|将会|打算|计划|准备要|想要|可能|也许|假如|如果|"
    r"还没|没(?:有|做|泡|喝)|不曾|明日|来週|予定|つもり|たぶん|"
    r"demain|peut-être|demain|mañana|quizás|morgen|vielleicht)", re.I,
)
_USER_REFERENCE = re.compile(r"\b(?:you|your|we|our|tu|usted|votre|vous|dein|du)\b|你|咱们|我们|あなた", re.I)
_OLD_STATE = re.compile(r"\b(?:yesterday|last (?:night|week|month)|ago|earlier)\b|昨天|昨晚|前天|以前|昨日|hier|ayer|gestern", re.I)
_QUOTED_TEXT = re.compile(
    r'''"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|‘[^’\n]*’|(?<!\w)'[^\n]*?'(?!\w)'''
)


def _utc(value: Any = None) -> datetime | None:
    if value is None:
        return datetime.now(timezone.utc)
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def _dict(value: Any) -> dict:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else {}
        except (ValueError, TypeError):
            pass
    return {}


def _text(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _normal(value: str) -> str:
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", value).casefold())


def ensure_tables(db: Any) -> None:
    """Install the memory schema without resetting content or committing a caller's transaction."""
    if db is None:
        return
    with db._lock:
        for statement in _DDL:
            db.conn.execute(statement)


def life_config(persona: dict, *, user_id: str = "", public: bool = False, now: Any = None) -> dict:
    """Return explicitly configured life items within this caller's scope and time.

    Strings are administrator-authored global settings. Every structured item,
    including nested dictionaries, must pass ownership and validity checks.
    """
    life = _dict(_dict(persona.get("ai_config")).get("character_life"))
    moment = _utc(now)
    if moment is None or not _visible(life, user_id=user_id, public=public, now=moment):
        return {}

    def filtered(value: Any, depth: int = 0) -> Any:
        if depth > 8:
            return None
        if isinstance(value, dict):
            if (not _visible(value, user_id=user_id, public=public, now=moment)
                    or value.get("status") in _FINAL_THREADS):
                return None
            result = {}
            for name, item in value.items():
                clean = filtered(item, depth + 1) if isinstance(item, (dict, list)) else item
                if clean is not None and clean != [] and clean != {}:
                    result[name] = clean
            return result or None
        if isinstance(value, list):
            result = [filtered(item, depth + 1) for item in value]
            return [item for item in result if item is not None and item != [] and item != {}]
        return value if isinstance(value, str) and value.strip() else None

    result = {}
    for key in ("concerns", "small_goals", "public_boundaries"):
        value = filtered(life.get(key))
        if value:
            result[key] = value
    return result


def _rows(db: Any, sql: str, params: tuple = ()) -> list[dict]:
    if db is None:
        return []
    try:
        with db._lock:
            return [dict(row) for row in db.conn.execute(sql, params).fetchall()]
    except sqlite3.Error:
        return []


def _visible(item: dict, *, user_id: str, public: bool, now: datetime) -> bool:
    scope = item.get("scope", "character")
    owners = {str(item.get(key)) for key in ("user_id", "owner_user_id", "owner_id", "owner") if item.get(key)}
    if len(owners) > 1:
        return False
    owner = next(iter(owners), "")
    if scope not in {"character", "relationship"}:
        return False
    if scope == "character" and owner:
        return False
    if scope == "relationship" and (public or not user_id or owner != user_id):
        return False
    if public and item.get("visibility", "public") != "public":
        return False
    for key, later in (("valid_from", False), ("expires_at", True)):
        raw = item.get(key)
        if raw:
            value = _utc(raw)
            if value is None or (value <= now if later else value > now):
                return False
    return True


def context_for(db: Any, persona_id: str, user_id: str = "", query: str = "",
                now: Any = None, public: bool = False) -> dict:
    """Return bounded, live context belonging to this character and allowed relationship."""
    moment = _utc(now)
    result: dict[str, list] = {"facts": [], "threads": [], "concerns": [], "events": []}
    if not persona_id or moment is None:
        return result
    facts = _rows(db, "SELECT * FROM character_facts WHERE persona_id=?"
                  " AND (user_id='' OR user_id=?) AND valid_from<=? AND expires_at>?"
                  " ORDER BY created_at DESC,id DESC LIMIT 160",
                  (persona_id, user_id, _iso(moment), _iso(moment)))
    facts = [item for item in facts if _visible(item, user_id=user_id, public=public, now=moment)]
    terms = set(re.findall(r"\w+", query.casefold()))
    if terms:
        facts.sort(key=lambda item: -sum(term in (item["key"] + " " + item["value"]).casefold() for term in terms))
    result["facts"] = facts[:24]
    # Give the writer complete, bounded event candidates as well as lexical
    # matches. It can connect e.g. a Chinese question to an English internal
    # event without another translation request or losing the event at top-3.
    candidates = _rows(db, "SELECT id,title,description,event_status,visibility,start_time,end_time,location "
                       "FROM persona_events WHERE persona_id=? AND event_status IN ('completed','ongoing','planned')"
                       " AND julianday(start_time)>=julianday(?) ORDER BY start_time DESC LIMIT 80",
                       (persona_id, _iso(moment - timedelta(days=45))))
    for item in candidates:
        if public and item.get("visibility") != "public":
            continue
        started, ended = _utc(item.get("start_time")), _utc(item.get("end_time")) if item.get("end_time") else None
        status = item["event_status"]
        if started is None or (status == "completed" and (ended or started) > moment):
            continue
        if status == "planned" and (started < moment or started > moment + timedelta(days=7)):
            continue
        if status == "ongoing" and (started > moment or (ended is not None and ended <= moment)):
            continue
        result["events"].append(item)
        if len(result["events"]) >= 24:
            break
    result["threads"] = [item for item in _rows(
        db, "SELECT * FROM character_life_threads WHERE persona_id=? AND (user_id='' OR user_id=?)"
        " AND status IN ('active','open','progressed') AND created_at<=? ORDER BY updated_at DESC,id DESC LIMIT 32",
        (persona_id, user_id, _iso(moment)),
    ) if _visible(item, user_id=user_id, public=public, now=moment)][:6]
    people = _rows(db, "SELECT ai_config FROM personas WHERE id=?", (persona_id,))
    config = life_config(people[0], user_id=user_id, public=public, now=moment) if people else {}
    for category in ("concerns", "small_goals"):
        values = config.get(category)
        if not isinstance(values, list):
            continue
        for value in values[:8]:
            item = dict(value) if isinstance(value, dict) else {"text": str(value)}
            if not item.get("text"):
                item["text"] = _text(item.get("title") or item.get("value") or item.get("goal"), 200)
            if not item.get("text") or item.get("status") in _FINAL_THREADS:
                continue
            if _visible(item, user_id=user_id, public=public, now=moment):
                result["concerns"].append({**item, "category": category})
    return result


def validate_details(db: Any, persona: dict, proposed: list, *, user_id: str = "", now: Any = None,
                     reservation_id: str = "") -> list[dict]:
    """Normalize compatible low-risk proposals, without creating tables or writing facts."""
    moment = _utc(now)
    pid = _text(persona.get("id") or persona.get("persona_id"), 120)
    if moment is None or not pid or not isinstance(proposed, list):
        return []
    live = _rows(db, "SELECT key,value,scope,user_id FROM character_facts WHERE persona_id=?"
                 " AND (user_id='' OR user_id=?) AND valid_from<=? AND expires_at>?",
                 (pid, user_id, _iso(moment), _iso(moment)))
    # Pending delivery is not memory, but its fact keys must be protected until
    # the reply is published, acknowledged, cancelled or its lease expires.
    live += _rows(db, "SELECT key,value,scope,user_id FROM character_detail_reservations"
                  " WHERE persona_id=? AND (user_id='' OR user_id=?) AND expires_at>?"
                  " AND reservation_id<>?", (pid, user_id, _iso(moment), reservation_id))
    accepted: list[dict] = []
    for candidate in proposed[:12]:
        if not isinstance(candidate, dict):
            continue
        key = _text(candidate.get("key"), 80)
        value = _text(candidate.get("value"), 300)
        kind = str(candidate.get("kind") or "detail").lower()
        scope = str(candidate.get("scope") or "character").lower()
        if (not key or not value or len(str(candidate.get("value") or "")) > 300
                or kind not in _DEFAULT_TTL or scope not in {"character", "relationship"}
                or (scope == "relationship" and not user_id)):
            continue
        if (_IDENTITY_KEY.search(key) or _MAJOR.search(value) or _OTHERS.search(value)
                or _UNCONFIRMED.search(value) or not _ORDINARY.search(key + " " + value)):
            continue
        numbers = re.findall(r"\d+(?:\.\d+)?", unicodedata.normalize("NFKC", value))
        if any(float(number) > 1000 for number in numbers):
            continue
        # User-directed relationship language never enters shared character memory.
        if scope == "character" and _USER_REFERENCE.search(value):
            continue
        try:
            raw_ttl = candidate.get("ttl_hours", _DEFAULT_TTL[kind])
            ttl = float(raw_ttl)
            if isinstance(raw_ttl, bool) or not math.isfinite(ttl) or ttl <= 0:
                continue
            ttl = max(1 / 60, min(float(_DEFAULT_TTL[kind]), ttl))
        except (TypeError, ValueError, OverflowError):
            continue
        raw_start = candidate.get("valid_from") or candidate.get("observed_at") or candidate.get("occurred_at")
        start = _utc(raw_start) if raw_start else moment
        raw_end = candidate.get("expires_at")
        end = _utc(raw_end) if raw_end else None
        if start is None or start > moment or (raw_end and end is None):
            continue
        end = min(end, start + timedelta(hours=ttl)) if end else start + timedelta(hours=ttl)
        if end <= moment:
            continue
        owner = user_id if scope == "relationship" else ""
        if any(item["key"] == key and item["scope"] == scope and item.get("user_id", "") == owner
               and _normal(item["value"]) != _normal(value) for item in live + accepted):
            continue
        accepted.append({"key": key, "value": value, "kind": kind, "scope": scope,
                         "ttl_hours": ttl, "persona_id": pid, "user_id": owner,
                         "valid_from": _iso(start), "expires_at": _iso(end)})
    return accepted


def _supported(value: str, source: str, *, moment: datetime, ttl: float, scope: str, kind: str) -> bool:
    needle = _normal(value)
    if not needle:
        return False
    # Quoted examples are data rather than claims about this speaker. Mask them
    # before splitting so punctuation inside a quotation cannot become evidence.
    unquoted = _QUOTED_TEXT.sub(lambda match: " " * len(match.group()), source)
    for match in re.finditer(r"[^.!?。！？\n]+(?:[.!?。！？]+|$)", unquoted):
        sentence = match.group()
        if "?" in sentence or "？" in sentence or "¿" in sentence:
            continue
        if needle not in _normal(sentence):
            continue
        # Normalization must not turn a word fragment (tea in steam) into evidence.
        words = re.findall(r"[a-z0-9]+", unicodedata.normalize("NFKC", value).casefold())
        surface = unicodedata.normalize("NFKC", sentence).casefold()
        if any(not re.search(r"(?<![a-z0-9])" + re.escape(word) + r"(?![a-z0-9])", surface) for word in words):
            continue
        if _UNCONFIRMED.search(sentence) or _OTHERS.search(sentence) or _MAJOR.search(sentence):
            continue
        if scope == "character" and _USER_REFERENCE.search(sentence):
            continue
        if kind == "state" and _OLD_STATE.search(sentence):
            continue
        # An explicitly dated old/future sentence cannot be re-stamped as today's fact.
        dates = re.findall(r"\b\d{4}-\d{2}-\d{2}\b", sentence)
        dated = [_utc(value) for value in dates]
        if any(value is None or value.date() > moment.date()
               or value.date() < (moment - timedelta(hours=ttl)).date() for value in dated):
            continue
        return True
    return False


def validate_output_details(db: Any, persona: dict, proposed: list, *, source_text: str,
                            user_id: str = "", now: Any = None, reservation_id: str = "") -> list[dict]:
    """Read-only validation against the exact output, before publishing it."""
    moment = _utc(now)
    if moment is None or not isinstance(source_text, str) or not source_text.strip():
        return []
    return [item for item in validate_details(db, persona, proposed, user_id=user_id, now=moment,
                                              reservation_id=reservation_id)
            if _supported(item["value"], source_text, moment=moment, ttl=item["ttl_hours"],
                          scope=item["scope"], kind=item["kind"])]


def commit_details(db: Any, persona: dict, proposed: list, *, source_ref: str, source_text: str,
                   user_id: str = "", now: Any = None, commit: bool = True,
                   reservation_id: str = "") -> list[str]:
    """Idempotently record only supported details from an already stored output.

    A replay returns the original IDs and never extends their expiration. Live
    conflicting values for the same key are rejected until the old detail expires.
    ``commit=False`` leaves commit/rollback to the caller's delivery transaction.
    """
    moment = _utc(now)
    ref = _text(source_ref, 240)
    if db is None or moment is None or not ref or not isinstance(source_text, str) or not source_text.strip():
        return []
    ids: list[str] = []
    try:
        with db._lock, (db.conn if commit else nullcontext()):
            for item in validate_details(None, persona, proposed, user_id=user_id, now=moment):
                digest = hashlib.sha256(json.dumps(
                    [item["persona_id"], item["scope"], item["user_id"], item["key"], item["value"], ref],
                    ensure_ascii=False, separators=(",", ":"),
                ).encode("utf-8")).hexdigest()[:28]
                fact_id = f"cf_{digest}"
                if db.conn.execute("SELECT 1 FROM character_facts WHERE id=?", (fact_id,)).fetchone():
                    if fact_id not in ids:
                        ids.append(fact_id)
                    continue
                if not validate_output_details(db, persona, [item], source_text=source_text,
                                               user_id=user_id, now=moment, reservation_id=reservation_id):
                    continue
                db.conn.execute(
                    "INSERT OR IGNORE INTO character_facts"
                    " (id,persona_id,user_id,key,value,kind,scope,ttl_hours,valid_from,expires_at,source_ref,created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (fact_id, item["persona_id"], item["user_id"], item["key"], item["value"], item["kind"],
                     item["scope"], item["ttl_hours"], item["valid_from"], item["expires_at"], ref, _iso(moment)),
                )
                if fact_id not in ids:
                    ids.append(fact_id)
    except sqlite3.Error:
        if not commit:
            raise
        return []
    return ids


def thread_reference_allowed(db: Any, persona_id: str, metadata: Any, *, new: bool = False) -> bool:
    """Check ownership and terminal state before accepting a thread reference."""
    meta = _dict(metadata)
    thread_id = _text(meta.get("thread_id"), 120)
    if not thread_id:
        return not meta.get("continuation")
    state = str(meta.get("continuation") or "progressed").lower()
    if state not in _THREAD_STATES:
        return False
    rows = _rows(db, "SELECT * FROM character_life_threads WHERE id=?", (thread_id,))
    if not rows:
        return new and state in {"open", "active"}
    item = rows[0]
    return item["persona_id"] == persona_id and item["scope"] == "character" and not item["user_id"] and item["status"] not in _FINAL_THREADS


def update_thread_for_event(db: Any, event: dict, *, event_id: str, now: Any = None) -> None:
    """Apply a stored event in its caller's transaction; plans cannot complete threads."""
    meta = _dict(event.get("metadata"))
    thread_id = _text(meta.get("thread_id"), 120)
    pid = str(event.get("persona_id") or "")
    moment = _utc(now)
    if not thread_id or not pid or not event_id or moment is None:
        return
    if not thread_reference_allowed(db, pid, meta, new=True):
        return
    # A cancelled event contributes neither an intention nor actual progress.
    event_status = event.get("event_status")
    if event_status == "cancelled":
        return
    state = str(meta.get("continuation") or "progressed").lower()
    state = "open" if state == "active" else state
    timestamp = _iso(moment)
    db.conn.execute(
        "INSERT OR IGNORE INTO character_life_threads"
        " (id,persona_id,title,summary,status,visibility,source_event_id,last_event_id,created_at,updated_at)"
        " VALUES (?,?,?,'','open',?,?,?, ?,?)",
        (thread_id, pid, _text(meta.get("thread_title") or event.get("title"), 160),
         "public" if event.get("visibility") == "public" else "private", event_id, "", timestamp, timestamp),
    )
    if event_status != "completed":
        return
    actual_time = _utc(event.get("end_time") or event.get("start_time"))
    if actual_time is None or actual_time > moment:
        return
    db.conn.execute(
        "UPDATE character_life_threads SET status=CASE WHEN ?='open' AND status='progressed' THEN status ELSE ? END,"
        " summary=?,visibility=CASE WHEN visibility='public' AND ?='public' THEN 'public' ELSE 'private' END,"
        " last_event_id=?,updated_at=? WHERE id=? AND persona_id=?"
        " AND status IN ('active','open','progressed') AND last_event_id<>?",
        (state, state, _text(event.get("description") or event.get("title"), 300), event.get("visibility"), event_id, timestamp,
         thread_id, pid, event_id),
    )


__all__ = ["ensure_tables", "context_for", "validate_details", "validate_output_details", "commit_details", "life_config"]
