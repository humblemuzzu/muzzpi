#!/usr/bin/env python3
import json
import os
import re
import subprocess
import sys
import time
import unicodedata

RESET = "\033[0m"
DIM = "\033[2m"
YELLOW = "\033[33m"
RED = "\033[31m"
SEP = f"{DIM} · {RESET}"
SEP_WIDTH = 3


def width_of(text):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def paint(text, colour):
    return f"{colour}{text}{RESET}" if colour else text


def short_model(model):
    name = (model or {}).get("display_name") or ""
    for prefix in ("Gemini 4 ", "Gemini ", "Claude "):
        if name.startswith(prefix):
            name = name[len(prefix):]
            break
    return name.replace("(", "").replace(")", "").replace("  ", " ").strip()


def short_tokens(n):
    if not n:
        return ""
    if n >= 1_000_000:
        return f"{n / 1_048_576:.0f}M" if n % 1_048_576 == 0 else f"{n / 1_000_000:.1f}M"
    return f"{round(n / 1000)}k"


def short_duration(seconds):
    seconds = int(seconds or 0)
    days, rest = divmod(seconds, 86_400)
    hours, rest = divmod(rest, 3_600)
    minutes = rest // 60
    if days:
        return f"{days}d {hours}h"
    if hours:
        return f"{hours}h {minutes}m"
    return f"{minutes}m"


def level(fraction_left):
    if fraction_left <= 0.05:
        return RED
    if fraction_left <= 0.20:
        return YELLOW
    return ""


def quota_segment(label, bucket, always):
    if not bucket or bucket.get("disabled"):
        return None
    left = bucket.get("remaining_fraction")
    if left is None:
        return None
    if not always and left >= 1:
        return None
    text = f"{label} {round(left * 100)}%"
    colour = level(left)
    if colour and bucket.get("reset_in_seconds"):
        text += f" for {short_duration(bucket['reset_in_seconds'])}"
    return paint(text, colour)


def branch(cwd, vcs):
    if (vcs or {}).get("type") != "git" or not cwd:
        return ""
    try:
        out = subprocess.run(
            ["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True, text=True, timeout=0.5,
        )
        return out.stdout.strip() if out.returncode == 0 else ""
    except Exception:
        return ""


def build(data):
    left, right = [], []
    if data.get("tool_confirmation_pending"):
        left.append((100, paint("waiting for you", YELLOW)))
    if data.get("agent_state") == "error":
        left.append((99, paint("error", RED)))
    model = short_model(data.get("model"))
    if model:
        left.append((90, model))
    left.append((60, data.get("cycle_mode") or "default"))
    conv_id = data.get("conversation_id") or data.get("session_id")
    guard = guard_status(conv_id)
    if guard and guard.get("killCount"):
        k = guard["killCount"]
        left.append((95, paint(f"{k} guard kill{'s' if k > 1 else ''}", RED)))
    running = [s for s in (data.get("subagents") or []) if s.get("status") == "running"]
    if running:
        left.append((50, f"{len(running)} agent{'s' if len(running) > 1 else ''}"))
    if data.get("task_count"):
        n = data["task_count"]
        label = f"{n} task{'s' if n > 1 else ''}"
        if guard and guard.get("maxSec", 0) >= 300:
            mins = guard["maxSec"] // 60
            label = f"{label} ({mins}m)"
            if guard["maxSec"] >= 600 or guard.get("warnCount"):
                label = paint(label, YELLOW)
        left.append((45, label))
    elif guard and guard.get("subagentWarnCount") and guard.get("subagentMaxSec", 0) >= 600:
        mins = guard["subagentMaxSec"] // 60
        left.append((48, paint(f"subagent task ({mins}m)", YELLOW)))
    if data.get("pending_input_count"):
        left.append((40, f"{data['pending_input_count']} queued"))
    ctx = data.get("context_window") or {}
    used = ctx.get("used_percentage")
    if used is not None:
        colour = RED if used >= 85 else YELLOW if used >= 70 else ""
        cur = ctx.get("current_usage") or {}
        cur_tokens = (cur.get("input_tokens") or 0) + (cur.get("cache_read_input_tokens") or 0)
        tok_text = f" ({short_tokens(cur_tokens)})" if cur_tokens else ""
        right.append((80, paint(f"ctx {round(used)}%{tok_text}", colour)))
    rebill = cache_watch(data.get("conversation_id") or data.get("session_id"), data.get("transcript_path"))
    if rebill:
        breaks, total_rebilled, turn_rebilled = rebill
        colour = RED if turn_rebilled >= 200_000 else YELLOW if turn_rebilled > 0 else ""
        right.append((65, paint(f"rebill {breaks}× {short_tokens(total_rebilled)}", colour)))
    quota = data.get("quota") or {}
    for prio, label, key, always in (
        (75, "5h", "gemini-5h", True),
        (70, "week", "gemini-weekly", True),
        (35, "claude 5h", "3p-5h", False),
        (30, "claude week", "3p-weekly", False),
    ):
        seg = quota_segment(label, quota.get(key), always)
        if seg:
            right.append((prio, seg))
    total = (data.get("cost") or {}).get("total_usd")
    if total:
        right.append((25, f"${total:.2f}"))
    name = branch((data.get("workspace") or {}).get("current_dir") or data.get("cwd"), data.get("vcs"))
    if name:
        right.append((20, name))
    return left, right


def visible(segments):
    plain = [re.sub(r"\033\[[0-9;]*m", "", s) for _, s in segments]
    return sum(width_of(p) for p in plain) + SEP_WIDTH * max(len(plain) - 1, 0)


def layout(left, right, width):
    inset = 2
    room = max(width - inset * 2, 10)
    while left or right:
        need = visible(left) + visible(right) + (2 if left and right else 0)
        if need <= room:
            break
        pool = [(p, "l", i) for i, (p, _) in enumerate(left)] + [(p, "r", i) for i, (p, _) in enumerate(right)]
        _, side, i = min(pool)
        (left if side == "l" else right).pop(i)
    l_text = SEP.join(s for _, s in left)
    r_text = SEP.join(s for _, s in right)
    gap = room - visible(left) - visible(right)
    return " " * inset + l_text + " " * max(gap, 2 if r_text else 0) + r_text


QUOTA_HISTORY = os.path.expanduser("~/.gemini/antigravity-cli/quota-history.jsonl")
CACHE_WATCH = os.path.expanduser("~/.gemini/antigravity-cli/cache-watch.json")
GUARD_LIVE = os.path.expanduser("~/.gemini/antigravity-cli/cache/guard-live.json")
CACHE_WATCH_MAX = 12


def guard_status(conv_id):
    if not conv_id:
        return None
    try:
        with open(GUARD_LIVE) as fh:
            raw = json.loads(fh.read())
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    if time.time() - (raw.get("ts") or 0) > 900:
        return None
    entry = (raw.get("byRoot") or {}).get(conv_id)
    return entry if isinstance(entry, dict) else None


def cache_watch(conv_id, transcript_path):
    """Incrementally counts unexpected cache rebills for this conversation by tailing only new bytes."""
    if not conv_id or not transcript_path:
        return None
    try:
        size = os.stat(transcript_path).st_size
    except OSError:
        return None
    try:
        store = json.loads(open(CACHE_WATCH).read())
        if not isinstance(store, dict):
            store = {}
    except (OSError, ValueError):
        store = {}
    entry = store.get(conv_id)
    if not isinstance(entry, dict) or size < entry.get("offset", 0):
        entry = {
            "offset": 0,
            "prev_in": 0,
            "prev_model": "",
            "saw_compaction": False,
            "breaks": 0,
            "rebilled": 0,
            "turn_rebilled": 0,
            "t": 0,
        }
    if size > entry["offset"]:
        try:
            with open(transcript_path, "rb") as fh:
                fh.seek(entry["offset"])
                chunk = fh.read(size - entry["offset"])
        except OSError:
            return None
        cut = chunk.rfind(b"\n")
        if cut >= 0:
            for line in chunk[:cut].splitlines():
                if (
                    b'"PLANNER_RESPONSE"' not in line
                    and b'"CHECKPOINT"' not in line
                    and b'"USER_INPUT"' not in line
                ):
                    continue
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                kind = ev.get("type")
                if kind == "USER_INPUT":
                    entry["turn_rebilled"] = 0
                elif kind == "CHECKPOINT":
                    entry["saw_compaction"] = True
                elif kind == "PLANNER_RESPONSE":
                    uncached = ev.get("input_tokens") or 0
                    cached = ev.get("cache_read_tokens") or 0
                    cur_in = uncached + cached
                    model = ev.get("model") or ""
                    prev_in = entry["prev_in"]
                    if (
                        prev_in >= 30_000
                        and cached < 0.5 * prev_in
                        and cur_in >= 0.5 * prev_in
                        and not entry["saw_compaction"]
                        and (not entry["prev_model"] or entry["prev_model"] == model)
                    ):
                        entry["breaks"] += 1
                        entry["rebilled"] += uncached
                        entry["turn_rebilled"] += uncached
                    entry["prev_in"] = cur_in
                    entry["prev_model"] = model
                    entry["saw_compaction"] = False
            entry["offset"] += cut + 1
            entry["t"] = int(time.time())
            store[conv_id] = entry
            if len(store) > CACHE_WATCH_MAX:
                for old_id, _ in sorted(store.items(), key=lambda kv: kv[1].get("t", 0))[:-CACHE_WATCH_MAX]:
                    store.pop(old_id, None)
            tmp = f"{CACHE_WATCH}.{os.getpid()}.tmp"
            try:
                with open(tmp, "w") as out:
                    json.dump(store, out)
                os.replace(tmp, CACHE_WATCH)
            except OSError:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
    if entry["breaks"] <= 0:
        return None
    return entry["breaks"], entry["rebilled"], entry["turn_rebilled"]


def last_line(path):
    try:
        with open(path, "rb") as fh:
            fh.seek(max(fh.seek(0, 2) - 4096, 0))
            lines = fh.read().decode("utf-8", "replace").strip().splitlines()
        return lines[-1] if lines else ""
    except OSError:
        return ""


def save_quota_history(data):
    """Appends agy's quota buckets whenever they change, so usage-report.py can line quota drops up with calls."""
    quota = data.get("quota")
    if not quota:
        return
    buckets = {
        name: [b.get("remaining_fraction"), b.get("reset_time")]
        for name, b in sorted(quota.items())
        if isinstance(b, dict)
    }
    try:
        if json.loads(last_line(QUOTA_HISTORY) or "{}").get("quota") == buckets:
            return
    except ValueError:
        pass
    try:
        with open(QUOTA_HISTORY, "a") as out:
            out.write(json.dumps({"t": int(time.time() * 1000), "quota": buckets}) + "\n")
    except OSError:
        pass


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return
    save_quota_history(data)
    left, right = build(data)
    print(layout(left, right, data.get("terminal_width") or 100))


if __name__ == "__main__":
    main()
