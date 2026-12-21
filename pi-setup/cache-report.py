#!/usr/bin/env python3
"""How pi's sessions used the prompt cache across providers (antigravity, deepseek,
fireworks, anthropic): hit rates, TTL drops, unexpected prefix breaks, keep-alive
reads and compactions.

    python3 pi-setup/cache-report.py                 # last 7 days, all providers
    python3 pi-setup/cache-report.py --provider antigravity --since 2026-12-17
"""
import argparse
import collections
import datetime
import glob
import json
import os

FIVE_MINUTES = 300
ONE_HOUR = 3600


def parse_time(value):
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def read_session(path, since, provider_filter):
    turns, warms, compactions = [], [], []
    previous = None
    woken_by = None
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if '"usage"' not in line and '"compaction"' not in line and '"agent-result"' not in line and '"bash-job"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            at = parse_time(entry.get("timestamp"))
            if at is None or at < since:
                continue
            if entry.get("type") == "compaction":
                compactions.append({"tokens": entry.get("tokensBefore") or 0, "capture": (entry.get("details") or {}).get("fromCapture")})
                previous = None
                continue
            if entry.get("type") == "custom_message" and entry.get("customType") in ("agent-result", "bash-job"):
                woken_by = "a background agent" if entry.get("customType") == "agent-result" else "a background bash job"
                continue
            if entry.get("type") == "usage" and entry.get("kind") == "cache_warm":
                warms.append(entry.get("usage") or {})
                continue
            if entry.get("type") == "custom" and entry.get("customType") == "cache-ping":
                data = entry.get("data") or {}
                if provider_filter == "all" or data.get("provider") in (None, provider_filter):
                    warms.append(data.get("usage") or {})
                continue
            message = entry.get("message") or {}
            usage = message.get("usage") or {}
            provider = message.get("provider") or "unknown"
            model = message.get("model") or "unknown"
            if message.get("role") != "assistant" or not usage:
                continue
            if provider_filter != "all" and provider != provider_filter:
                continue
            tools = [block.get("name") for block in message.get("content") or [] if isinstance(block, dict) and block.get("type") == "toolCall"]
            inp = usage.get("input", 0) or 0
            cr = usage.get("cacheRead", 0) or 0
            cw = usage.get("cacheWrite", 0) or 0
            same_model = previous is not None and previous["key"] == f"{provider}/{model}"
            turn = {
                "at": at,
                "provider": provider,
                "model": model,
                "key": f"{provider}/{model}",
                "prompt": inp + cr + cw,
                "input": inp,
                "read": cr,
                "write": cw,
                "write1h": usage.get("cacheWrite1h", 0) or 0,
                "gap": None if not same_model else at - previous["at"],
                "prev_read": 0 if not same_model else previous["read"],
                "waited_on": None if not same_model else ("+".join(sorted(set(previous["tools"]))) if previous["stop"] == "toolUse" else woken_by or "you"),
                "stop": message.get("stopReason"),
                "tools": tools,
            }
            turns.append(turn)
            previous = turn
            woken_by = None
    return turns, warms, compactions


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", help="ISO date, default 7 days ago")
    parser.add_argument("--provider", default="all", help="Filter provider (all, antigravity, deepseek, anthropic, fireworks)")
    parser.add_argument("--sessions", nargs="+", default=[os.path.expanduser("~/.pi/agent/sessions"), os.path.expanduser("~/.pi/agent/sessions-sub")])
    parser.add_argument("--prefix-log", default=os.path.expanduser("~/.pi/agent/cache/prefix-breaks.jsonl"))
    args = parser.parse_args()
    if args.since:
        since = datetime.datetime.fromisoformat(args.since).replace(tzinfo=datetime.timezone.utc).timestamp()
    else:
        since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=7)).timestamp()

    turns, warms, compactions, sessions = [], [], [], 0
    for path in (p for root in args.sessions for p in glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True)):
        if os.path.getmtime(path) < since:
            continue
        t, w, c = read_session(path, since, args.provider)
        sessions += bool(t)
        turns += t
        warms += w
        compactions += c

    if not turns:
        print(f"no {args.provider} turns in that window")
        return

    print(f"{sessions} sessions, {len(turns)} turns ({args.provider}) since {datetime.datetime.fromtimestamp(since):%Y-%m-%d %H:%M}")
    by_model = collections.defaultdict(list)
    for t in turns:
        by_model[t["key"]].append(t)

    print(f"\n{'model':<44} {'turns':>6} {'hit%':>6} {'cacheRead':>12} {'uncachedIn':>12} {'idleDrop':>9} {'fastDrop':>9}")
    for key, mturns in sorted(by_model.items(), key=lambda kv: -len(kv[1])):
        read = sum(t["read"] for t in mturns)
        uncached = sum(t["input"] + t["write"] for t in mturns)
        total = read + uncached
        hit = f"{(read * 100 / total):.1f}%" if total else "n/a"
        idle_drops = sum(1 for t in mturns if t["prev_read"] > 30000 and t["read"] < 0.5 * t["prev_read"] and (t["input"] + t["write"]) > 10000 and (t["gap"] or 0) > 60)
        fast_drops = sum(1 for t in mturns if t["prev_read"] > 30000 and t["read"] < 0.5 * t["prev_read"] and (t["input"] + t["write"]) > 10000 and (t["gap"] or 0) <= 60)
        print(f"{key[:44]:<44} {len(mturns):>6} {hit:>6} {read:>12,} {uncached:>12,} {idle_drops:>9} {fast_drops:>9}")

    changed = collections.Counter()
    try:
        with open(args.prefix_log, encoding="utf-8") as fh:
            for line in fh:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                at = parse_time(record.get("at"))
                if at is None or at < since:
                    continue
                if args.provider != "all" and record.get("provider") not in (None, args.provider):
                    continue
                prov = record.get("provider") or "anthropic"
                part = record.get("part") if record.get("part") != "message" else f"a {record.get('role') or 'message'} message"
                changed[f"{prov}:{part}"] += 1
    except OSError:
        pass
    if changed:
        print("\nprefix-breaks.jsonl: " + ", ".join(f"{name} {n}" for name, n in changed.most_common()))

    if warms:
        print(f"\nkeep-alive reads: {len(warms)}, {sum(u.get('cacheRead', 0) for u in warms):,} tokens read, {sum(u.get('cacheWrite', 0) for u in warms):,} written")
    print(f"compactions: {len(compactions)}" + (f", tokens before: {', '.join(f'{c:,}' for c in sorted(c['tokens'] for c in compactions))}" if compactions else ""))


if __name__ == "__main__":
    main()
