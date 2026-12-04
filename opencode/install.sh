#!/usr/bin/env bash
# OpenCode: every public web page is read through crawlapi's hosted MCP server; webfetch is off.
#   bash opencode/install.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
D="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
STAMP="$(date +%Y%m%d-%H%M%S)"

case "${1:-}" in
    "") ;;
    -h|--help) sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
esac

command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
command -v opencode >/dev/null || echo "note: opencode is not on PATH yet; install it from https://opencode.ai"

mkdir -p "$D"
CONFIG="$D/opencode.json"
if [ ! -f "$CONFIG" ] && [ -f "$D/opencode.jsonc" ]; then
    CONFIG="$D/opencode.jsonc"
fi
if [ -s "$CONFIG" ]; then
    cp "$CONFIG" "$CONFIG.bak-$STAMP"
fi

cp "$HERE/web-reading.md" "$D/web-reading.md"

python3 - "$CONFIG" "$D/web-reading.md" <<'PY'
import json, os, pathlib, sys

path, rule = pathlib.Path(sys.argv[1]), sys.argv[2]
home = os.path.expanduser("~")
text = path.read_text() if path.exists() else ""
try:
    cfg = json.loads(text) if text.strip() else {"$schema": "https://opencode.ai/config.json"}
except json.JSONDecodeError:
    sys.exit(f"{path} has comments or trailing commas, which this script cannot rewrite safely.\n"
             "Add the mcp.servers.crawlapi, permissions, policies and instructions entries from opencode/README.md by hand.")

def add(key, entry):
    items = cfg.setdefault(key, [])
    if not isinstance(items, list):
        sys.exit(f"{path}: `{key}` is not a list; fix it by hand (see opencode/README.md)")
    if entry not in items:
        items.append(entry)

cfg.setdefault("mcp", {}).setdefault("servers", {})["crawlapi"] = {
    "type": "remote",
    "url": "https://mcp.crawlapi.dev/mcp",
    "codemode": False,
}
add("permissions", {"action": "webfetch", "resource": "*", "effect": "deny"})
add("policies", {"action": "tool.use", "resource": "webfetch:*", "effect": "deny"})
add("instructions", "~/" + os.path.relpath(rule, home) if rule.startswith(home + "/") else rule)

mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")
os.chmod(path, mode)
PY

echo "config       $CONFIG"
echo "rule         $D/web-reading.md"
echo
echo "Done. Then:"
echo "  opencode mcp auth crawlapi   sign in once, in the browser; web pages are read through it"
echo "  opencode mcp list            crawlapi should say connected"
