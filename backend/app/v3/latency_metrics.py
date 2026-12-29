"""F1 延迟分段埋点：统一记录服务端各段耗时与客户端首字/完成耗时。

设计约束（Sonder v2 设计文档 F1）
---------------------------------
- 绝不保存聊天正文、prompt 或任何 API 密钥。
- 严格区分 ``upstream_mode``（``real`` 与 ``mock``），统计与对比导出不混淆模拟上游。
- 幂等建表，接入账号注销清理（含 ``user_id`` 列）。
"""
from __future__ import annotations

import math
import os
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from typing import Any

from app.logging_utils import get_logger

log = get_logger(__name__)

VALID_CHANNELS = frozenset({"chat_text", "chat_voice", "chat_image", "tts_click", "call"})
VALID_UPSTREAM_MODES = frozenset({"real", "mock"})

NUMERIC_METRICS: tuple[str, ...] = (
    "stt_ms",
    "llm_first_token_ms",
    "llm_total_ms",
    "quality_ms",
    "tts_ms",
    "server_total_ms",
    "client_ttft_ms",
    "client_total_ms",
)

DDL = """
CREATE TABLE IF NOT EXISTS turn_latency_metrics (
    id TEXT PRIMARY KEY,
    turn_ref TEXT NOT NULL DEFAULT '',
    user_id TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT 'chat_text',
    phase TEXT NOT NULL DEFAULT 'm0_before',
    upstream_mode TEXT NOT NULL DEFAULT 'real',
    stt_ms REAL,
    llm_first_token_ms REAL,
    llm_total_ms REAL,
    quality_ms REAL,
    quality_calls INTEGER NOT NULL DEFAULT 0,
    tts_ms REAL,
    tts_cache_hit INTEGER,
    server_total_ms REAL,
    client_ttft_ms REAL,
    client_total_ms REAL,
    llm_adapter TEXT NOT NULL DEFAULT '',
    llm_model TEXT NOT NULL DEFAULT '',
    tts_adapter TEXT NOT NULL DEFAULT '',
    tts_model TEXT NOT NULL DEFAULT '',
    stt_adapter TEXT NOT NULL DEFAULT '',
    stt_model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_latency_user_ref
    ON turn_latency_metrics(user_id, turn_ref);
CREATE INDEX IF NOT EXISTS idx_turn_latency_phase_mode
    ON turn_latency_metrics(phase, upstream_mode, created_at);
"""

_BEARER_RE = re.compile(r"(?i)\bbearer\s+\S+")
_SECRET_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{4,}\b")
_QUERY_RE = re.compile(r"\?.*$")


def current_phase() -> str:
    raw = str(os.getenv("SE_LATENCY_PHASE", "m0_before") or "").strip()
    return sanitize_label(raw, max_len=40) or "m0_before"


def sanitize_label(value: Any, *, max_len: int = 80) -> str:
    """脱敏清洗适配器/模型标签：去掉查询串、Bearer 与 sk-* 密钥片段。"""
    text = str(value or "").strip()
    if not text:
        return ""
    text = _QUERY_RE.sub("", text)
    text = _BEARER_RE.sub("", text)
    text = _SECRET_TOKEN_RE.sub("", text)
    text = " ".join(text.split())
    return text[:max_len]


def _clean_ms(value: Any) -> float | None:
    if value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num) or num < 0:
        return None
    return round(min(num, 600_000.0), 2)


def _clean_channel(value: Any) -> str:
    text = str(value or "chat_text").strip().lower()
    return text if text in VALID_CHANNELS else "chat_text"


def _clean_mode(value: Any) -> str:
    text = str(value or "real").strip().lower()
    return text if text in VALID_UPSTREAM_MODES else "real"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def ensure_schema(db: Any) -> None:
    if db is None:
        return
    if getattr(db, "_turn_latency_schema_ready", False):
        return
    with db._lock, db.conn:
        db.conn.executescript(DDL)
    db._turn_latency_schema_ready = True


def _user_deleted(db: Any, user_id: str) -> bool:
    if not user_id:
        return False
    try:
        from app.v3 import account_deletion

        return account_deletion.is_deleted(db, user_id)
    except Exception:
        return False


def record_server_turn(
    db: Any,
    *,
    user_id: str = "",
    turn_ref: str = "",
    channel: str = "chat_text",
    phase: str | None = None,
    upstream_mode: str = "real",
    stt_ms: float | None = None,
    llm_first_token_ms: float | None = None,
    llm_total_ms: float | None = None,
    quality_ms: float | None = None,
    quality_calls: int = 0,
    tts_ms: float | None = None,
    tts_cache_hit: bool | None = None,
    server_total_ms: float | None = None,
    llm_adapter: str = "",
    llm_model: str = "",
    tts_adapter: str = "",
    tts_model: str = "",
    stt_adapter: str = "",
    stt_model: str = "",
) -> str:
    """写入一条服务端回合延迟分段记录，返回记录 ID。"""
    if db is None:
        return ""
    ensure_schema(db)
    uid = sanitize_label(user_id, max_len=120)
    if _user_deleted(db, uid):
        return ""
    row_id = f"lat_{uuid.uuid4().hex[:16]}"
    ref = sanitize_label(turn_ref, max_len=120)
    ch = _clean_channel(channel)
    ph = sanitize_label(phase, max_len=40) if phase else current_phase()
    mode = _clean_mode(upstream_mode)
    cache_val = None if tts_cache_hit is None else (1 if bool(tts_cache_hit) else 0)
    try:
        q_calls = max(0, int(quality_calls or 0))
    except (TypeError, ValueError):
        q_calls = 0

    with db._lock, db.conn:
        # 若客户端已先上报同一 turn_ref 的行，则原地回填服务端分段
        if uid and ref:
            existing = db.conn.execute(
                "SELECT id FROM turn_latency_metrics WHERE user_id=? AND turn_ref=? "
                "AND server_total_ms IS NULL ORDER BY created_at DESC LIMIT 1",
                (uid, ref),
            ).fetchone()
            if existing is not None:
                db.conn.execute(
                    """
                    UPDATE turn_latency_metrics
                    SET channel=?, phase=?, upstream_mode=?,
                        stt_ms=?, llm_first_token_ms=?, llm_total_ms=?,
                        quality_ms=?, quality_calls=?, tts_ms=?, tts_cache_hit=?,
                        server_total_ms=?, llm_adapter=?, llm_model=?,
                        tts_adapter=?, tts_model=?, stt_adapter=?, stt_model=?
                    WHERE id=?
                    """,
                    (
                        ch, ph, mode,
                        _clean_ms(stt_ms), _clean_ms(llm_first_token_ms), _clean_ms(llm_total_ms),
                        _clean_ms(quality_ms), q_calls, _clean_ms(tts_ms), cache_val,
                        _clean_ms(server_total_ms),
                        sanitize_label(llm_adapter), sanitize_label(llm_model),
                        sanitize_label(tts_adapter), sanitize_label(tts_model),
                        sanitize_label(stt_adapter), sanitize_label(stt_model),
                        existing[0],
                    ),
                )
                return str(existing[0])

        db.conn.execute(
            """
            INSERT INTO turn_latency_metrics (
                id, turn_ref, user_id, channel, phase, upstream_mode,
                stt_ms, llm_first_token_ms, llm_total_ms,
                quality_ms, quality_calls, tts_ms, tts_cache_hit,
                server_total_ms, client_ttft_ms, client_total_ms,
                llm_adapter, llm_model, tts_adapter, tts_model,
                stt_adapter, stt_model, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                row_id, ref, uid, ch, ph, mode,
                _clean_ms(stt_ms), _clean_ms(llm_first_token_ms), _clean_ms(llm_total_ms),
                _clean_ms(quality_ms), q_calls, _clean_ms(tts_ms), cache_val,
                _clean_ms(server_total_ms), None, None,
                sanitize_label(llm_adapter), sanitize_label(llm_model),
                sanitize_label(tts_adapter), sanitize_label(tts_model),
                sanitize_label(stt_adapter), sanitize_label(stt_model),
                _now_iso(),
            ),
        )
    return row_id


def record_client_timing(
    db: Any,
    user_id: str,
    *,
    turn_ref: str,
    channel: str = "chat_text",
    client_ttft_ms: float | None = None,
    client_total_ms: float | None = None,
    phase: str | None = None,
    upstream_mode: str = "real",
) -> str:
    """写入或关联补全客户端首字与完成耗时（禁止包含聊天正文）。"""
    if db is None:
        return ""
    ensure_schema(db)
    uid = sanitize_label(user_id, max_len=120)
    if _user_deleted(db, uid):
        return ""
    ref = sanitize_label(turn_ref, max_len=120)
    ttft = _clean_ms(client_ttft_ms)
    total = _clean_ms(client_total_ms)
    ch = _clean_channel(channel)
    ph = sanitize_label(phase, max_len=40) if phase else current_phase()
    mode = _clean_mode(upstream_mode)

    with db._lock, db.conn:
        if uid and ref:
            existing = db.conn.execute(
                "SELECT id FROM turn_latency_metrics WHERE user_id=? AND turn_ref=? "
                "ORDER BY created_at DESC LIMIT 1",
                (uid, ref),
            ).fetchone()
            if existing is not None:
                db.conn.execute(
                    "UPDATE turn_latency_metrics SET client_ttft_ms=COALESCE(?, client_ttft_ms), "
                    "client_total_ms=COALESCE(?, client_total_ms) WHERE id=?",
                    (ttft, total, existing[0]),
                )
                return str(existing[0])
        row_id = f"lat_{uuid.uuid4().hex[:16]}"
        db.conn.execute(
            """
            INSERT INTO turn_latency_metrics (
                id, turn_ref, user_id, channel, phase, upstream_mode,
                client_ttft_ms, client_total_ms, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?)
            """,
            (row_id, ref, uid, ch, ph, mode, ttft, total, _now_iso()),
        )
        return row_id


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return round(sorted_vals[0], 2)
    pos = (len(sorted_vals) - 1) * pct
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return round(sorted_vals[lo], 2)
    frac = pos - lo
    return round(sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * frac, 2)


def _aggregate_rows(rows: list[dict[str, Any]]) -> dict[str, Any]:
    metrics: dict[str, dict[str, Any]] = {}
    for col in NUMERIC_METRICS:
        vals = sorted(float(r[col]) for r in rows if r.get(col) is not None)
        if not vals:
            metrics[col] = {"count": 0, "p50": None, "p90": None, "p95": None, "mean": None, "min": None, "max": None}
            continue
        metrics[col] = {
            "count": len(vals),
            "p50": _percentile(vals, 0.50),
            "p90": _percentile(vals, 0.90),
            "p95": _percentile(vals, 0.95),
            "mean": round(sum(vals) / len(vals), 2),
            "min": round(vals[0], 2),
            "max": round(vals[-1], 2),
        }

    def _over_2s(col: str) -> float | None:
        vals = [float(r[col]) for r in rows if r.get(col) is not None]
        if not vals:
            return None
        return round(sum(1 for v in vals if v > 2000.0) / len(vals), 4)

    cache_vals = [int(r["tts_cache_hit"]) for r in rows if r.get("tts_cache_hit") is not None]
    tts_cache_hit_rate = round(sum(cache_vals) / len(cache_vals), 4) if cache_vals else None

    adapters: dict[str, int] = {}
    for r in rows:
        key = f"llm:{r.get('llm_adapter') or '-'}({r.get('llm_model') or '-'})"
        adapters[key] = adapters.get(key, 0) + 1

    return {
        "count": len(rows),
        "metrics": metrics,
        "over_2s_ratio": {
            "client_ttft_ms": _over_2s("client_ttft_ms"),
            "llm_first_token_ms": _over_2s("llm_first_token_ms"),
        },
        "tts_cache_hit_rate": tts_cache_hit_rate,
        "adapters": adapters,
    }


def _query_rows(
    conn: sqlite3.Connection,
    *,
    phase: str | None = None,
    upstream_mode: str | None = None,
    channel: str | None = None,
    limit: int = 5000,
) -> list[dict[str, Any]]:
    try:
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_latency_metrics'"
        ).fetchone()
    except sqlite3.Error:
        return []
    if not exists:
        return []
    clauses: list[str] = []
    params: list[Any] = []
    if phase:
        clauses.append("phase=?")
        params.append(phase)
    if upstream_mode and upstream_mode in VALID_UPSTREAM_MODES:
        clauses.append("upstream_mode=?")
        params.append(upstream_mode)
    if channel and channel in VALID_CHANNELS:
        clauses.append("channel=?")
        params.append(channel)
    where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
    sql = f"SELECT * FROM turn_latency_metrics {where} ORDER BY created_at DESC LIMIT ?"
    params.append(max(1, min(int(limit), 50_000)))
    conn.row_factory = sqlite3.Row
    return [dict(r) for r in conn.execute(sql, tuple(params)).fetchall()]


def summarize_conn(
    conn: sqlite3.Connection,
    *,
    phase: str | None = None,
    upstream_mode: str | None = None,
    channel: str | None = None,
    limit: int = 5000,
) -> dict[str, Any]:
    """对只读或读写 SQLite 连接汇总延迟指标；始终区分 real 与 mock。"""
    if upstream_mode in VALID_UPSTREAM_MODES:
        rows = _query_rows(conn, phase=phase, upstream_mode=upstream_mode, channel=channel, limit=limit)
        agg = _aggregate_rows(rows)
        return {
            "phase": phase or "all",
            "upstream_mode": upstream_mode,
            "is_simulated_upstream": upstream_mode == "mock",
            "note": "模拟上游（mock）结果不代表真实供应商延迟" if upstream_mode == "mock" else "真实上游实测数据",
            **agg,
        }

    rows = _query_rows(conn, phase=phase, upstream_mode=None, channel=channel, limit=limit)
    real_rows = [r for r in rows if r.get("upstream_mode") == "real"]
    mock_rows = [r for r in rows if r.get("upstream_mode") == "mock"]
    return {
        "phase": phase or "all",
        "upstream_mode": "all",
        "total_count": len(rows),
        "by_upstream_mode": {
            "real": {
                "is_simulated_upstream": False,
                "note": "真实上游实测数据",
                **_aggregate_rows(real_rows),
            },
            "mock": {
                "is_simulated_upstream": True,
                "note": "模拟上游（mock）结果不代表真实供应商延迟",
                **_aggregate_rows(mock_rows),
            },
        },
    }


def summarize(
    db: Any,
    *,
    phase: str | None = None,
    upstream_mode: str | None = None,
    channel: str | None = None,
    limit: int = 5000,
) -> dict[str, Any]:
    if db is None:
        return {"phase": phase or "all", "upstream_mode": upstream_mode or "all", "count": 0, "metrics": {}}
    ensure_schema(db)
    with db._lock:
        return summarize_conn(db.conn, phase=phase, upstream_mode=upstream_mode, channel=channel, limit=limit)


def compare_phases_conn(
    conn: sqlite3.Connection,
    before_phase: str,
    after_phase: str,
    *,
    upstream_mode: str = "real",
    channel: str | None = None,
    limit: int = 5000,
) -> dict[str, Any]:
    mode = _clean_mode(upstream_mode)
    before = summarize_conn(conn, phase=before_phase, upstream_mode=mode, channel=channel, limit=limit)
    after = summarize_conn(conn, phase=after_phase, upstream_mode=mode, channel=channel, limit=limit)
    delta_p50: dict[str, float | None] = {}
    delta_p90: dict[str, float | None] = {}
    for col in NUMERIC_METRICS:
        b50 = before["metrics"][col]["p50"]
        a50 = after["metrics"][col]["p50"]
        b90 = before["metrics"][col]["p90"]
        a90 = after["metrics"][col]["p90"]
        delta_p50[col] = round(a50 - b50, 2) if b50 is not None and a50 is not None else None
        delta_p90[col] = round(a90 - b90, 2) if b90 is not None and a90 is not None else None
    return {
        "before_phase": before_phase,
        "after_phase": after_phase,
        "upstream_mode": mode,
        "is_simulated_upstream": mode == "mock",
        "note": "模拟上游（mock）结果不代表真实供应商延迟" if mode == "mock" else "真实上游实测对比",
        "before": before,
        "after": after,
        "delta_p50_ms": delta_p50,
        "delta_p90_ms": delta_p90,
    }


def compare_phases(
    db: Any,
    before_phase: str,
    after_phase: str,
    *,
    upstream_mode: str = "real",
    channel: str | None = None,
    limit: int = 5000,
) -> dict[str, Any]:
    ensure_schema(db)
    with db._lock:
        return compare_phases_conn(
            db.conn,
            before_phase,
            after_phase,
            upstream_mode=upstream_mode,
            channel=channel,
            limit=limit,
        )


def _fmt(val: float | None) -> str:
    return "-" if val is None else f"{val:.1f} ms"


def format_summary_markdown(data: dict[str, Any]) -> str:
    lines = [f"# 延迟埋点汇总（phase={data.get('phase', 'all')}，mode={data.get('upstream_mode', 'all')}）", ""]
    if "by_upstream_mode" in data:
        for mode in ("real", "mock"):
            part = data["by_upstream_mode"][mode]
            tag = "【模拟上游 - 不代表真实延迟】" if mode == "mock" else "【真实上游】"
            lines.append(f"## {mode} {tag}（样本数：{part['count']}）")
            lines.append("")
            lines.append("| 指标 | 样本数 | P50（中位数） | P90 | 均值 |")
            lines.append("| --- | ---: | ---: | ---: | ---: |")
            for col in NUMERIC_METRICS:
                m = part["metrics"][col]
                lines.append(f"| `{col}` | {m['count']} | {_fmt(m['p50'])} | {_fmt(m['p90'])} | {_fmt(m['mean'])} |")
            lines.append("")
        return "\n".join(lines)

    if data.get("is_simulated_upstream"):
        lines.append("> ⚠️ **模拟上游（mock）压测/离线结果，不代表真实供应商延迟。**")
        lines.append("")
    lines.append(f"- 样本数：`{data.get('count', 0)}`")
    ratio = data.get("over_2s_ratio", {}).get("client_ttft_ms")
    if ratio is not None:
        lines.append(f"- 客户端首字 > 2s 占比：`{ratio * 100:.1f}%`")
    lines.append("")
    lines.append("| 指标 | 样本数 | P50（中位数） | P90 | 均值 |")
    lines.append("| --- | ---: | ---: | ---: | ---: |")
    for col in NUMERIC_METRICS:
        m = data["metrics"][col]
        lines.append(f"| `{col}` | {m['count']} | {_fmt(m['p50'])} | {_fmt(m['p90'])} | {_fmt(m['mean'])} |")
    return "\n".join(lines)


def format_comparison_markdown(cmp_data: dict[str, Any]) -> str:
    lines = [
        f"# 延迟改造前后对比（{cmp_data['before_phase']} → {cmp_data['after_phase']}，mode={cmp_data['upstream_mode']}）",
        "",
    ]
    if cmp_data.get("is_simulated_upstream"):
        lines.append("> ⚠️ **模拟上游（mock）结果，不代表真实供应商延迟。**")
        lines.append("")
    lines.append(
        f"- 改造前（`{cmp_data['before_phase']}`）样本数：`{cmp_data['before']['count']}`；"
        f"改造后（`{cmp_data['after_phase']}`）样本数：`{cmp_data['after']['count']}`"
    )
    lines.append("")
    lines.append("| 指标 | 改造前 P50 | 改造后 P50 | P50 变化 | 改造前 P90 | 改造后 P90 | P90 变化 |")
    lines.append("| --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for col in NUMERIC_METRICS:
        bm = cmp_data["before"]["metrics"][col]
        am = cmp_data["after"]["metrics"][col]
        d50 = cmp_data["delta_p50_ms"][col]
        d90 = cmp_data["delta_p90_ms"][col]
        lines.append(
            f"| `{col}` | {_fmt(bm['p50'])} | {_fmt(am['p50'])} | {_fmt(d50)} | "
            f"{_fmt(bm['p90'])} | {_fmt(am['p90'])} | {_fmt(d90)} |"
        )
    return "\n".join(lines)
