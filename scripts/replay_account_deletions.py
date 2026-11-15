"""Replay the latest signed deletion ledger onto an OFFLINE restored database."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

from app.v2.db import DB
from app.v3.account_deletion import read_ledger, replay_ledger


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True)
    parser.add_argument("--ledger", required=True, help="Latest retained ledger, not the stale backup's ledger")
    parser.add_argument("--data-root", required=True)
    parser.add_argument("--apply", action="store_true", help="Only with restored application/workers stopped")
    args = parser.parse_args()
    ledger = read_ledger(args.ledger)
    if not args.apply:
        print(json.dumps({"apply": False, "accounts_to_erase": len(ledger["deletions"])})); return 0
    db = DB(args.database); db.init()
    try:
        result = replay_ledger(db, args.ledger, args.data_root)
        print(json.dumps(result)); return 0 if result["pending"] == 0 else 1
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
