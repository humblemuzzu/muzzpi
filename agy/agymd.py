#!/usr/bin/env python3
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import glob
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
from urllib.parse import unquote, urlparse

APP_DIR = os.path.expanduser("~/.gemini/antigravity-cli")
CONV_DIR = os.path.join(APP_DIR, "conversations")
SUMMARIES_DB = os.path.join(APP_DIR, "conversation_summaries.db")
STEP_USER_INPUT = 14
STEP_PLANNER_RESPONSE = 15


def decode_varint(buf: bytes, pos: int) -> tuple[int, int]:
    res = 0
    shift = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            return res, pos
        shift += 7
        if shift > 70:
            raise ValueError("varint overflow")
    raise ValueError("truncated varint")


def parse_proto(buf: bytes) -> dict[int, list[tuple[int, object]]]:
    pos = 0
    n = len(buf)
    out: dict[int, list[tuple[int, object]]] = {}
    while pos < n:
        try:
            tag, pos = decode_varint(buf, pos)
        except ValueError:
            break
        fno = tag >> 3
        wire = tag & 7
        if wire == 0:
            try:
                val, pos = decode_varint(buf, pos)
            except ValueError:
                break
            out.setdefault(fno, []).append((wire, val))
        elif wire == 1:
            if pos + 8 > n:
                break
            out.setdefault(fno, []).append((wire, buf[pos : pos + 8]))
            pos += 8
        elif wire == 2:
            try:
                ln, pos = decode_varint(buf, pos)
            except ValueError:
                break
            if pos + ln > n:
                break
            out.setdefault(fno, []).append((wire, buf[pos : pos + ln]))
            pos += ln
        elif wire == 5:
            if pos + 4 > n:
                break
            out.setdefault(fno, []).append((wire, buf[pos : pos + 4]))
            pos += 4
        else:
            break
    return out


def first_str(msg: dict[int, list[tuple[int, object]]], fno: int) -> str:
    for wire, val in msg.get(fno, ()):
        if wire == 2 and isinstance(val, (bytes, bytearray)):
            text = val.decode("utf-8", errors="replace").strip()
            if text:
                return text
    return ""


def first_bytes(msg: dict[int, list[tuple[int, object]]], fno: int) -> bytes | None:
    for wire, val in msg.get(fno, ()):
        if wire == 2 and isinstance(val, (bytes, bytearray)):
            return bytes(val)
    return None


def extract_timestamp(outer: dict[int, list[tuple[int, object]]]) -> datetime | None:
    meta_bytes = first_bytes(outer, 5)
    if not meta_bytes:
        return None
    meta = parse_proto(meta_bytes)
    ts_bytes = first_bytes(meta, 1)
    if not ts_bytes:
        return None
    ts = parse_proto(ts_bytes)
    for wire, val in ts.get(1, ()):
        if wire == 0 and isinstance(val, int) and val > 0:
            return datetime.fromtimestamp(val, tz=timezone.utc)
    return None


def extract_user_prompt(outer: dict[int, list[tuple[int, object]]]) -> str:
    raw = first_bytes(outer, 19)
    if not raw:
        return ""
    u = parse_proto(raw)
    text = first_str(u, 2) or first_str(u, 1)
    if not text:
        parts: list[str] = []
        for wire, val in u.get(3, ()):
            if wire == 2 and isinstance(val, (bytes, bytearray)):
                item_text = first_str(parse_proto(bytes(val)), 1)
                if item_text:
                    parts.append(item_text)
        text = "\n".join(parts).strip()
    if text:
        return text
    img_count = len(u.get(5, ())) + len(u.get(9, ()))
    if img_count:
        return f"[{img_count} image(s) attached]"
    return ""


def extract_planner_parts(outer: dict[int, list[tuple[int, object]]]) -> tuple[str, str]:
    raw = first_bytes(outer, 20)
    if not raw:
        return "", ""
    pr = parse_proto(raw)
    thinking = first_str(pr, 16) or first_str(pr, 3)
    response = first_str(pr, 8) or first_str(pr, 1)
    return thinking, response


def load_summary(conv_id: str) -> tuple[str, str]:
    if not os.path.exists(SUMMARIES_DB):
        return "", ""
    try:
        con = sqlite3.connect(f"file:{SUMMARIES_DB}?mode=ro", uri=True, timeout=5)
        con.execute("PRAGMA query_only = ON")
        row = con.execute(
            "SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?",
            (conv_id,),
        ).fetchone()
        con.close()
    except sqlite3.Error:
        return "", ""
    if not row:
        return "", ""
    title = (row[0] or "").strip()
    cwd = ""
    if row[1]:
        try:
            uris = json.loads(row[1])
            if isinstance(uris, list) and uris:
                parsed = urlparse(uris[0])
                cwd = unquote(parsed.path) if parsed.scheme == "file" else str(uris[0])
        except Exception:
            pass
    return title, cwd


def db_latest_mtime(db_path: str) -> float:
    mt = os.path.getmtime(db_path)
    wal = db_path + "-wal"
    if os.path.exists(wal):
        try:
            mt = max(mt, os.path.getmtime(wal))
        except OSError:
            pass
    return mt


def copy_to_clipboard(text: str) -> bool:
    for cmd in (["pbcopy"], ["wl-copy"], ["xclip", "-selection", "clipboard"]):
        if shutil.which(cmd[0]):
            r = subprocess.run(cmd, input=text, text=True, check=False)
            return r.returncode == 0
    return False


def resolve_db(target: str | None) -> tuple[str, str]:
    if target and os.path.isfile(target):
        cid = os.path.basename(target)
        if cid.endswith(".db"):
            cid = cid[:-3]
        return cid, os.path.abspath(target)

    dbs = sorted(
        glob.glob(os.path.join(CONV_DIR, "*.db")),
        key=db_latest_mtime,
        reverse=True,
    )
    if not dbs:
        raise FileNotFoundError(f"No conversations found in {CONV_DIR}")

    if not target:
        best = dbs[0]
        return os.path.basename(best)[:-3], best

    exact = os.path.join(CONV_DIR, f"{target}.db")
    if os.path.isfile(exact):
        return target, exact

    matches = [p for p in dbs if os.path.basename(p).startswith(target)]
    if len(matches) == 1:
        return os.path.basename(matches[0])[:-3], matches[0]
    if len(matches) > 1:
        ids = ", ".join(os.path.basename(m)[:-3] for m in matches[:5])
        raise ValueError(f"Ambiguous conversation prefix '{target}': {ids}")
    raise FileNotFoundError(f"Conversation not found: {target}")


def slug(text: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", text).strip("_")
    return cleaned or "unknown"


def extract_turns(
    db_path: str, include_thinking: bool, final_only: bool
) -> tuple[datetime | None, list[tuple[str, list[tuple[str, str]]]]]:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    con.execute("PRAGMA query_only = ON")
    rows = con.execute(
        "SELECT step_type, step_payload FROM steps WHERE step_type IN (?, ?) ORDER BY idx",
        (STEP_USER_INPUT, STEP_PLANNER_RESPONSE),
    ).fetchall()
    con.close()

    started_at: datetime | None = None
    turns: list[tuple[str, list[tuple[str, str]]]] = []
    cur_user: str | None = None
    cur_replies: list[tuple[str, str]] = []

    def flush() -> None:
        nonlocal cur_user, cur_replies
        if cur_user is not None or cur_replies:
            replies = cur_replies
            if final_only and replies:
                with_text = [r for r in replies if r[1]]
                replies = [with_text[-1]] if with_text else [replies[-1]]
            turns.append((cur_user or "", replies))
        cur_user = None
        cur_replies = []

    for step_type, payload in rows:
        if not payload:
            continue
        outer = parse_proto(payload)
        if started_at is None:
            started_at = extract_timestamp(outer)
        if step_type == STEP_USER_INPUT:
            prompt = extract_user_prompt(outer)
            if prompt:
                flush()
                cur_user = prompt
        elif step_type == STEP_PLANNER_RESPONSE:
            thinking, response = extract_planner_parts(outer)
            if not include_thinking:
                thinking = ""
            if thinking or response:
                cur_replies.append((thinking, response))

    flush()
    return started_at, turns


def format_markdown(
    conv_id: str,
    db_path: str,
    title: str,
    cwd: str,
    started_at: datetime | None,
    turns: list[tuple[str, list[tuple[str, str]]]],
    last_turns: int | None,
) -> tuple[str, str]:
    if last_turns and last_turns > 0:
        turns = turns[-last_turns:]

    project = os.path.basename(cwd.rstrip("/")) if cwd else "unknown"
    stamp_dt = (started_at or datetime.now(timezone.utc)).astimezone()
    stamp = stamp_dt.strftime("%Y%m%d_%H%M%S")
    filename = f"{slug(project)}_agy_{stamp}_{conv_id[:8]}.md"

    lines = ["AGY SESSION (processed)", f"id: {conv_id}"]
    if title:
        lines.append(f"title: {title}")
    if started_at:
        lines.append(f"started: {started_at.strftime('%Y-%m-%dT%H:%M:%SZ')}")
    if cwd:
        lines.append(f"cwd: {cwd}")
    lines.append(f"source: {db_path}")
    if last_turns and last_turns > 0:
        lines.append(f"turns: last {last_turns}")
    lines.append("")

    for user_text, replies in turns:
        if user_text:
            lines.append(f"USER: {user_text.rstrip()}")
            lines.append("")
        for thinking, response in replies:
            blocks: list[str] = []
            if thinking:
                blocks.append(f"[thinking]\n{thinking.rstrip()}\n[/thinking]")
            if response:
                blocks.append(response.rstrip())
            if blocks:
                lines.append("ASSISTANT: " + "\n\n".join(blocks))
                lines.append("")

    return "\n".join(lines), filename


def main() -> int:
    if hasattr(signal, "SIGPIPE"):
        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    parser = argparse.ArgumentParser(
        prog="agymd",
        description="Export an Antigravity CLI session to Markdown (prompts, thinking, and responses — no tool calls).",
    )
    parser.add_argument("target", nargs="?", help="Conversation ID, unique prefix, or .db path (default: latest)")
    parser.add_argument(
        "-r",
        "--conversation",
        "--resume",
        dest="conversation",
        help="Conversation ID or unique prefix (same flag as agy)",
    )
    parser.add_argument("-c", "--continue", dest="latest", action="store_true", help="Export the most recent conversation")
    parser.add_argument("-o", "--out", help="Output file path or directory (default: current directory)")
    parser.add_argument("-n", "--last", type=int, help="Only export the last N user turns")
    parser.add_argument("--no-thinking", action="store_true", help="Omit model thinking blocks")
    parser.add_argument("--final-only", action="store_true", help="Only keep the final assistant response per user turn")
    parser.add_argument("--copy", action="store_true", help="Also copy the Markdown to the clipboard (pbcopy)")
    parser.add_argument("--stdout", action="store_true", help="Print Markdown to stdout instead of writing a file")
    args = parser.parse_args()

    if args.last is not None and args.last < 1:
        print("agymd: --last must be 1 or more", file=sys.stderr)
        return 2

    target = None if args.latest else (args.conversation or args.target)
    try:
        conv_id, db_path = resolve_db(target)
        started_at, turns = extract_turns(
            db_path,
            include_thinking=not args.no_thinking,
            final_only=args.final_only,
        )
    except Exception as e:
        print(f"agymd: {e}", file=sys.stderr)
        return 1

    if not turns:
        print(f"agymd: conversation {conv_id} has no user/assistant messages to export", file=sys.stderr)
        return 1

    title, cwd = load_summary(conv_id)
    content, filename = format_markdown(conv_id, db_path, title, cwd, started_at, turns, args.last)

    copied_ok = False
    if args.copy:
        copied_ok = copy_to_clipboard(content)
        if not copied_ok:
            print("agymd: warning: clipboard copy failed (no pbcopy/wl-copy/xclip)", file=sys.stderr)

    if args.stdout:
        sys.stdout.write(content)
        return 0

    if args.out:
        out_expanded = os.path.expanduser(args.out)
        if os.path.isdir(out_expanded) or args.out.endswith(os.sep):
            os.makedirs(out_expanded, exist_ok=True)
            out_path = os.path.join(out_expanded, filename)
        else:
            parent = os.path.dirname(os.path.abspath(out_expanded))
            os.makedirs(parent, exist_ok=True)
            out_path = out_expanded
    else:
        out_path = os.path.join(os.getcwd(), filename)

    with open(out_path, "w", encoding="utf-8") as f:
        f.write(content)

    shown = turns[-args.last :] if (args.last and args.last > 0) else turns
    n_turns = len(shown)
    n_replies = sum(len(r) for _, r in shown)
    copied = " (also copied to clipboard)" if copied_ok else ""
    print(f"Saved {n_turns} turn(s), {n_replies} assistant block(s) ({len(content.encode()):,} bytes) -> {out_path}{copied}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
