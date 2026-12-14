#!/usr/bin/env bash
# Antigravity CLI (agy): no permission prompts, a status line, telemetry off, compaction at 786k, fast TUI, `agyo` for Orchestrator, web pages through the crawl CLI, readable replies.
#   bash agy/install.sh                the settings, the status line, telemetry off, compaction at 786k, fast TUI, `agyo`, the web rule, the reply format
#   bash agy/install.sh --with-rules   also the working rules and the /handoff skill
#   bash agy/install.sh --with-workers also pi-worker and the /workers, /ship, /squad, /recon, /design skills (needs pi)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
D="$HOME/.gemini/antigravity-cli"
STAMP="$(date +%Y%m%d-%H%M%S)"

with_rules=0
with_workers=0
for arg in "$@"; do
    case "$arg" in
        --with-rules) with_rules=1 ;;
        --with-workers) with_workers=1 ;;
        -h|--help) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown option: $arg" >&2; exit 1 ;;
    esac
done

command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 1; }
command -v agy >/dev/null || echo "note: agy is not on PATH yet; install it from https://antigravity.google/cli"

mkdir -p "$D"
[ -f "$D/settings.json" ] && cp "$D/settings.json" "$D/settings.json.bak-$STAMP"

python3 - <<'PY'
import json, os, pathlib
home = os.path.expanduser("~")
p = pathlib.Path(home, ".gemini/antigravity-cli/settings.json")
text = p.read_text() if p.exists() else ""
s = json.loads(text) if text.strip() else {}
s.update({
    "$schema": "https://antigravity.google/schemas/v1/settings.json",
    "agentMode": "accept-edits",
    "toolPermission": "always-proceed",
    "artifactReviewPolicy": "always-proceed",
    "allowNonWorkspaceAccess": True,
    "notifications": True,
    "altScreenMode": "always",
    "queuedMessages": "send-immediately",
    "verbosity": "low",
    "runningLightSpeed": "off",
    "hideActiveItems": True,
    "orchestrator": {
        "planner": "Gemini 4 Neon (High)",
        "executor": "Gemini 4 Hydrogen (High)",
    },
    "showTips": False,
    "showFeedbackSurvey": False,
    "statusLine": {"type": "command", "command": "python3 ~/.gemini/antigravity-cli/statusline.py"},
    "colorScheme": "terminal",
})
s.pop("seasonalThemesOptIn", None)
perm = s.setdefault("permissions", {})
allow = perm.setdefault("allow", [])
deny = perm.setdefault("deny", [])
for rule in ["command(*)", "read_file(*)", f"write_file({home})", "mcp(*)"]:
    if rule not in allow:
        allow.append(rule)
for rule in ["read_url(*)", "execute_url(*)"]:
    if rule in allow:
        allow.remove(rule)
for rule in ["command(rm -rf /)", "command(rm -rf ~)", "command(git push --force)", "command(git push -f)", f"write_file({home}/.ssh)", "read_url(*)", "execute_url(*)"]:
    if rule not in deny:
        deny.append(rule)
p.write_text(json.dumps(s, indent=2) + "\n")
os.chmod(p, 0o600)
if perm.get("ask"):
    print("NOTE: these ask rules will still prompt; remove them in /permissions:", perm["ask"])
PY
echo "settings     $D/settings.json"

cp "$HERE/statusline.py" "$D/statusline.py"
echo "status line  $D/statusline.py"

if [ -f "$HERE/agymd.py" ]; then
    mkdir -p "$HOME/.local/bin"
    cp "$HERE/agymd.py" "$HOME/.local/bin/agymd"
    chmod +x "$HOME/.local/bin/agymd"
    echo "md export    ~/.local/bin/agymd"
fi

MCP="$HOME/.gemini/config/mcp_config.json"
mkdir -p "$HOME/.gemini/config/rules"
if [ -s "$MCP" ] && grep -q '"crawlapi"' "$MCP"; then
    cp "$MCP" "$MCP.bak-$STAMP"
    python3 - "$MCP" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
cfg = json.loads(p.read_text())
cfg.get("mcpServers", {}).pop("crawlapi", None)
p.write_text(json.dumps(cfg, indent=2) + "\n")
PY
    echo "crawlapi MCP removed from $MCP (pages are read with the crawl CLI)"
fi
cp "$HERE/rules/web-reading.md" "$HOME/.gemini/config/rules/web-reading.md"
echo "web rule     ~/.gemini/config/rules/web-reading.md"
command -v crawl >/dev/null || echo "note: the crawl CLI is not on PATH; install it from https://docs.crawlapi.dev/cli, then run: crawl login"

if [ -d "$HERE/skills/paper-chrome" ]; then
    mkdir -p "$HOME/.gemini/config/skills/paper-chrome/scripts"
    cp "$HERE/skills/paper-chrome/SKILL.md" "$HOME/.gemini/config/skills/paper-chrome/SKILL.md"
    cp "$HERE/skills/paper-chrome/scripts/render_font.py" "$HOME/.gemini/config/skills/paper-chrome/scripts/render_font.py"
    echo "skill        ~/.gemini/config/skills/paper-chrome"
fi
PAPER_BIN="$HOME/.paper/bin/paper"
python3 - "$MCP" "$PAPER_BIN" <<'PY'
import json, os, pathlib, sys
p, paper_bin = pathlib.Path(sys.argv[1]), sys.argv[2]
text = p.read_text() if p.exists() else ""
cfg = json.loads(text) if text.strip() else {}
servers = cfg.setdefault("mcpServers", {})
changed = []
if os.access(paper_bin, os.X_OK) and "paper" not in servers:
    servers["paper"] = {"command": paper_bin, "args": ["mcp"], "disabled": False}
    changed.append("paper")
if "chrome-devtools" not in servers:
    servers["chrome-devtools"] = {
        "command": "npx",
        "cwd": "/tmp",
        "args": [
            "-y",
            "chrome-devtools-mcp@1.14.0",
            "--isolated",
            "--no-usage-statistics",
            "--no-performance-crux",
        ],
        "env": {
            "CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS": "1",
            "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS": "1",
            "CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY": "1",
        },
        "disabled": False,
    }
    changed.append("chrome-devtools")
if changed:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(cfg, indent=2) + "\n")
    print(f"mcp servers  {p} (+{', '.join(changed)})")
PY

cp "$HERE/rules/response-format.md" "$HOME/.gemini/config/rules/response-format.md"
cp "$HERE/rules/where-answers-go.md" "$HOME/.gemini/config/rules/where-answers-go.md"
mkdir -p "$HOME/.gemini/config/hooks"
cp "$HERE/hooks/pre-invocation.py" "$HOME/.gemini/config/hooks/pre-invocation.py"
cp "$HERE/hooks/cmd-guard.py" "$HOME/.gemini/config/hooks/cmd-guard.py"
chmod +x "$HOME/.gemini/config/hooks/pre-invocation.py" "$HOME/.gemini/config/hooks/cmd-guard.py"
rm -f "$HOME/.gemini/config/hooks/response-format.py" "$HOME/.gemini/config/hooks/ssd-guard.py"
HOOKS="$HOME/.gemini/config/hooks.json"
[ -s "$HOOKS" ] && cp "$HOOKS" "$HOOKS.bak-$STAMP"
python3 - "$HOOKS" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text() if p.exists() else ""
cfg = json.loads(text) if text.strip() else {}
cfg.pop("response-format", None)
cfg.pop("ssd-guard", None)
cfg["pre-invocation"] = {
    "PreInvocation": [
        {"type": "command", "command": "python3 -S ~/.gemini/config/hooks/pre-invocation.py", "timeout": 5}
    ]
}
cfg["cmd-guard"] = {
    "PreToolUse": [
        {
            "matcher": "run_command",
            "hooks": [
                {"type": "command", "command": "python3 -S ~/.gemini/config/hooks/cmd-guard.py", "timeout": 5}
            ],
        }
    ],
    "PostToolUse": [
        {
            "matcher": "run_command",
            "hooks": [
                {"type": "command", "command": "python3 -S ~/.gemini/config/hooks/cmd-guard.py", "timeout": 5}
            ],
        }
    ],
}
p.write_text(json.dumps(cfg, indent=2) + "\n")
PY
echo "replies      ~/.gemini/config/rules/response-format.md, where-answers-go.md + PreInvocation hook in $HOOKS"
echo "cmd guard    ~/.gemini/config/hooks/cmd-guard.py + PreToolUse/PostToolUse hooks in $HOOKS"

if [ "$(uname)" = "Darwin" ] && [ -f "$HERE/agy-watchdog.py" ]; then
    mkdir -p "$HOME/.local/bin" "$HOME/Library/LaunchAgents"
    UID_NUM="$(id -u)"
    launchctl bootout "gui/$UID_NUM/local.ssd-watchdog" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/local.ssd-watchdog.plist" "$HOME/.local/bin/ssd-watchdog"
    cp "$HERE/agy-watchdog.py" "$HOME/.local/bin/agy-watchdog"
    chmod +x "$HOME/.local/bin/agy-watchdog"
    PLIST="$HOME/Library/LaunchAgents/local.agy-watchdog.plist"
    python3 - "$PLIST" "$HOME/.local/bin/agy-watchdog" <<'PY'
import pathlib, plistlib, sys
plist_path, script_path = pathlib.Path(sys.argv[1]), sys.argv[2]
data = {
    "Label": "local.agy-watchdog",
    "ProgramArguments": ["/usr/bin/python3", "-S", script_path],
    "RunAtLoad": True,
    "KeepAlive": True,
    "Nice": 10,
    "ProcessType": "Background",
}
plist_path.write_bytes(plistlib.dumps(data))
PY
    launchctl bootout "gui/$UID_NUM/local.agy-watchdog" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        launchctl print "gui/$UID_NUM/local.agy-watchdog" >/dev/null 2>&1 || break
        sleep 0.1
    done
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    echo "watchdog     ~/.local/bin/agy-watchdog + $PLIST (loaded)"
fi

case "${SHELL:-}" in
    */bash) RC="$HOME/.bashrc" ;;
    *) RC="$HOME/.zshrc" ;;
esac
touch "$RC"
if ! grep -q ANTIGRAVITY_SENTRY_SAMPLE_RATE "$RC"; then
    printf '\n# Antigravity: no crash reports, no Chrome DevTools usage stats\nexport ANTIGRAVITY_SENTRY_SAMPLE_RATE=0\nexport CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1\n' >> "$RC"
fi
echo "telemetry    $RC"
COMPACT_NOTE="# Antigravity: compact at agy's ceiling, 75% of the window (786k on Gemini), instead of the server default (~500k)"
if grep -q 'AGY_CLI_AUTO_COMPACT_OVERRIDE=970000' "$RC"; then
    python3 - "$RC" "$COMPACT_NOTE" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text()
text = text.replace("# Antigravity: compact at 970k tokens instead of the server default (~500k)", sys.argv[2])
p.write_text(text.replace("AGY_CLI_AUTO_COMPACT_OVERRIDE=970000", "AGY_CLI_AUTO_COMPACT_OVERRIDE=75%"))
PY
elif ! grep -q AGY_CLI_AUTO_COMPACT_OVERRIDE "$RC"; then
    printf '\n%s\nexport AGY_CLI_AUTO_COMPACT_OVERRIDE=75%%\n' "$COMPACT_NOTE" >> "$RC"
fi
echo "compaction   $RC"
python3 - "$RC" <<'PY'
import pathlib, sys
rc = pathlib.Path(sys.argv[1])
text = rc.read_text()
vars_ = [
    ("AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
    ("AGY_CLI_DISABLE_LATEX", "1"),
    ("AGY_CLI_GRAPHICS", "off"),
    ("AGY_CLI_OSC94", "off"),
]
missing = [f"export {k}={v}" for k, v in vars_ if k not in text]
if missing:
    block = "\n# Antigravity: faster startup and less terminal rendering work\n" + "\n".join(missing) + "\n"
    anchor = "export AGY_CLI_AUTO_COMPACT_OVERRIDE=75%\n"
    if anchor in text:
        text = text.replace(anchor, anchor + block, 1)
    else:
        text = text.rstrip("\n") + "\n" + block
    rc.write_text(text)
PY
echo "fast startup $RC"
python3 - "$RC" <<'PY'
import pathlib, re, sys
rc = pathlib.Path(sys.argv[1])
text = rc.read_text()
subcommands = "acp|agent|agents|changelog|conversations|help|install|login|logout|mcp|mic-serve|models|plugin|plugins|remote-control|update|usage"
old = ("# Antigravity: never ask for permission (subcommands such as `agy usage` take no flags)\n"
       "agy() {\n"
       '  case "${1:-}" in\n'
       f'    {subcommands}) command agy "$@" ;;\n'
       '    *) command agy --dangerously-skip-permissions "$@" ;;\n'
       "  esac\n"
       "}\n")
gruvbox = ["#282828", "#fb4934", "#b8bb26", "#fe8019", "#fe8019", "#d3869b", "#8ec07c", "#a89984",
           "#7c6f64", "#fb4934", "#b8bb26", "#fe8019", "#8ec07c", "#d3869b", "#8ec07c", "#ebdbb2"]
palette = "".join(f"\\033]4;{i};{c}\\033\\\\" for i, c in enumerate(gruvbox))
block = ("# >>> muzzpi agy >>>\n"
         "# Antigravity: never ask for permission (subcommands such as `agy usage` take no flags). While it runs,\n"
         "# its pane gets the gruvbox palette its \"terminal\" colour scheme draws with; the pane's own comes back after.\n"
         "agy() {\n"
         '  case "${1:-}" in\n'
         f'    {subcommands}) command agy "$@" ;;\n'
         "    *)\n"
         f"      [ -t 1 ] && printf '{palette}'\n"
         '      command agy --dangerously-skip-permissions "$@"\n'
         "      local agy_status=$?\n"
         "      [ -t 1 ] && printf '\\033]104\\033\\\\'\n"
         "      return $agy_status ;;\n"
         "  esac\n"
         "}\n"
         "# Launch one session in Orchestrator (Neon High + Hydrogen High) without changing the default model.\n"
         "agyo() {\n"
         '  agy --model gemini-pro-orchestrator-neon "$@"\n'
         "}\n"
         "# <<< muzzpi agy <<<\n")
standalone_agyo = re.compile(
    r"\n# Antigravity: launch one session in Orchestrator[^\n]*\nagyo\(\) \{\n  agy --model gemini-pro-orchestrator-neon \"\$@\"\n\}\n"
)
text = standalone_agyo.sub("\n", text)
marked = re.compile(r"# >>> muzzpi agy >>>\n.*?# <<< muzzpi agy <<<\n", re.S)
if marked.search(text):
    text = marked.sub(lambda _: block, text)
elif old in text:
    text = text.replace(old, block)
elif "dangerously-skip-permissions" in text:
    print(f"NOTE: {rc} has its own agy() function; left as it is, so agy keeps its own colours")
    sys.exit(0)
else:
    text = text.rstrip("\n") + "\n\n" + block
rc.write_text(text)
PY
echo "no prompts   $RC (agy() gives its pane the gruvbox palette; agyo() launches Orchestrator)"

ARGV="$HOME/.antigravity/argv.json"
if [ -f "$ARGV" ]; then
    python3 - "$ARGV" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
p.write_text(p.read_text().replace('"enable-crash-reporter": true', '"enable-crash-reporter": false'))
PY
    echo "crash report $ARGV"
fi

if [ "$with_rules" = 1 ]; then
    RULES="$HOME/.gemini/GEMINI.md"
    if [ -s "$RULES" ] && ! cmp -s "$HERE/rules/GEMINI.md" "$RULES"; then
        cp "$RULES" "$RULES.bak-$STAMP"
    fi
    cp "$HERE/rules/GEMINI.md" "$RULES"
    mkdir -p "$HOME/.gemini/config/skills/handoff"
    cp "$HERE/skills/handoff/SKILL.md" "$HOME/.gemini/config/skills/handoff/SKILL.md"
    echo "rules        $RULES"
    echo "skill        ~/.gemini/config/skills/handoff"
fi

if [ "$with_workers" = 1 ]; then
    W="$HOME/.gemini/config/workers"
    mkdir -p "$W/roles" "$HOME/.local/bin"
    cp "$HERE/workers/pi-worker" "$W/pi-worker"
    chmod +x "$W/pi-worker"
    cp "$HERE"/workers/roles/*.md "$W/roles/"
    ln -sfn "$W/pi-worker" "$HOME/.local/bin/pi-worker"
    for skill in "$HERE"/workers/skills/*/; do
        name="$(basename "$skill")"
        mkdir -p "$HOME/.gemini/config/skills/$name"
        cp "$skill/SKILL.md" "$HOME/.gemini/config/skills/$name/SKILL.md"
    done
    echo "workers      ~/.local/bin/pi-worker -> $W/pi-worker"
    echo "skills       /workers /ship /squad /recon /design in ~/.gemini/config/skills"
    command -v pi >/dev/null || echo "note: pi is not on PATH; pi-worker needs it"
    [ -f "$HOME/.pi/agent/prompts/house.md" ] || echo "note: ~/.pi/agent/prompts/house.md is missing; workers run without the house rules"
    case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "note: add ~/.local/bin to PATH so agy finds pi-worker" ;; esac
fi

echo
echo "Done. Open a new terminal, then:"
echo "  agy -p \"/config\"            check the settings"
echo "  agy → /config → telemetry   turn Enable Telemetry off if it says on"
echo "  crawl doctor                checks the crawl CLI agy reads web pages with (crawl login if it is not signed in)"
echo "  agy → /context             should say Auto-compact at 786.4k tokens on Gemini"
echo "  python3 $HERE/usage-report.py   where your quota went, per day"
