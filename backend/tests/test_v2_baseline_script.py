"""第 0 周基线统计脚本测试（TDD）：只读打开、D1/D7/D28 留存、周有效外语练习量与零 PII 输出。"""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

SHANGHAI = ZoneInfo("Asia/Shanghai")
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "sonder_v2_baseline.py"


def _ts_sh(day: str, hour: int = 10) -> tuple[str, float]:
    dt = datetime.fromisoformat(f"{day}T{hour:02d}:00:00").replace(tzinfo=SHANGHAI)
    utc = dt.astimezone(timezone.utc)
    return utc.isoformat(timespec="seconds"), utc.timestamp()


def _build_fixture_db(path: Path) -> Path:
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE v3_accounts (
            user_id TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            created_at TEXT NOT NULL
        );
        CREATE TABLE friends (
            id TEXT PRIMARY KEY,
            owner_user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            reply_language TEXT DEFAULT 'en'
        );
        CREATE TABLE messages (
            id TEXT PRIMARY KEY,
            friend_id TEXT NOT NULL,
            sender TEXT NOT NULL,
            msg_type TEXT DEFAULT 'text',
            transcript TEXT NOT NULL DEFAULT '',
            duration_ms INTEGER DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE engagement_actions (
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            source_id TEXT NOT NULL,
            created_at REAL NOT NULL
        );
        CREATE TABLE saved_expressions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            better_expression TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        """
    )

    # Cohort 1: u1 created 2026-11-01 (eligible for D1, D7, D28 as of 2026-12-10)
    # Active on D0 (11-01), D1 (11-02), D7 (11-08), D28 (11-29)
    # Cohort 2: u2 created 2026-11-01 (eligible for D1, D7, D28)
    # Active only on D0 (11-01) and D7 (11-08) -> retained at D7, not D1/D28
    # Cohort 3: u3 created 2026-12-05 (eligible for D1 only as of 2026-12-10; NOT eligible for D7/D28!)
    # Active on D0 (12-05) and D1 (12-06)
    u1_c, u1_ts0 = _ts_sh("2026-11-01", 10)
    u2_c, u2_ts0 = _ts_sh("2026-11-01", 11)
    u3_c, u3_ts0 = _ts_sh("2026-12-05", 10)
    conn.executemany(
        "INSERT INTO v3_accounts VALUES (?,?,?,?)",
        [
            ("u1", "alice.secret@example.com", "active", u1_c),
            ("u2", "bob.secret@example.com", "active", u2_c),
            ("u3", "carol.secret@example.com", "active", u3_c),
        ],
    )
    conn.executemany(
        "INSERT INTO friends VALUES (?,?,?,?)",
        [
            ("f1", "u1", "Giulia", "en"),
            ("f2", "u2", "Morten", "de"),
            ("f3", "u3", "Haruto", "ja"),
        ],
    )

    # Engagement actions
    actions = [
        ("u1", "chat", "a1", u1_ts0),
        ("u1", "chat", "a2", _ts_sh("2026-11-02", 12)[1]),
        ("u1", "chat", "a3", _ts_sh("2026-11-08", 12)[1]),
        ("u1", "chat", "a4", _ts_sh("2026-11-29", 12)[1]),
        ("u2", "chat", "b1", u2_ts0),
        ("u2", "chat", "b2", _ts_sh("2026-11-08", 12)[1]),
        ("u3", "chat", "c1", u3_ts0),
        ("u3", "chat", "c2", _ts_sh("2026-12-06", 12)[1]),
    ]
    conn.executemany("INSERT INTO engagement_actions VALUES (?,?,?,?)", actions)

    # Messages in week 2026-11-02..11-08 (ISO week W45):
    # u1: 2 English text msgs (3 words + 4 words = 7 words), 1 Chinese text msg (ignored by Latin heuristic),
    #     1 English voice msg (90_000 ms = 1.5 min -> adds 1.5, NOT double counted as text!),
    #     1 friend msg (ignored)
    # => u1 weekly practice = 2 + 90/60 = 3.5
    # u2: 1 German text msg (5 words), 1 German voice msg (30_000 ms = 0.5 min -> adds 0.5)
    # => u2 weekly practice = 1 + 30/60 = 1.5
    # Average across active users in W45 (u1, u2) = (3.5 + 1.5) / 2 = 2.5
    m_w45_a, _ = _ts_sh("2026-11-02", 14)
    m_w45_b, _ = _ts_sh("2026-11-08", 15)
    m_w49, _ = _ts_sh("2026-12-06", 12)
    conn.executemany(
        "INSERT INTO messages VALUES (?,?,?,?,?,?,?)",
        [
            ("m1", "f1", "user", "text", "Hello secret world", 0, m_w45_a),
            ("m2", "f1", "user", "text", "How are you today", 0, m_w45_b),
            ("m3", "f1", "user", "text", "今天天气真好哈哈", 0, m_w45_b),
            ("m4", "f1", "user", "voice", "This voice transcript must not double count", 90_000, m_w45_b),
            ("m5", "f1", "friend", "text", "Friend reply ignored", 0, m_w45_b),
            ("m6", "f2", "user", "text", "Guten Tag wie geht es", 0, m_w45_b),
            ("m7", "f2", "user", "voice", "Ich bin gut", 30_000, m_w45_b),
            # Japanese non-Latin text for u3 (approximated as non-Latin when messages.language absent)
            ("m8", "f3", "user", "text", "こんにちは元気ですか", 0, m_w49),
        ],
    )
    conn.executemany(
        "INSERT INTO saved_expressions VALUES (?,?,?,?)",
        [
            ("e1", "u1", "catch up soon", m_w45_a),
            ("e2", "u1", "sounds good", m_w45_b),
            ("e3", "u2", "alles klar", m_w45_b),
        ],
    )
    conn.commit()
    conn.close()
    return path


def test_baseline_script_readonly_retention_practice_and_zero_pii(tmp_path):
    db_path = _build_fixture_db(tmp_path / "legacy_v464.db")
    mtime_before = db_path.stat().st_mtime_ns
    size_before = db_path.stat().st_size

    out_json = tmp_path / "baseline.json"
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "--db",
            str(db_path),
            "--as-of",
            "2026-12-10",
            "--format",
            "json",
            "--out",
            str(out_json),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert db_path.stat().st_mtime_ns == mtime_before
    assert db_path.stat().st_size == size_before

    raw_json = out_json.read_text(encoding="utf-8")
    # 绝不含聊天正文、邮箱或原始用户 PII
    for forbidden in ("alice.secret@example.com", "bob.secret@example.com", "Hello secret world", "This voice transcript"):
        assert forbidden not in raw_json

    report = json.loads(raw_json)
    ret = report["retention"]
    # D1 eligible: u1, u2, u3 (3); retained: u1, u3 (2) -> 2/3
    assert ret["d1"]["eligible"] == 3
    assert ret["d1"]["retained"] == 2
    assert ret["d1"]["rate"] == pytest.approx(2 / 3, rel=1e-3)
    # D7 eligible: u1, u2 (2) (u3 created 12-05, only 5 days before 12-10!); retained: u1, u2 (2) -> 1.0
    assert ret["d7"]["eligible"] == 2
    assert ret["d7"]["retained"] == 2
    assert ret["d7"]["rate"] == pytest.approx(1.0)
    # D28 eligible: u1, u2 (2); retained: u1 (1) -> 0.5
    assert ret["d28"]["eligible"] == 2
    assert ret["d28"]["retained"] == 1
    assert ret["d28"]["rate"] == pytest.approx(0.5)

    # 校验 2026-W45 练习量口径：u1=3.5, u2=1.5, 人均=2.5，且语音转写未被重复计为文字消息
    w45 = next(w for w in report["weekly_practice"]["weeks"] if w["week"] == "2026-W45")
    assert w45["active_users"] == 2
    assert w45["avg_practice_volume"] == pytest.approx(2.5)
    assert w45["avg_foreign_text_messages"] == pytest.approx(1.5)  # (2 + 1) / 2
    assert w45["avg_foreign_voice_minutes"] == pytest.approx(1.0)  # (1.5 + 0.5) / 2
    assert w45["avg_foreign_words"] == pytest.approx(6.0)  # (7 + 5) / 2
    assert w45["avg_saved_expressions"] == pytest.approx(1.5)  # (2 + 1) / 2

    # 显式包含近似规则免责声明
    assert any("拉丁" in note for note in report["notes"])

    # Markdown 输出同样可读且不含 PII
    proc_md = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "--db",
            str(db_path),
            "--as-of",
            "2026-12-10",
            "--since",
            "2026-11-01",
            "--until",
            "2026-12-10",
            "--format",
            "markdown",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_md.returncode == 0, proc_md.stderr
    assert "D1" in proc_md.stdout and "D7" in proc_md.stdout and "D28" in proc_md.stdout
    assert "拉丁字母" in proc_md.stdout and "非拉丁" in proc_md.stdout
    assert "alice.secret@example.com" not in proc_md.stdout
    assert "Hello secret world" not in proc_md.stdout


def test_baseline_script_uses_messages_language_column_and_both_format(tmp_path):
    db_path = tmp_path / "with_lang.db"
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE v3_accounts (user_id TEXT PRIMARY KEY, email TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE friends (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE messages (
            id TEXT PRIMARY KEY, friend_id TEXT NOT NULL, sender TEXT NOT NULL,
            msg_type TEXT DEFAULT 'text', transcript TEXT NOT NULL DEFAULT '',
            duration_ms INTEGER DEFAULT 0, language TEXT DEFAULT '', created_at TEXT NOT NULL
        );
        """
    )
    t0, _ = _ts_sh("2026-12-01", 10)
    conn.execute("INSERT INTO v3_accounts VALUES ('u_ja', 'ja@example.com', ?)", (t0,))
    conn.execute("INSERT INTO friends VALUES ('f_ja', 'u_ja', 'Haruto')")
    conn.executemany(
        "INSERT INTO messages VALUES (?,?,?,?,?,?,?,?)",
        [
            ("m1", "f_ja", "user", "text", "こんにちは元気ですか", 0, "ja", t0),
            ("m2", "f_ja", "user", "text", "中文闲聊不算外语", 0, "zh", t0),
        ],
    )
    conn.commit()
    conn.close()

    out_base = tmp_path / "out_report"
    proc = subprocess.run(
        [sys.executable, str(SCRIPT), "--db", str(db_path), "--as-of", "2026-12-05", "--format", "both", "--out", str(out_base)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    json_file = out_base.with_suffix(".json")
    md_file = out_base.with_suffix(".md")
    assert json_file.exists() and md_file.exists()
    data = json.loads(json_file.read_text(encoding="utf-8"))
    assert data["weekly_practice"]["overall"]["avg_foreign_text_messages"] == pytest.approx(1.0)
    assert data["weekly_practice"]["overall"]["avg_practice_volume"] == pytest.approx(1.0)

