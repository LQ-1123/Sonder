from datetime import datetime, timezone

import pytest

from app.v2.db import DB
from app.v3 import daily_schedules as schedules
from app.v3 import penpal, schedule_planner
from app.v3.identity import reset_current_user, set_current_user
from app.v3.schema import ensure_schema


@pytest.fixture
def db(tmp_path):
    value = DB(str(tmp_path / "companion_plans.db"))
    value.init()
    ensure_schema(value, seed=False)
    penpal.ensure_schema(value)
    yield value
    value.close()


def _companion(pid="pp_comp_f", archetype="companion_female", **patch):
    base = {
        "id": pid,
        "nickname": "桑妮薇娅" if archetype == "companion_female" else "桑尼维亚",
        "occupation": "插画与手作爱好者" if archetype == "companion_female" else "独立书店兼职编辑",
        "timezone": "Asia/Shanghai",
        "language": "zh",
        "archetype_id": archetype,
        "bio": "住在安静街角的小屋里。",
        "personality": "克制礼貌、观察细腻",
        "interests": [],
    }
    base.update(patch)
    return base


def _legacy(pid="pp_legacy", archetype="penpal_en"):
    return {
        "id": pid,
        "nickname": "Alex",
        "occupation": "Designer",
        "timezone": "Europe/London",
        "language": "en",
        "archetype_id": archetype,
        "bio": "Designs books.",
        "personality": "Warm",
        "interests": ["reading"],
    }


def test_is_companion_persona_matches_archetype_prefix_only():
    assert schedules.is_companion_persona({"archetype_id": "companion_female"}) is True
    assert schedules.is_companion_persona({"archetype_id": "companion_male"}) is True
    assert schedules.is_companion_persona({"archetype_id": "  companion_custom  "}) is True
    assert schedules.is_companion_persona({"archetype_id": "penpal_en"}) is False
    assert schedules.is_companion_persona({"archetype_id": ""}) is False
    assert schedules.is_companion_persona({}) is False
    assert schedules.is_companion_persona(None) is False


@pytest.mark.parametrize("archetype", ["companion_female", "companion_male"])
def test_companion_template_consecutive_days_and_year_rollover_never_repeat(archetype):
    persona = _companion(pid=f"pp_{archetype}", archetype=archetype)
    days = ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]
    prev_seq = None
    for day in days:
        entries = schedules._companion_template(
            persona,
            day,
            yesterday_activities=prev_seq,
        )
        schedules.validate_entries(persona, entries)
        assert entries[0]["activity"] == "sleep"
        assert entries[-1]["activity"] == "sleep"
        daytime = [e for e in entries if e["kind"] != "sleep"]
        assert 6 <= len(daytime) <= 8
        seq = [e["activity"] for e in daytime]
        assert all(a in schedules.COMPANION_MAIN_ACTIVITIES for a in seq)
        assert "tea" not in seq
        assert "relaxing" not in seq
        assert set(seq) == set(schedules.COMPANION_MAIN_ACTIVITIES)
        for a, b in zip(seq, seq[1:]):
            assert a != b, f"{day} has adjacent duplicate {a}: {seq}"
        for entry in daytime:
            dur_min = (
                datetime.fromisoformat(entry["end_at"])
                - datetime.fromisoformat(entry["start_at"])
            ).total_seconds() / 60
            assert 60 <= dur_min <= 150, f"{day} block duration {dur_min} out of range"
        if prev_seq is not None:
            assert seq != prev_seq, f"{day} repeated yesterday sequence {seq}"
            assert seq[0] != prev_seq[0], f"{day} repeated yesterday first activity {seq[0]}"
        prev_seq = seq

    # Also verify calling consecutive days without passing yesterday_activities explicitly
    # never recurses infinitely and still avoids repeating across the year rollover.
    dec31 = [
        e["activity"]
        for e in schedules._companion_template(persona, "2026-12-31")
        if e["kind"] != "sleep"
    ]
    jan01 = [
        e["activity"]
        for e in schedules._companion_template(persona, "2027-01-01")
        if e["kind"] != "sleep"
    ]
    assert jan01 != dec31
    assert jan01[0] != dec31[0]


@pytest.mark.parametrize("bad_activity", ["tea", "relaxing", "surfing"])
def test_validate_entries_rejects_tea_and_relaxing(bad_activity):
    persona = _companion()
    entries = schedules.template(persona, "2026-12-31")
    entries[1] = {**entries[1], "activity": bad_activity}
    with pytest.raises(ValueError, match="invalid_schedule_activity"):
        schedules.validate_entries(persona, entries)


def test_read_infers_activity_for_legacy_rows_and_midnight_sleep(db):
    persona = _companion(pid="pp_legacy_row")
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO personas(id,nickname,occupation,timezone,bio,archetype_id,status) "
            "VALUES(?,?,?,?,?,?,?)",
            (
                persona["id"],
                persona["nickname"],
                persona["occupation"],
                persona["timezone"],
                persona["bio"],
                persona["archetype_id"],
                "private_penpal",
            ),
        )
        legacy_entries = [
            {
                "kind": "sleep",
                "title": "休息",
                "start_at": "2026-12-30T15:00:00+00:00",  # 23:00 Asia/Shanghai
                "end_at": "2026-12-30T23:00:00+00:00",    # 07:00 Asia/Shanghai
            },
            {
                "kind": "leisure",
                "title": "在素描本上画桌角绿植",
                "start_at": "2026-12-30T23:00:00+00:00",
                "end_at": "2026-12-31T02:00:00+00:00",
            },
            {
                "kind": "leisure",
                "title": "玩一会儿掌机解谜关",
                "start_at": "2026-12-31T02:00:00+00:00",
                "end_at": "2026-12-31T05:00:00+00:00",
            },
            {
                "kind": "leisure",
                "title": "翻一会儿散文集",
                "start_at": "2026-12-31T05:00:00+00:00",
                "end_at": "2026-12-31T09:00:00+00:00",
            },
            {
                "kind": "work",
                "title": "用电脑整理这周的照片",
                "start_at": "2026-12-31T09:00:00+00:00",
                "end_at": "2026-12-31T15:00:00+00:00",
            },
            {
                "kind": "sleep",
                "title": "休息",
                "start_at": "2026-12-31T15:00:00+00:00",
                "end_at": "2026-12-31T23:00:00+00:00",
            },
        ]
        import json

        db.conn.execute(
            "INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at,revision) "
            "VALUES(?,?,?,?,?,?,1)",
            (
                persona["id"],
                "2026-12-31",
                "Asia/Shanghai",
                json.dumps(legacy_entries, ensure_ascii=False),
                "template",
                "2026-12-30T15:00:00+00:00",
            ),
        )

    midnight_0015 = datetime(2026, 12, 30, 16, 15, tzinfo=timezone.utc)  # 2026-12-31 00:15 CST
    res = schedules.read(db, persona["id"], "2026-12-31", now=midnight_0015)
    assert [e["activity"] for e in res["entries"]] == [
        "sleep",
        "drawing",
        "gaming",
        "reading",
        "laptop",
        "sleep",
    ]
    assert res["current"]["activity"] == "sleep"


def test_planner_normalize_coerces_llm_tea_and_relaxing_slips():
    persona = _companion()
    assert "archetype_id" in schedule_planner.PUBLIC_FIELDS
    day = "2026-12-31"
    baseline = schedules.stable_entries(persona["id"], schedules.template(persona, day))
    from zoneinfo import ZoneInfo

    zone = ZoneInfo("Asia/Shanghai")
    wake = datetime.fromisoformat(baseline[0]["end_at"]).astimezone(zone).strftime("%H:%M")
    bed_dt = datetime.fromisoformat(baseline[-1]["start_at"]).astimezone(zone)
    bed = "24:00" if bed_dt.strftime("%Y-%m-%d") > day else bed_dt.strftime("%H:%M")

    data = {
        "activities": [
            {"start": wake, "end": "09:30", "kind": "leisure", "activity": "tea", "title": "坐在窗边歇一会儿"},
            {"start": "09:30", "end": "12:00", "kind": "leisure", "activity": "drawing", "title": "在素描本画桌角植物"},
            {"start": "12:00", "end": "14:30", "kind": "leisure", "activity": "relaxing", "title": "翻一会儿散文集"},
            {"start": "14:30", "end": "17:30", "kind": "leisure", "activity": "reading", "title": "继续看短篇小说"},
            {"start": "17:30", "end": "20:00", "kind": "leisure", "activity": "gaming", "title": "玩一会儿掌机解谜关"},
            {"start": "20:00", "end": bed, "kind": "work", "activity": "laptop", "title": "整理这周拍的窗景照片"},
        ]
    }
    normalized = schedule_planner.normalize(persona, day, baseline, data)
    assert normalized[0]["start_at"] == baseline[0]["start_at"]
    assert normalized[0]["end_at"] == baseline[0]["end_at"]
    assert normalized[0]["activity"] == "sleep"
    assert normalized[-1]["start_at"] == baseline[-1]["start_at"]
    assert normalized[-1]["end_at"] == baseline[-1]["end_at"]
    assert normalized[-1]["activity"] == "sleep"

    daytime = [e for e in normalized if e["kind"] != "sleep"]
    seq = [e["activity"] for e in daytime]
    assert all(a in schedules.COMPANION_MAIN_ACTIVITIES for a in seq)
    assert "tea" not in seq
    assert "relaxing" not in seq
    assert seq[2] == "reading"  # inferred from 翻一会儿散文集
    for a, b in zip(seq, seq[1:]):
        assert a != b, f"normalized output has adjacent duplicate {a}: {seq}"


def test_legacy_persona_template_unchanged():
    for archetype in ("penpal_en", ""):
        persona = _legacy(archetype=archetype)
        entries = schedules.template(persona, "2026-11-17")
        titles = {e["title"] for e in entries if e["kind"] != "sleep"}
        assert "日常工作" in titles
        assert "兴趣与放松" in titles
        assert schedule_planner.generic(entries) is True


def test_quick_start_companion_seeds_today_schedule(db):
    tok = set_current_user("u_sched_qs")
    try:
        moment = datetime(2026, 12, 31, 4, 0, tzinfo=timezone.utc)  # 12:00 Asia/Shanghai
        res = penpal.quick_start_companion(
            db, "u_sched_qs", gender="female", request_id="qs-sched-1", now=moment
        )
        persona_id = res["penpal"]["persona_id"]
        row = schedules._existing(db, persona_id, "2026-12-31")
        assert row is not None
        assert row["source"] == "template"
        assert row["timezone"] == "Asia/Shanghai"
        daytime = [e for e in row["entries"] if e["kind"] != "sleep"]
        assert 6 <= len(daytime) <= 8
        assert all(e.get("activity") in schedules.COMPANION_MAIN_ACTIVITIES for e in daytime)
        read_res = schedules.read(db, persona_id, "2026-12-31", now=moment)
        assert read_res["current"] is not None
        assert read_res["current"]["activity"] in schedules.COMPANION_MAIN_ACTIVITIES
    finally:
        reset_current_user(tok)


def test_infer_activity_word_boundaries_and_fallback():
    assert schedules.infer_activity("sleep", "休息") == "sleep"
    assert schedules.infer_activity("daily", "breakfast with bread") == "idle"
    assert schedules.infer_activity("leisure", "在素描本上画桌角绿植") == "drawing"
    assert schedules.infer_activity("leisure", "玩掌机小游戏") == "gaming"
    assert schedules.infer_activity("leisure", "翻一会儿散文集") == "reading"
    assert schedules.infer_activity("work", "在电脑上写代码整理照片") == "laptop"
    assert schedules.infer_activity("work", "用电脑做下周计划") == "laptop"
    assert schedules.infer_activity("work", "在电脑上翻译文档") == "laptop"
    fallback = schedules.infer_activity("leisure", "安静坐着", seed_key="pp:2026-12-31:1")
    assert fallback in schedules.COMPANION_MAIN_ACTIVITIES
    assert fallback == schedules.infer_activity("leisure", "安静坐着", seed_key="pp:2026-12-31:1")


async def test_run_due_upgrades_companion_template_preserving_started_and_respecting_manual(db):
    from zoneinfo import ZoneInfo

    persona = _companion(pid="pp_upgrade")
    with db._lock, db.conn:
        db.conn.execute(
            "INSERT INTO personas(id,nickname,occupation,timezone,bio,personality,interests,archetype_id,status) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (
                persona["id"],
                persona["nickname"],
                persona["occupation"],
                persona["timezone"],
                persona["bio"],
                persona["personality"],
                "[]",
                persona["archetype_id"],
                "private_penpal",
            ),
        )
    day = "2026-12-31"
    zone = ZoneInfo("Asia/Shanghai")
    # 10:00 CST so sleep + first daytime block have already started.
    now = datetime(2026, 12, 31, 2, 0, tzinfo=timezone.utc)
    original = schedules.ensure(db, persona["id"], day, source="template", now=now)
    started = [e for e in original["entries"] if datetime.fromisoformat(e["start_at"]) <= now]
    assert len(started) >= 2

    class CompanionPlanner:
        uses_mock = False

        def __init__(self):
            self.payloads = []
            self.systems = []

        async def complete_json(self, messages, **kwargs):
            import json

            self.systems.append(messages[0]["content"])
            payload = json.loads(messages[1]["content"])
            self.payloads.append(payload)
            wake = payload["awake_start"]
            bed = payload["awake_end"]
            return json.dumps({
                "activities": [
                    {"start": wake, "end": "09:30", "kind": "work", "activity": "laptop", "title": "用电脑整理清晨拍的窗光照片"},
                    {"start": "09:30", "end": "12:00", "kind": "leisure", "activity": "drawing", "title": "在素描本上描摹窗边植物"},
                    {"start": "12:00", "end": "14:30", "kind": "leisure", "activity": "reading", "title": "翻读桌边的建筑散文书"},
                    {"start": "14:30", "end": "17:00", "kind": "leisure", "activity": "gaming", "title": "打两局复古像素掌机"},
                    {"start": "17:00", "end": "19:30", "kind": "work", "activity": "laptop", "title": "在电脑上归档本周阅读笔记"},
                    {"start": "19:30", "end": "21:30", "kind": "leisure", "activity": "reading", "title": "继续读完书签折起的章节"},
                    {"start": "21:30", "end": bed, "kind": "leisure", "activity": "drawing", "title": "在手账里画今天的雨夜小图"},
                ]
            })

    llm = CompanionPlanner()
    res = await schedules.run_due(db, llm, now=now)
    assert res["planned"] == 1
    assert len(llm.payloads) == 1
    assert "yesterday_activities" in llm.payloads[0]
    assert llm.payloads[0]["persona"]["archetype_id"] == "companion_female"
    assert all(a in schedules.COMPANION_MAIN_ACTIVITIES for a in llm.payloads[0]["yesterday_activities"])
    assert "tea" in llm.systems[0] and "relaxing" in llm.systems[0]

    upgraded = schedules._existing(db, persona["id"], day)
    assert upgraded["source"] == "llm"
    assert upgraded["entries"][:len(started)] == started
    assert any("建筑散文书" in e["title"] for e in upgraded["entries"])

    # Manual schedule must never be overwritten even for companion personas.
    with db._lock, db.conn:
        db.conn.execute(
            "UPDATE role_daily_schedules SET source='manual' WHERE persona_id=? AND local_date=?",
            (persona["id"], day),
        )
    res2 = await schedules.run_due(db, llm, now=now)
    assert res2["planned"] == 0
    assert len(llm.payloads) == 1

