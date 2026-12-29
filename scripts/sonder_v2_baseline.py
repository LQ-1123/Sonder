"""Sonder v2 第 0 周基线统计脚本（只读，不修改目标数据库，不输出正文或 PII）。

统计口径（Sonder v2 设计文档 5.1 / 5.3）：
1. 留存（Asia/Shanghai 自然日）：D1、D7、D28；未满对应天数的用户不计入该留存分母。
2. 核心指标（每活跃用户每周有效外语练习量）：
   ``用户发出的外语文字消息数 + 用户外语语音时长（秒） / 60``
   - 语音消息转写不重复计为文字消息；不足 1 分钟按比例累计。
   - 外语判定：优先读 ``messages.language``（若列存在且非空且非 zh）；
     回退至近似规则「拉丁字母 [A-Za-z] 占非空白字符 > 50%」，
     并在报告显式注明该近似规则会漏算日语等非拉丁语种。
3. 三个原始量（人均每周外语文字消息数、词数、语音秒/分钟数）与表达本人均每周收录数。
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

SHANGHAI = ZoneInfo("Asia/Shanghai")
_LATIN_RE = re.compile(r"[A-Za-z]")
_WORD_RE = re.compile(r"\S+")


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    resolved = db_path.resolve()
    if not resolved.exists():
        raise FileNotFoundError(f"数据库不存在: {resolved}")
    uri = f"file:{quote(resolved.as_posix())}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _tables(conn: sqlite3.Connection) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'"):
        name = str(row[0])
        if name.startswith("sqlite_"):
            continue
        cols = {str(r[1]) for r in conn.execute(f'PRAGMA table_info("{name}")')}
        out[name] = cols
    return out


def _parse_shanghai_date(raw: Any) -> date | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        try:
            return datetime.fromtimestamp(float(raw), tz=timezone.utc).astimezone(SHANGHAI).date()
        except (OSError, ValueError, OverflowError):
            return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        # Handle both ISO8601 (with/without Z or offset) and SQLite "YYYY-MM-DD HH:MM:SS"
        norm = text.replace("Z", "+00:00")
        if "T" not in norm and " " in norm:
            norm = norm.replace(" ", "T", 1)
        dt = datetime.fromisoformat(norm)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(SHANGHAI).date()
    except ValueError:
        try:
            return date.fromisoformat(text[:10])
        except ValueError:
            return None


def _is_foreign_message(transcript: str, language: str | None = None) -> tuple[bool, bool]:
    """返回 (是否外语, 是否使用了拉丁字母近似规则)。"""
    lang = str(language or "").strip().lower()
    if lang:
        head = lang.replace("_", "-").split("-")[0]
        return head not in {"zh", "cn", "chinese"}, False
    non_ws = [ch for ch in (transcript or "") if not ch.isspace()]
    if not non_ws:
        return False, True
    latin = sum(1 for ch in non_ws if _LATIN_RE.match(ch))
    return (latin / len(non_ws)) > 0.5, True


def _iso_week_key(day: date) -> str:
    iso = day.isocalendar()
    return f"{iso.year}-W{iso.week:02d}"


def _in_range(day: date, since: date | None, until: date | None) -> bool:
    if since and day < since:
        return False
    if until and day > until:
        return False
    return True


def compute_baseline(
    conn: sqlite3.Connection,
    *,
    since: date | None = None,
    until: date | None = None,
    as_of: date | None = None,
) -> dict[str, Any]:
    tables = _tables(conn)
    observed_days: list[date] = []

    # 1) 用户注册/起始日 + 活跃日集合（Asia/Shanghai 自然日）
    cohort_day: dict[str, date] = {}
    active_days: dict[str, set[date]] = defaultdict(set)

    if "v3_accounts" in tables:
        for row in conn.execute("SELECT user_id, created_at FROM v3_accounts"):
            uid = str(row["user_id"] or "").strip()
            d = _parse_shanghai_date(row["created_at"])
            if uid and d:
                cohort_day[uid] = d
                observed_days.append(d)

    if "v3_users" in tables:
        for row in conn.execute("SELECT id, created_at FROM v3_users"):
            uid = str(row["id"] or "").strip()
            d = _parse_shanghai_date(row["created_at"])
            if uid and d and uid not in cohort_day:
                cohort_day[uid] = d
                observed_days.append(d)

    if "engagement_actions" in tables:
        for row in conn.execute("SELECT user_id, created_at FROM engagement_actions"):
            uid = str(row["user_id"] or "").strip()
            d = _parse_shanghai_date(row["created_at"])
            if uid and d:
                active_days[uid].add(d)
                observed_days.append(d)

    # 2) 消息与周外语练习量统计
    # week -> uid -> metrics
    weekly_users: dict[str, dict[str, dict[str, float]]] = defaultdict(
        lambda: defaultdict(lambda: {"text_msgs": 0.0, "words": 0.0, "voice_seconds": 0.0, "saved_exprs": 0.0})
    )
    used_latin_fallback = False
    has_msg_lang_col = "messages" in tables and "language" in tables["messages"]

    if "messages" in tables and "friends" in tables:
        friend_cols = tables["friends"]
        owner_expr = "COALESCE(NULLIF(f.owner_user_id, ''), 'local')" if "owner_user_id" in friend_cols else "'local'"
        lang_expr = "m.language AS msg_lang" if has_msg_lang_col else "'' AS msg_lang"
        sql = f"""
            SELECT {owner_expr} AS user_id, m.sender, m.msg_type, m.transcript,
                   COALESCE(m.duration_ms, 0) AS duration_ms, m.created_at, {lang_expr}
            FROM messages m
            JOIN friends f ON f.id = m.friend_id
        """
        for row in conn.execute(sql):
            if str(row["sender"] or "") != "user":
                continue
            uid = str(row["user_id"] or "").strip()
            d = _parse_shanghai_date(row["created_at"])
            if not uid or not d:
                continue
            active_days[uid].add(d)
            observed_days.append(d)
            if not _in_range(d, since, until):
                continue

            msg_type = str(row["msg_type"] or "text").strip().lower()
            if msg_type in ("ad", "call_summary", "system"):
                continue
            transcript = str(row["transcript"] or "")
            is_foreign, approx = _is_foreign_message(transcript, row["msg_lang"])
            if approx:
                used_latin_fallback = True

            wk = _iso_week_key(d)
            bucket = weekly_users[wk][uid]
            if msg_type == "voice":
                # 语音消息转写不重复计为文字消息与文字词数
                if is_foreign:
                    dur_s = max(0.0, float(row["duration_ms"] or 0) / 1000.0)
                    bucket["voice_seconds"] += dur_s
            else:
                if is_foreign:
                    bucket["text_msgs"] += 1.0
                    bucket["words"] += float(len(_WORD_RE.findall(transcript)))

    # 补齐：如果某用户仅出现在 engagement_actions，确保其活跃周也计入周活跃人数
    for uid, days in active_days.items():
        if uid not in cohort_day and days:
            cohort_day[uid] = min(days)
        for d in days:
            if _in_range(d, since, until):
                _ = weekly_users[_iso_week_key(d)][uid]

    # 3) 表达本收录量
    if "saved_expressions" in tables:
        expr_cols = tables["saved_expressions"]
        uid_expr = "COALESCE(NULLIF(user_id, ''), 'local')" if "user_id" in expr_cols else "'local'"
        for row in conn.execute(f"SELECT {uid_expr} AS user_id, created_at FROM saved_expressions"):
            uid = str(row["user_id"] or "").strip()
            d = _parse_shanghai_date(row["created_at"])
            if uid and d and _in_range(d, since, until):
                weekly_users[_iso_week_key(d)][uid]["saved_exprs"] += 1.0

    # 确定统计截止日 as_of
    effective_as_of = as_of or until or (max(observed_days) if observed_days else datetime.now(SHANGHAI).date())

    # 4) 留存（D1 / D7 / D28）
    filtered_cohorts = {
        uid: d for uid, d in cohort_day.items()
        if _in_range(d, since, until)
    }
    retention: dict[str, dict[str, Any]] = {}
    for label, offset in (("d1", 1), ("d7", 7), ("d28", 28)):
        eligible_uids = [
            uid for uid, start_d in filtered_cohorts.items()
            if (effective_as_of - start_d).days >= offset
        ]
        retained_uids = [
            uid for uid in eligible_uids
            if (filtered_cohorts[uid] + timedelta(days=offset)) in active_days.get(uid, set())
        ]
        elig_n = len(eligible_uids)
        ret_n = len(retained_uids)
        retention[label] = {
            "offset_days": offset,
            "eligible": elig_n,
            "retained": ret_n,
            "rate": round(ret_n / elig_n, 4) if elig_n > 0 else None,
        }

    # 5) 汇总每周练习量
    weeks_out: list[dict[str, Any]] = []
    all_vols: list[float] = []
    all_texts: list[float] = []
    all_words: list[float] = []
    all_voice_s: list[float] = []
    all_exprs: list[float] = []

    for wk in sorted(weekly_users.keys()):
        users_map = weekly_users[wk]
        n = len(users_map)
        if n == 0:
            continue
        sum_text = sum(v["text_msgs"] for v in users_map.values())
        sum_words = sum(v["words"] for v in users_map.values())
        sum_voice_s = sum(v["voice_seconds"] for v in users_map.values())
        sum_exprs = sum(v["saved_exprs"] for v in users_map.values())
        vols = [v["text_msgs"] + v["voice_seconds"] / 60.0 for v in users_map.values()]
        sum_vol = sum(vols)

        all_vols.extend(vols)
        all_texts.extend(v["text_msgs"] for v in users_map.values())
        all_words.extend(v["words"] for v in users_map.values())
        all_voice_s.extend(v["voice_seconds"] for v in users_map.values())
        all_exprs.extend(v["saved_exprs"] for v in users_map.values())

        weeks_out.append(
            {
                "week": wk,
                "active_users": n,
                "avg_practice_volume": round(sum_vol / n, 4),
                "avg_foreign_text_messages": round(sum_text / n, 4),
                "avg_foreign_words": round(sum_words / n, 4),
                "avg_foreign_voice_seconds": round(sum_voice_s / n, 2),
                "avg_foreign_voice_minutes": round((sum_voice_s / 60.0) / n, 4),
                "avg_saved_expressions": round(sum_exprs / n, 4),
            }
        )

    user_weeks = len(all_vols)
    overall_weekly = {
        "user_week_samples": user_weeks,
        "avg_practice_volume": round(sum(all_vols) / user_weeks, 4) if user_weeks else None,
        "avg_foreign_text_messages": round(sum(all_texts) / user_weeks, 4) if user_weeks else None,
        "avg_foreign_words": round(sum(all_words) / user_weeks, 4) if user_weeks else None,
        "avg_foreign_voice_seconds": round(sum(all_voice_s) / user_weeks, 2) if user_weeks else None,
        "avg_foreign_voice_minutes": round((sum(all_voice_s) / 60.0) / user_weeks, 4) if user_weeks else None,
        "avg_saved_expressions": round(sum(all_exprs) / user_weeks, 4) if user_weeks else None,
    }

    notes = [
        "统计口径：自然日按 Asia/Shanghai 切分；核心练习量 = 外语文字消息数 + 外语语音时长(秒)/60（不足 1 分钟按比例累计，语音转写不重复计为文字消息）。",
        "未满 1/7/28 天的用户已从对应留存分母中排除（见 eligible 字段）。",
    ]
    if used_latin_fallback or not has_msg_lang_col:
        notes.append(
            "外语判定近似说明：历史 messages 表无 language 字段，使用「拉丁字母 [A-Za-z] 占非空白字符 > 50%」近似判断，会漏算日语、韩语等非拉丁语种。"
        )
    else:
        notes.append("外语判定使用 messages.language 字段（非中文计为外语）。")

    return {
        "timezone": "Asia/Shanghai",
        "as_of": effective_as_of.isoformat(),
        "since": since.isoformat() if since else None,
        "until": until.isoformat() if until else None,
        "total_users_in_cohort": len(filtered_cohorts),
        "retention": retention,
        "weekly_practice": {
            "formula": "foreign_text_messages + foreign_voice_seconds / 60",
            "overall": overall_weekly,
            "weeks": weeks_out,
        },
        "notes": notes,
    }


def format_markdown(report: dict[str, Any]) -> str:
    def _pct(val: float | None) -> str:
        return "-" if val is None else f"{val * 100:.1f}%"

    def _num(val: float | None) -> str:
        return "-" if val is None else f"{val:.2f}"

    lines = [
        "# Sonder 第 0 周基线统计报告（只读聚合 · 零 PII）",
        "",
        f"- 时区：`{report['timezone']}`",
        f"- 统计截止日：`{report['as_of']}`（范围：`{report['since'] or '不限'}` ~ `{report['until'] or '不限'}`）",
        f"- 纳入队列用户数：`{report['total_users_in_cohort']}`",
        "",
        "## 1. 留存率（D1 / D7 / D28）",
        "",
        "| 指标 | 留存人数 | 满足天数分母（eligible） | 留存率 |",
        "| --- | ---: | ---: | ---: |",
    ]
    for label in ("d1", "d7", "d28"):
        item = report["retention"][label]
        lines.append(
            f"| {label.upper()} | {item['retained']} | {item['eligible']} | {_pct(item['rate'])} |"
        )

    ov = report["weekly_practice"]["overall"]
    lines.extend(
        [
            "",
            "## 2. 每活跃用户每周有效外语练习量",
            "",
            f"- 计算公式：`{report['weekly_practice']['formula']}`",
            f"- 汇总样本（活跃人·周）：`{ov['user_week_samples']}`",
            f"- 人均每周有效练习量：`{_num(ov['avg_practice_volume'])}`",
            f"- 原始量：人均每周外语文字 `{_num(ov['avg_foreign_text_messages'])}` 条 / "
            f"词数 `{_num(ov['avg_foreign_words'])}` / "
            f"外语语音 `{_num(ov['avg_foreign_voice_minutes'])}` 分钟（`{_num(ov['avg_foreign_voice_seconds'])}` 秒）/ "
            f"表达本收录 `{_num(ov['avg_saved_expressions'])}` 条",
            "",
            "| 周次 | 活跃人数 | 人均练习量 | 人均外语文字 | 人均词数 | 人均语音(分) | 人均表达本 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for wk in report["weekly_practice"]["weeks"]:
        lines.append(
            f"| {wk['week']} | {wk['active_users']} | {_num(wk['avg_practice_volume'])} | "
            f"{_num(wk['avg_foreign_text_messages'])} | {_num(wk['avg_foreign_words'])} | "
            f"{_num(wk['avg_foreign_voice_minutes'])} | {_num(wk['avg_saved_expressions'])} |"
        )
    lines.extend(["", "## 3. 口径与近似说明", ""])
    for note in report["notes"]:
        lines.append(f"- {note}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sonder 第 0 周只读基线统计脚本")
    parser.add_argument("--db", required=True, help="SQLite 数据库路径（只读打开）")
    parser.add_argument("--format", choices=("json", "markdown", "both"), default="markdown", help="输出格式")
    parser.add_argument("--out", default=None, help="可选：输出文件路径（both 模式自动写入 .json 与 .md）")
    parser.add_argument("--since", default=None, help="起始日期 YYYY-MM-DD（Asia/Shanghai）")
    parser.add_argument("--until", default=None, help="结束日期 YYYY-MM-DD（Asia/Shanghai）")
    parser.add_argument("--as-of", default=None, help="留存判定截止日 YYYY-MM-DD（默认取 until 或库中最新日）")
    args = parser.parse_args(argv)

    since = date.fromisoformat(args.since) if args.since else None
    until = date.fromisoformat(args.until) if args.until else None
    as_of = date.fromisoformat(args.as_of) if args.as_of else None

    conn = _open_readonly(Path(args.db))
    try:
        report = compute_baseline(conn, since=since, until=until, as_of=as_of)
    finally:
        conn.close()

    json_text = json.dumps(report, ensure_ascii=False, indent=2)
    md_text = format_markdown(report)

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        if args.format == "both":
            base = out_path.with_suffix("")
            base.with_suffix(".json").write_text(json_text + "\n", encoding="utf-8")
            base.with_suffix(".md").write_text(md_text + "\n", encoding="utf-8")
        elif args.format == "json":
            out_path.write_text(json_text + "\n", encoding="utf-8")
        else:
            out_path.write_text(md_text + "\n", encoding="utf-8")
    else:
        if args.format == "json":
            print(json_text)
        elif args.format == "markdown":
            print(md_text)
        else:
            print(md_text)
            print("\n--- JSON ---\n")
            print(json_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
