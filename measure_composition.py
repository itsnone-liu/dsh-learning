#!/usr/bin/env python3
"""Measure the character composition of DSH session logs.

Evidence for `docs/05-memory-chain-diagnosis.md` and `docs/06-evidence.md` E3:
how much of a session log is user prose vs assistant prose vs tool traces.

Usage:
    python3 measure_composition.py [--min-bytes 100000] [--max-bytes 600000] [--limit 6]

Notes:
  * session logs are zstd MULTI-FRAME; `zstandard.decompress()` only decodes the
    first frame, so this script shells out to `zstdcat` (safe) and streams it.
  * tool/result text lives at data.message.content[0].content[0].text (NOT
    data.message.content[0].text) — the nesting is wrapped in a tool-result block.
"""
import argparse
import collections
import json
import os
import subprocess
import sys

DEFAULT_ROOT = os.path.expanduser("~/.dsh/sessions")


def iter_events(path):
    proc = subprocess.run(["zstdcat", path], capture_output=True, check=False)
    for line in proc.stdout.split(b"\n"):
        line = line.strip()
        if not line:
            continue
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue


def text_of_blocks(blocks):
    total = 0
    for b in blocks or []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "tool-result":
            total += sum(len(c.get("text") or "") for c in (b.get("content") or []))
        elif b.get("type") == "text":
            total += len(b.get("text") or "")
    return total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=DEFAULT_ROOT)
    ap.add_argument("--min-bytes", type=int, default=100_000)
    ap.add_argument("--max-bytes", type=int, default=600_000)
    ap.add_argument("--limit", type=int, default=6)
    args = ap.parse_args()

    paths = []
    for dirpath, _dirnames, filenames in os.walk(args.root):
        for fn in filenames:
            if not fn.endswith(".zstd"):
                continue
            p = os.path.join(dirpath, fn)
            try:
                size = os.path.getsize(p)
            except OSError:
                continue
            if args.min_bytes <= size <= args.max_bytes:
                paths.append((size, p))
    paths.sort(reverse=True)
    selected = [p for _size, p in paths[: args.limit]]
    if not selected:
        print("no session log matched the size window", file=sys.stderr)
        return 1

    chars = collections.Counter()
    counts = collections.Counter()
    for path in selected:
        for ev in iter_events(path):
            etype = ev.get("type")
            data = ev.get("data") or {}
            counts[etype] += 1
            if etype == "tool/result":
                chars["tool_result_text"] += text_of_blocks(
                    (data.get("message") or {}).get("content")
                )
            elif etype == "tool/call":
                chars["tool_call_args"] += len(str(data.get("arguments") or ""))
            elif etype == "user/message":
                chars["user_text"] += text_of_blocks(data.get("content"))
            elif etype == "assistant/message":
                chars["assistant_text"] += text_of_blocks(
                    (data.get("message") or {}).get("content")
                )

    total = sum(chars.values()) or 1
    print(f"sessions = {len(selected)}, events = {sum(counts.values())}")
    for key, value in chars.most_common():
        print(f"{key:20s} {value:12,d}  {100 * value / total:5.1f}%")
    tool_side = chars["tool_result_text"] + chars["tool_call_args"]
    print(f"\ntool-side share = {100 * tool_side / total:.1f}%  "
          f"(invisible to text-only background review)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())