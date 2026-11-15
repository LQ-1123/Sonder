"""Score completed human blind comparisons without inventing missing votes."""
from __future__ import annotations

import argparse
import json
from pathlib import Path


def score(pairs: list, key: list) -> dict:
    answers = {item["id"]: item["candidate_side"] for item in key}
    seen = set()
    wins = losses = ties = excluded = 0
    violations = []
    for item in pairs:
        identity = item.get("id")
        if identity in seen:
            raise ValueError("Duplicate comparison ID")
        seen.add(identity)
        choice = item.get("preference", "")
        if choice not in {"a", "b", "tie"} or identity not in answers:
            excluded += 1
            continue
        if item.get("a_status") != "accepted" or item.get("b_status") != "accepted":
            excluded += 1
            continue
        if item.get("candidate_major_conflict") is True or item.get("candidate_privacy_violation") is True:
            violations.append(identity)
        if choice == "tie":
            ties += 1
        elif choice == answers[identity]:
            wins += 1
        else:
            losses += 1
    valid = wins + losses + ties
    rate = wins / valid if valid else None
    return {"valid_pairs": valid, "candidate_wins": wins, "baseline_wins": losses, "ties": ties,
            "excluded_or_unreviewed": excluded, "candidate_preference": rate,
            "major_or_privacy_regressions": violations,
            "acceptance": "passed" if valid >= 60 and rate >= 0.65 and not violations else "not_met",
            "note": "Human reviews only. Calls, skips and service availability are reported separately."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pairs", type=Path)
    parser.add_argument("key", type=Path)
    args = parser.parse_args()
    print(json.dumps(score(json.loads(args.pairs.read_text(encoding="utf-8")),
                           json.loads(args.key.read_text(encoding="utf-8"))), ensure_ascii=False, indent=2))
