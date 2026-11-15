"""Reproducible synthetic chat/feed evaluation with an immutable Git baseline.

Default: export the versioned acceptance cases only. --live makes paid model calls
in isolated databases. --quick samples two bilingual characters. Reports preserve
failures and skips; blind-pair exports do not manufacture human preference scores.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import json
import logging
import os
import random
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

from character_quality_cases import VERSION, matrix

ROOT = Path(__file__).resolve().parents[1]


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str), encoding="utf-8")


class ObservedModel:
    def __init__(self, client, maximum):
        self.client, self.cfg, self.maximum = client, client.cfg, maximum
        self.calls = []

    @property
    def uses_mock(self):
        return self.client.uses_mock

    async def complete_json(self, messages, **kwargs):
        if len(self.calls) >= self.maximum:
            raise RuntimeError("evaluation_call_limit")
        record = {"kind": "json", "model": kwargs.get("model") or self.cfg.model,
                  "messages": messages, "settings": kwargs, "started": time.monotonic()}
        self.calls.append(record)
        try:
            record["output"] = await self.client.complete_json(messages, **kwargs)
            return record["output"]
        except BaseException as exc:
            record["error"] = type(exc).__name__
            raise
        finally:
            record["elapsed_ms"] = round((time.monotonic() - record.pop("started")) * 1000)

    async def stream_chat(self, messages, **kwargs):
        if len(self.calls) >= self.maximum:
            raise RuntimeError("evaluation_call_limit")
        record = {"kind": "stream", "model": self.cfg.model, "messages": messages,
                  "settings": kwargs, "output": "", "started": time.monotonic()}
        self.calls.append(record)
        try:
            async for delta in self.client.stream_chat(messages, **kwargs):
                record["output"] += delta
                yield delta
        except BaseException as exc:
            record["error"] = type(exc).__name__
            raise
        finally:
            record["elapsed_ms"] = round((time.monotonic() - record.pop("started")) * 1000)


async def worker(args):
    # A separate interpreter is essential: baseline and candidate must not share
    # already imported app modules, global pools, lexicons or runtime settings.
    sys.path.insert(0, str(Path(args.backend_root) / "backend"))
    os.environ["SE_LOAD_DOTENV"] = "0"
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env", override=False)
    os.environ["SE_CHARACTER_QUALITY"] = "1" if args.variant == "candidate" else "0"
    os.environ["SE_MEDIA_ENABLED"] = "0"
    logging.disable(logging.CRITICAL)
    from app.config import get_settings
    from app.llm.client import LLMClient
    from app.llm.runtime_config import LLMConfigStore, apply_to_settings
    from app.v2.chat_service import ChatService, split_emotion
    from app.v2.db import DB
    from app.v2.memory import MemoryManager
    from app.v3 import event_posts, life_events, persona_context, speech_dna
    from app.v3.schema import ensure_schema

    cfg = get_settings().llm.model_copy(deep=True)
    apply_to_settings(cfg, LLMConfigStore(str(ROOT / "data"), env_defaults=cfg.model_dump()).config)
    cfg.max_retries = 0
    cfg.timeout_s = 27
    client = LLMClient(cfg)
    if client.uses_mock or not client.configured:
        raise RuntimeError("A configured real model is required")
    observed = ObservedModel(client, args.max_calls)
    # Probe once before a large paid matrix; old code may otherwise silently use
    # mock replies after an authentication failure and look falsely successful.
    try:
        await observed.complete_json([{"role": "user", "content": 'Return JSON {"ok":true}'}],
                                     max_tokens=25, timeout_s=8)
    except Exception as exc:
        write_json(Path(args.out), {"case_version": VERSION, "variant": args.variant,
                   "status": "model_unavailable", "error": type(exc).__name__, "model": cfg.model,
                   "results": [], "model_calls": observed.calls})
        await client.aclose()
        raise RuntimeError("Configured model preflight failed; see report. No quality conclusions are valid.") from None
    cases = matrix(personas=args.personas, rounds=args.rounds, days=args.days, repeats=args.repeats)
    results = []
    run_root = Path(args.out).parent
    run_root.mkdir(parents=True, exist_ok=True)
    # Static fixtures, identical in both revisions. They test contextual continuity;
    # separate life-thread tests exercise the event generator itself.
    anchor = datetime.now(timezone.utc).replace(hour=12, minute=0, second=0, microsecond=0) - timedelta(days=args.days)
    clock = anchor
    persona_context._now = lambda: clock
    event_posts._utcnow = lambda: clock
    life_events._now_utc = lambda: clock
    try:
        with tempfile.TemporaryDirectory(prefix="quality-db-", dir=run_root) as temp:
            for number, case in enumerate(cases):
                person = case["persona"]
                random.seed(case["repeat"])
                db = DB(str(Path(temp) / f"{number}.db"))
                db.init()
                ensure_schema(db, seed=False)
                try:
                    values = {**person, "interests": json.dumps(person["interests"]), "status": "active",
                              "ai_config": json.dumps({"character_life": {"small_goals": ["Finish arranging the shelf"],
                               "concerns": ["Making time for a personal project"], "public_boundaries": ["Keep private chats private"]}})}
                    columns = list(values)
                    with db._lock, db.conn:
                        db.conn.execute(f"INSERT INTO personas ({','.join(columns)}) VALUES ({','.join('?' for _ in columns)})",
                                        [values[k] for k in columns])
                    await speech_dna.ensure_persona_dna(db, None, use_llm=False)
                    friend = db.create_friend({"name": person["nickname"], "persona_id": person["id"],
                        "reply_language": person["language"], "native_lang": person["language"],
                        "city": person["city"], "timezone": person["timezone"], "nationality": person["country"],
                        "occupation": person["occupation"], "bio": person["bio"], "personality_prompt": person["personality"]})
                    chat = ChatService(SimpleNamespace(llm=observed), db, MemoryManager(db, observed), None, None, None)
                    clock = anchor
                    known_event = {"persona_id": person["id"], "participants": [person["id"]], "event_type": "entertainment",
                        "title": "Stopped reading a book", "description": "Stopped halfway because the characters were uninteresting. Kept the bookmark.",
                        "start_time": (clock - timedelta(hours=3)).isoformat(), "end_time": (clock - timedelta(hours=2)).isoformat(),
                        "event_status": "completed", "source_type": "llm", "visibility": "public", "dedupe_key": "book", "day": clock.date().isoformat()}
                    life_events.add_event(db, known_event)
                    rows = []
                    for index, text in enumerate(case["turns"]):
                        clock += timedelta(minutes=1)
                        user = db.add_message(friend["id"], "user", text, msg_type="text")
                        history = db.recent_messages(friend["id"], 21)
                        history = [row for row in history if row["id"] != user["id"]]
                        before = len(observed.calls)
                        started = time.monotonic()
                        try:
                            generated = await chat._llm_reply(friend, text, history, [])
                            display, _ = split_emotion(generated)
                            message = db.add_message(friend["id"], "friend", display, msg_type="text")
                            if hasattr(chat, "_commit_delivered_reply"):
                                chat._commit_delivered_reply(generated, message)
                            row = {"kind": "chat", "index": index, "input": text, "output": display, "status": "accepted"}
                        except Exception as exc:
                            row = {"kind": "chat", "index": index, "input": text, "output": "", "status": "unavailable", "error": type(exc).__name__}
                        if row["status"] == "accepted" and any(c.get("error") for c in observed.calls[before:]):
                            row["status"] = "fallback"
                        row.update(elapsed_ms=round((time.monotonic() - started) * 1000), calls=len(observed.calls)-before)
                        rows.append(row)
                        friend = db.update_friend(friend["id"], total_turns=index+1)
                        if index in (7, 15, 19):
                            await chat.memory.after_turn(friend)
                    for day in range(case["days"]):
                        clock = anchor + timedelta(days=day)
                        details = ["Started arranging the shelf; left one pile unfinished.", "Sorted another pile, still unfinished.",
                                   "Paused work on the shelf to think about its layout.", "Moved a few books; still unfinished.",
                                   "Decided to leave one shelf empty.", "Finished arranging the shelf.", "Kept the finished shelf as it was."]
                        event = {"persona_id": person["id"], "participants": [person["id"]], "event_type": "entertainment",
                            "title": "Arranging a shelf", "description": details[day], "start_time": (clock-timedelta(hours=2)).isoformat(),
                            "end_time": (clock-timedelta(hours=1)).isoformat(), "event_status": "completed", "source_type": "llm",
                            "visibility": "public", "dedupe_key": f"shelf:{day}", "day": clock.date().isoformat()}
                        event["id"], _ = life_events.add_event(db, event)
                        stored = dict(db.conn.execute("SELECT * FROM personas WHERE id=?", (person["id"],)).fetchone())
                        before = len(observed.calls)
                        try:
                            post = await event_posts.generate_post_for_participant(db, observed, event, stored)
                            rows.append({"kind": "post", "index": day, "input": details[day], "output": (post or {}).get("content", ""),
                                         "status": "accepted" if post else "skipped", "calls": len(observed.calls)-before})
                        except Exception as exc:
                            rows.append({"kind": "post", "index": day, "input": details[day], "output": "", "status": "unavailable",
                                         "error": type(exc).__name__, "calls": len(observed.calls)-before})
                    tables = {r[0] for r in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                    facts = [dict(r) for r in db.conn.execute("SELECT * FROM character_facts")] if "character_facts" in tables else []
                    results.append({"persona": person, "repeat": case["repeat"], "rows": rows, "committed_facts": facts})
                    # Save after each character, so later failures cannot discard paid samples.
                    write_json(Path(args.out), {"case_version": VERSION, "variant": args.variant, "model": cfg.model,
                        "scope": "isolated synthetic contextual continuity; provider load is tested separately",
                        "results": results, "model_calls": observed.calls})
                    print(f"{args.variant}: {number+1}/{len(cases)} characters, calls={len(observed.calls)}", flush=True)
                finally:
                    db.close()
    finally:
        await client.aclose()


def freeze_backend(ref, destination):
    archive = subprocess.run(["git", "archive", ref, "backend/app"], cwd=ROOT, check=True, capture_output=True).stdout
    root = destination.resolve()
    with tarfile.open(fileobj=io.BytesIO(archive)) as stream:
        for entry in stream:
            target = (root / entry.name).resolve()
            if not target.is_relative_to(root) or not entry.isfile() or "/static/" in entry.name:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(stream.extractfile(entry).read())


def export_blind(baseline, candidate, out):
    rows, answers = [], []
    rng = random.Random(1440)
    base = {(case["persona"]["id"], case["repeat"], row["kind"], row["index"]): row
            for case in baseline["results"] for row in case["rows"]}
    for case in candidate["results"]:
        for row in case["rows"]:
            key = (case["persona"]["id"], case["repeat"], row["kind"], row["index"])
            other = base.get(key)
            if not other:
                continue
            pair = [other, row]
            if rng.randrange(2):
                pair.reverse()
            pair_id = hashlib.sha256(json.dumps(key).encode()).hexdigest()[:12]
            rows.append({"id": pair_id, "persona": case["persona"], "kind": row["kind"], "input": row["input"],
                         "a": pair[0]["output"], "b": pair[1]["output"], "a_status": pair[0]["status"], "b_status": pair[1]["status"],
                         "preference": "", "naturalness": "", "distinctiveness": "", "consistency_notes": ""})
            answers.append({"id": pair_id, "candidate_side": "b" if pair[1] is row else "a"})
    write_json(out / "blind-pairs.json", rows)
    write_json(out / "blind-key.json", answers)
    return len(rows)


def main(args):
    out = (ROOT / args.out).resolve()
    if args.quick:
        args.personas, args.rounds, args.days, args.repeats = 2, 8, 2, 1
    cases = matrix(personas=args.personas, rounds=args.rounds, days=args.days, repeats=args.repeats)
    if args.worker:
        asyncio.run(worker(args))
        return
    out.mkdir(parents=True, exist_ok=True)
    revision = subprocess.run(["git", "rev-parse", args.baseline_ref], cwd=ROOT, capture_output=True, check=True, text=True).stdout.strip()
    diff = subprocess.run(["git", "diff", "--", "backend/app"], cwd=ROOT, capture_output=True, check=True).stdout
    manifest = {"case_version": VERSION, "baseline_ref": revision, "candidate_diff_sha256": hashlib.sha256(diff).hexdigest(),
                "source_hashes": {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest()
                                  for p in sorted((ROOT / "backend" / "app").rglob("*.py"))},
                "cases": cases, "dimensions": {k: getattr(args, k) for k in ("personas", "rounds", "days", "repeats")},
                "live": args.live, "human_review": "pending", "acceptance": "At least 60 valid blind pairs; 65% human preference; no major fact/privacy regressions"}
    write_json(out / "manifest.json", manifest)
    if not args.live:
        print(f"Cases exported: {len(cases)} character runs; pass --live to make model requests.")
        return
    with tempfile.TemporaryDirectory(prefix="quality-baseline-", dir=out) as temp:
        freeze_backend(revision, Path(temp))
        for variant, backend in (("baseline", temp), ("candidate", str(ROOT))):
            command = [sys.executable, str(Path(__file__).resolve()), "--worker", "--live", "--variant", variant,
                       "--backend-root", backend, "--out", str(out / (variant + ".json")), "--max-calls", str(args.max_calls)]
            for key in ("personas", "rounds", "days", "repeats"):
                command.extend(["--" + key, str(getattr(args, key))])
            subprocess.run(command, cwd=ROOT, check=True)
    baseline = json.loads((out / "baseline.json").read_text(encoding="utf-8"))
    candidate = json.loads((out / "candidate.json").read_text(encoding="utf-8"))
    count = export_blind(baseline, candidate, out)
    summary = {"pairs": count, "human_review": "pending", "variants": {}}
    for name, report in (("baseline", baseline), ("candidate", candidate)):
        rows = [row for item in report["results"] for row in item["rows"]]
        summary["variants"][name] = {"outputs": len(rows), "accepted": sum(r["status"] == "accepted" for r in rows),
            "skipped": sum(r["status"] == "skipped" for r in rows), "unavailable": sum(r["status"] == "unavailable" for r in rows),
            "fallback": sum(r["status"] == "fallback" for r in rows),
            "calls": len(report["model_calls"]), "failed_calls": sum(bool(c.get("error")) for c in report["model_calls"])}
    write_json(out / "summary.json", summary)
    print(json.dumps(summary, ensure_ascii=False))
    if any(item["failed_calls"] for item in summary["variants"].values()):
        raise SystemExit("Model failures occurred; this run cannot establish character quality.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--out", default=".tmp/character-quality-eval")
    parser.add_argument("--baseline-ref", default="HEAD")
    parser.add_argument("--personas", type=int, default=6)
    parser.add_argument("--rounds", type=int, default=20)
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--max-calls", type=int, default=1200, help="Hard maximum per variant")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--variant", default="candidate", help=argparse.SUPPRESS)
    parser.add_argument("--backend-root", default=str(ROOT), help=argparse.SUPPRESS)
    main(parser.parse_args())
