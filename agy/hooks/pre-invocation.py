#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
import sys

REMINDER = (
    "Before you reply to the user, follow the rule 'How your replies look'. Pick the shape "
    "from the content: plain sentences for a simple answer; headings, short lists and tables "
    "only where the content needs them. Short sentences, blank lines between blocks, no nested "
    "lists, long list items as separate paragraphs that start with bold words, numbers and names in plain text, backticks only for what they would type, no file links. "
    "Put reports, plans and research in the chat, never in an artifact. A file only when they ask, "
    "inside their project (rule 'Where your answers go')."
)
EVERY = 20
EVENTS_DIR = os.path.expanduser(
    os.environ.get("AGY_GUARD_EVENTS_DIR") or "~/.gemini/antigravity-cli/cache/guard-events"
)
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def format_duration(sec: int) -> str:
    m, s = divmod(max(0, int(sec)), 60)
    h, m = divmod(m, 60)
    if h:
        return f"{h}h {m}m"
    if m:
        return f"{m}m {s}s"
    return f"{s}s"


def consume_guard_events(conv_id: str, events_dir: str = EVENTS_DIR) -> list[dict]:
    if not conv_id or not SAFE_ID_RE.match(conv_id):
        return []
    path = os.path.join(events_dir, f"{conv_id}.json")
    if not os.path.exists(path):
        return []
    claimed = f"{path}.{os.getpid()}.claim"
    try:
        os.replace(path, claimed)
    except OSError:
        return []
    try:
        with open(claimed, encoding="utf-8") as fh:
            data = json.loads(fh.read())
        return data if isinstance(data, list) else []
    except Exception:
        return []
    finally:
        try:
            os.unlink(claimed)
        except OSError:
            pass


def format_event(ev: dict) -> str:
    kind = ev.get("kind")
    task = ev.get("task") or "command"
    cmd = ev.get("command") or ""
    took = format_duration(ev.get("elapsedSec") or 0)
    if kind == "subagent_slow":
        sid = (ev.get("subagentId") or "")[:8]
        return (
            f"Watchdog heads-up: subagent {sid} has been waiting on {task} (`{cmd}`) "
            f"for {took}. Inspect it with manage_subagents or /agents if it looks stuck."
        )
    reason = ev.get("reason") or ev.get("reasonCode") or "limit reached"
    if ev.get("scope") == "subagent":
        sid = (ev.get("subagentId") or "")[:8]
        return (
            f"Watchdog stopped {task} (`{cmd}`) inside subagent {sid} after {took}: {reason}."
        )
    hint = (
        "If this command is legitimately quiet on a remote host, re-run with `AGY_ALLOW_SILENT=1` "
        "or `# allow-silent`."
        if ev.get("reasonCode") == "idle_kill"
        else "Do not blindly re-run the same unbounded command; inspect output, use a one-shot flag, "
        "or pass IsDaemon: true with `> /tmp/cmd.log 2>&1`."
    )
    return f"Watchdog stopped {task} (`{cmd}`) after {took}: {reason}. {hint}"


def evaluate(payload: dict, events_dir: str = EVENTS_DIR) -> dict:
    steps: list[dict] = []
    conv_id = payload.get("conversationId") or ""
    root_id = payload.get("rootConversationId") or ""
    is_subagent = bool(conv_id and root_id and conv_id != root_id)

    try:
        n = int(payload.get("invocationNum", 0))
    except Exception:
        n = 0
    if not is_subagent and n % EVERY == 0:
        steps.append({"systemMessage": {"systemMessage": REMINDER}})

    events = consume_guard_events(conv_id, events_dir)
    if events:
        text = "\n".join(format_event(ev) for ev in events)
        steps.append({"systemMessage": {"systemMessage": text}})

    return {"injectSteps": steps} if steps else {}


def main() -> None:
    try:
        payload = json.load(sys.stdin)
        print(json.dumps(evaluate(payload)))
    except Exception:
        print("{}")


if __name__ == "__main__":
    main()
