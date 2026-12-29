"""只读导出 F1 延迟分段埋点汇总或改造前后对比报告。

绝不修改目标数据库（以 SQLite ``mode=ro`` 只读打开），不输出聊天正文或密钥，
并显式区分 ``real`` 与 ``mock``（模拟上游结果标明不可当作真实延迟）。
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path
from urllib.parse import quote

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.v3 import latency_metrics  # noqa: E402


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    resolved = db_path.resolve()
    if not resolved.exists():
        raise FileNotFoundError(f"数据库不存在: {resolved}")
    uri = f"file:{quote(resolved.as_posix())}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="只读导出 Sonder F1 延迟分段埋点报告")
    parser.add_argument("--db", required=True, help="SQLite 数据库路径（只读打开）")
    parser.add_argument("--phase", default=None, help="仅汇总指定 phase（如 m0_before）")
    parser.add_argument("--before", default=None, help="改造前 phase（与 --after 同用输出对比）")
    parser.add_argument("--after", default=None, help="改造后 phase（与 --before 同用输出对比）")
    parser.add_argument("--mode", choices=("real", "mock", "all"), default="all", help="上游模式过滤")
    parser.add_argument("--channel", default=None, help="按通道过滤（chat_text/chat_voice/call 等）")
    parser.add_argument("--format", choices=("json", "markdown"), default="markdown", help="输出格式")
    parser.add_argument("--out", default=None, help="可选：写入指定文件")
    args = parser.parse_args(argv)

    conn = _open_readonly(Path(args.db))
    try:
        if args.before and args.after:
            mode = "real" if args.mode == "all" else args.mode
            payload = latency_metrics.compare_phases_conn(
                conn, args.before, args.after, upstream_mode=mode, channel=args.channel
            )
            rendered = (
                json.dumps(payload, ensure_ascii=False, indent=2)
                if args.format == "json"
                else latency_metrics.format_comparison_markdown(payload)
            )
        else:
            mode = None if args.mode == "all" else args.mode
            payload = latency_metrics.summarize_conn(
                conn, phase=args.phase, upstream_mode=mode, channel=args.channel
            )
            rendered = (
                json.dumps(payload, ensure_ascii=False, indent=2)
                if args.format == "json"
                else latency_metrics.format_summary_markdown(payload)
            )
    finally:
        conn.close()

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
