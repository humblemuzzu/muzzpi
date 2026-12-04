#!/usr/bin/env python3
"""Where agy's quota goes: the agent's own model calls, agy's hidden safety-monitor calls, prompt-cache
breaks and, once the status line has recorded some history, how far the quota fell on each day.

Reads only agy's own files under ~/.gemini/antigravity-cli; never starts agy and never calls a model.

    python3 agy/usage-report.py            last 7 days
    python3 agy/usage-report.py --days 30
"""
import argparse
import datetime as dt
import glob
import json
import os
import re
import sqlite3
from collections import defaultdict

AGY = os.path.expanduser("~/.gemini/antigravity-cli")
COMPACTION_STEP = 23
CHARS_PER_TOKEN = 4


def varint(buf, i):
    result = shift = 0
    while True:
        byte = buf[i]
        i += 1
        result |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return result, i


def fields(buf, prefix="", depth=0):
    """Flattens a protobuf message into (path, value) pairs; agy ships no .proto files, so paths are field numbers."""
    out, i = [], 0
    while i < len(buf):
        key, i = varint(buf, i)
        number, wire = key >> 3, key & 7
        if number == 0:
            raise ValueError("not a message")
        path = f"{prefix}.{number}" if prefix else str(number)
        if wire == 0:
            value, i = varint(buf, i)
            out.append((path, value))
        elif wire == 1:
            i += 8
        elif wire == 5:
            i += 4
        elif wire == 2:
            size, i = varint(buf, i)
            chunk = buf[i:i + size]
            if i + size > len(buf):
                raise ValueError("truncated")
            i += size
            try:
                out.extend(fields(chunk, path, depth + 1) if depth < 6 and chunk else [])
            except (ValueError, IndexError):
                try:
                    out.append((path, chunk.decode("utf-8")))
                except UnicodeDecodeError:
                    pass
        else:
            raise ValueError("unknown wire type")
    return out


def parse(buf):
    try:
        return fields(buf)
    except (ValueError, IndexError):
        return []


def calls_from(db_path, since):
    """One record per model call: every step whose metadata carries token usage (field 9), compactions included."""
    conv = os.path.basename(db_path)[:-3]
    db = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        model_names, root = {}, conv
        for (data,) in db.execute("select data from gen_metadata"):
            f = parse(data or b"")
            enum = next((v for p, v in f if p == "1.4.1" and isinstance(v, int)), None)
            name = next((v for p, v in f if p == "1.21" and isinstance(v, str)), None)
            if enum is not None and name:
                model_names[enum] = name
            for (p, v), (_, value) in zip(f, f[1:]):
                if p == "1.20.1" and v == "root_cascade_id" and isinstance(value, str):
                    root = value
        steps = db.execute("select idx, step_type, metadata from steps order by idx").fetchall()
    finally:
        db.close()
    for idx, kind, meta in steps:
        f = parse(meta or b"")
        top = {p: v for p, v in f if isinstance(v, int) and (p == "1.1" or p.startswith("9."))}
        ts = top.get("1.1")
        if ts is None or ts < since or ("9.2" not in top and "9.5" not in top):
            continue
        yield {
            "conv": conv,
            "subagent": root != conv,
            "gen": idx,
            "ts": ts,
            "compaction": kind == COMPACTION_STEP,
            "model": model_names.get(top.get("9.1"), f"model {top.get('9.1')}"),
            "uncached": top.get("9.2", 0),
            "cached": top.get("9.5", 0),
            "output": top.get("9.3", 0),
        }


LOG_LINE = re.compile(r"^I(\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.\d+\s+\d+ llm_monitor\.go:\d+\] LLM Monitor (\S+): (.*)$")


def monitor_events(since):
    """agy's LLM safety monitors, from its logs: they never appear in the conversation files."""
    for path in sorted(glob.glob(f"{AGY}/log/cli-*.log")):
        name = os.path.basename(path)
        try:
            file_day = dt.datetime.strptime(name[4:12], "%Y%m%d")
        except ValueError:
            continue
        if os.path.getmtime(path) < since:
            continue
        with open(path, errors="replace") as fh:
            for line in fh:
                if "llm_monitor.go" not in line:
                    continue
                m = LOG_LINE.match(line)
                if not m:
                    continue
                month, day, hh, mm, ss, monitor, text = m.groups()
                year = file_day.year + (1 if int(month) < file_day.month else 0)
                ts = dt.datetime(year, int(month), int(day), int(hh), int(mm), int(ss)).timestamp()
                if ts < since:
                    continue
                if text.startswith("Trajectory formatted, length: "):
                    yield ts, monitor, "sent", int(text.rsplit(" ", 1)[-1])
                elif text.startswith("Evaluation complete. Triggered: "):
                    yield ts, monitor, "triggered" if "Triggered: true" in text else "clear", 0


def cache_breaks(calls):
    """Calls whose cached input fell below half of what the call before it sent: that prefix was billed again."""
    by_conv = defaultdict(list)
    for c in calls:
        by_conv[c["conv"]].append(c)
    for convs in by_conv.values():
        convs.sort(key=lambda c: c["gen"])
        for prev, cur in zip(convs, convs[1:]):
            prev_in = prev["uncached"] + prev["cached"]
            cur_in = cur["uncached"] + cur["cached"]
            if prev_in < 30_000 or cur["cached"] >= 0.5 * prev_in or cur_in < 0.5 * prev_in:
                continue
            if prev["compaction"] or cur["compaction"]:
                cause = "compaction"
            elif prev["model"] != cur["model"]:
                cause = "model switch"
            elif cur["ts"] - prev["ts"] >= 300:
                cause = f"idle {round((cur['ts'] - prev['ts']) / 60)} min"
            else:
                cause = "dropped mid-turn"
            yield {**cur, "cause": cause, "rebilled": cur["uncached"], "gap": cur["ts"] - prev["ts"]}


def quota_drops(since):
    """Percentage points each bucket lost per day, from the history the status line writes.

    Every open agy session writes what it last heard, so stale sessions interleave old, higher values;
    within one reset window quota only falls, so only a new low for that window counts.
    """
    drops = defaultdict(lambda: defaultdict(float))
    lowest = {}
    try:
        lines = open(f"{AGY}/quota-history.jsonl").read().splitlines()
    except OSError:
        return drops, False
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        ts = row.get("t", 0) / 1000
        for bucket, (left, reset) in row.get("quota", {}).items():
            if left is None:
                continue
            key = (bucket, reset)
            low = lowest.get(key)
            if low is not None and left >= low:
                continue
            lowest[key] = left
            if low is not None and ts >= since:
                drops[day_of(ts)][bucket] += (low - left) * 100
    return drops, True


def day_of(ts):
    return dt.datetime.fromtimestamp(ts).strftime("%m-%d %a")


def m(n):
    return f"{n / 1e6:.1f}M"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--days", type=int, default=7)
    days = ap.parse_args().days
    since = (dt.datetime.now() - dt.timedelta(days=days)).timestamp()

    calls = []
    for path in sorted(glob.glob(f"{AGY}/conversations/*.db")):
        if os.path.getmtime(path) < since:
            continue
        try:
            calls.extend(calls_from(path, since))
        except sqlite3.Error as e:
            print(f"skipped {os.path.basename(path)}: {e}")

    per_day = defaultdict(lambda: defaultdict(int))
    for c in calls:
        d = per_day[day_of(c["ts"])]
        d["calls"] += 1
        d["sub_calls"] += c["subagent"]
        d["uncached"] += c["uncached"]
        d["cached"] += c["cached"]
        d["output"] += c["output"]
        d["compactions"] += c["compaction"]

    verdicts = defaultdict(lambda: defaultdict(int))
    for ts, monitor, kind, chars in monitor_events(since):
        d = per_day[day_of(ts)]
        if kind == "sent":
            d[f"{monitor}:calls"] += 1
            d["monitor_tokens"] += chars // CHARS_PER_TOKEN
        else:
            verdicts[monitor][kind] += 1

    breaks = list(cache_breaks(calls))
    for b in breaks:
        per_day[day_of(b["ts"])]["rebilled"] += b["rebilled"]
        per_day[day_of(b["ts"])]["breaks"] += 1

    drops, have_history = quota_drops(since)

    print(f"agy usage, last {days} days (from {AGY})\n")
    print(f"{'day':10} {'calls':>6} {'sub':>5} {'uncached':>9} {'cached':>9} {'avg in':>7} {'output':>7} {'compact':>7}"
          f" | {'monitor calls':>13} {'~monitor tok':>12} | {'breaks':>6} {'rebilled':>9} | {'5h -pp':>7} {'week -pp':>8}")
    for day in sorted(per_day):
        d = per_day[day]
        total_in = d["uncached"] + d["cached"]
        mon_calls = sum(v for k, v in d.items() if k.endswith(":calls"))
        q = drops.get(day, {})
        print(f"{day:10} {d['calls']:6} {d['sub_calls']:5} {m(d['uncached']):>9} {m(d['cached']):>9} {total_in // max(d['calls'], 1) // 1000:6}k"
              f" {m(d['output']):>7} {d['compactions']:7} | {mon_calls:13} {m(d['monitor_tokens']):>12} | {d['breaks']:6} {m(d['rebilled']):>9}"
              f" | {q.get('gemini-5h', 0):7.1f} {q.get('gemini-weekly', 0):8.1f}")

    total_mon = sum(d["monitor_tokens"] for d in per_day.values())
    total_unc = sum(d["uncached"] for d in per_day.values())
    mon_calls = sum(v for d in per_day.values() for k, v in d.items() if k.endswith(":calls"))
    print(f"\nagent: {len(calls)} calls, {m(total_unc)} uncached input; safety monitors: {mon_calls} calls,"
          f" ~{m(total_mon)} input (chars/{CHARS_PER_TOKEN}, never cached)")
    for monitor, v in sorted(verdicts.items()):
        print(f"  {monitor}: {v['triggered']} flagged, {v['clear']} clear")

    by_cause = defaultdict(lambda: [0, 0])
    for b in breaks:
        key = "idle" if b["cause"].startswith("idle") else b["cause"]
        by_cause[key][0] += 1
        by_cause[key][1] += b["rebilled"]
    if breaks:
        print("\ncache breaks: " + "; ".join(f"{k} {n} ({m(t)} rebilled)" for k, (n, t) in sorted(by_cause.items(), key=lambda x: -x[1][1])))
        for b in sorted(breaks, key=lambda b: -b["rebilled"])[:5]:
            when = dt.datetime.fromtimestamp(b["ts"]).strftime("%m-%d %H:%M:%S")
            print(f"  {when}  {b['conv'][:8]}  {b['cause']:16} {b['rebilled']:9,} tokens rebilled  ({b['model']})")
    if not have_history:
        print("\nno quota history yet: the status line starts writing quota-history.jsonl the next time agy draws it")


if __name__ == "__main__":
    main()
