# muzzpi · pi-setup

The full inventory of the [muzzpi](../README.md) harness: every extension, tool,
prompt, config file and patch, and where each one is installed.

> **`AGENTS.md` (repo root) is the authoritative, maintained reference.** It documents every
> patch, provider, migration, and gotcha in depth. This README is a concise overview — when in
> doubt, read `AGENTS.md`.

## Install

```bash
./install.sh pi --with-deps   # first run: installs what is missing, then the harness
./install.sh pi --dry-run     # from the repo root: every change, nothing written
./install.sh pi
```

The script finds pi from the `pi` on `PATH` (`pi-location.sh`; Homebrew, nvm or any npm
prefix), refuses before changing anything if that pi changed the files the patches replace
(it prints the command that installs the pi they were made on), backs up everything it
overwrites (pi's own stock files are kept as `*.stock`),
installs npm deps, builds searchd if a Rust toolchain is present, re-applies all patches,
builds pi from the patched files (`pi-bundle/`) and points `pi` at that build, and runs
`verify-patches.sh` at the end.

After **any** pi/package update, re-run the audit first:

```bash
bash pi-setup/verify-patches.sh          # all PASS = good
node pi-setup/pi-core-patches/apply-pi-tui-width-patch.mjs --check   # exit 0 = good
```

## What's Inside

### Extensions

`install.sh` bundles each one into a single `.js` in `~/.pi/agent/extensions/`, where pi loads it;
there is no "present but disabled" state: to disable one, delete it or move it out of `extensions/`. An extension can still ship its own
off switch (`you-should-know/` starts off and waits for `/ysk on`), but nothing at the
loader level turns one off.

| Extension | What it does |
|---|---|
| `editor/` | Custom box-drawing bordered editor with labels (context %, cost, model, git branch), enlarged prompt bar, inline `[image #N]` clipboard-paste, and a cache line below the box (hit %, read/write totals, and a TTL countdown where the provider declares one) |
| `tools/` | Full replacement tool suite. See below. |
| `system-prompt.ts` | Injects the full Amp system prompt with runtime template vars (parent sessions); a sub-agent instead gets a short generated prompt naming exactly its own `--tools` allowlist |
| `anthropic-sub.ts` | Keeps Claude Max requests billed to the plan: scrubs the trigger phrases, sets the 1h/5m prompt-cache TTL, explains a refusal |
| `prompt-cache.ts` | Keeps the Claude prompt cache warm while a turn or a background agent runs, and compacts from the cache |
| `session-name.ts` | Auto-generates session names from the first message (DeepSeek Flash) |
| `stats/` | `/stats` or `Ctrl+Shift+S` — usage analytics over every pi, Claude Code, Codex and OpenCode session on the machine, deduplicated across them: cost, tokens, cache hits and busts, models, tools, sub-agents, projects and commits, work rhythm, and a yearly-review card, with ▲/▼ vs the previous window, `h`/`p`/`o` harness, project and provider filters, a model leaderboard, cache-bust log and context pressure. Costs the harness did not record are priced from pi's own model catalog. `/stats` alone opens a menu; `/stats 7d` opens the view at a range, `/stats export [range]` writes markdown, `/stats budget <usd>` sets a monthly budget with a linear projection, `/stats widget on` shows today's spend under the editor |
| `focus/` | `/focus`, `Ctrl+Shift+H` — the chat area shows only your prompts and the agent's answers, every prompt searchable |
| `goal/` | `/goal` and the goal tools — a long-running goal, audited before it is marked done (vendored pi-codex-goal) |
| `ideas/` | `/idea` — park an idea per project; `/idea` alone lists them |
| `md-export.ts` | `/md` — exports this chat to readable markdown (clipboard or file); its menu picks tool calls, thinking, branch or whole session and how many turns |
| `notify.ts` | Desktop notification when the agent finishes (OSC 777) |
| `command-palette/` | `/help` or `Ctrl+Shift+P` — every command, shortcut and skill in one searchable list; enter runs ours and types pi's own into the prompt |
| `agents-ui/` | The background agents on screen: a dock above the editor while any run (`↓` on an empty editor to manage, `s` steer, `c` continue, `x` stop, `X` twice stops all), a full-screen view of one agent's conversation where typing steers or continues it (`Enter`, or `/agents <id>`), and `/agents` / `Ctrl+Shift+A` for the whole list |
| `local-model.ts` | `/local` — load a local model into Ollama and switch to it; `/local off` frees it and switches back |
| `nexus/` | Fireworks Nexus: `Nexus Auto → <served model> · N t/s` and the Ultra-fast badge under the editor, `/nexus` (sign-in status, `nexus model list`, saving the Nexus key into pi's auth.json) and `/rate good\|bad [reason]`; `models.json` adds the account-only direct rows (`deepseek-v4p1-flash-1214` + its `-ultrafast` tier, `minimax-m4`) |
| `deepseek-peak/` | `/deepseek` — a peak/off-peak pricing clock in the editor border (Chinese public holidays are off-peak); `/deepseek off` is remembered. Its rules also price every DeepSeek reply made in peak hours at 2× |
| `guardrails/` | Comment gate on `edit` / `write` (the behaviour rules themselves ship in the system prompt, not here) |
| `theme-studio/` | `/theme`, `Ctrl+Shift+K` — live-preview a pi theme and the Ghostty theme/font/size; Esc reverts, Enter keeps; `/theme <name>` switches the pi theme directly |
| `you-should-know/` | `/ysk` — a side agent on `deepseek-flash` that flags what you might have missed, and inlines what each sub-agent actually did as evidence. **Off until `/ysk on`**; under a cent per check (0.8¢ averaged over 14), and `/ysk status` shows what it has cost |

### Custom Tools

The `tools/` extension replaces pi's built-ins and adds new tools:

**Replaced built-ins**: `read`, `ls`, `grep`, `find` (registers as `find`), `bash` — all with
mutex locking, secret scrubbing and permission rules; sub-agents get the same read limits.
`edit` / `write` are pi's own tools wrapped with undo tracking, permission rules, the shared
file lock, Claude's field names and clearer errors (`edit-write.ts`).
`skill` and `undo_edit` / `redo_edit` round out the replacements.

**Dedicated sub-agents** — each runs on the model and thinking level `agent-models.json` names
for it; a call can pass `model` / `thinking` to override:
- `finder` — concept-based code search (read-only)
- `oracle` — technical advisor that returns a verdict
- `chad` — read-only research agent that returns cited evidence
- `librarian` — GitHub repo explorer
- `review_code` — bug review that verifies each finding, keeps nits and pre-existing bugs apart, re-reviews only what changed, and has quick / standard / deep levels
- `delegate` — full resumable sub-agent for parallel independent work
- `read_web_page` — reads a page or document through crawlapi (markdown or JSON, X posts, YouTube, PDFs, `links`); `prompt` / `objective` spawn a Q&A / excerpt child

**Other tools:** `commit` (stages exactly the files named, commits only those, optionally pushes), `agents` (list or stop background agents and jobs), `read_session` (one reader
model, no tools, reads a whole past session with secrets redacted), `search_sessions`, `screenshot`,
`web_search` (Exa, then Context.dev, then DeepSeek), `x_search` (X through the Grok CLI login),
`ask` (questions to you in a picker), `codemode` (pi's built-in, on by default), and the goal tools
`get_goal` / `create_goal` / `update_goal`.

**New GitHub tools** (GitHub API): `read_github`, `search_github`, `list_directory_github`,
`glob_github`, `list_repositories`, `commit_search`, `diff`

Also adds the `/psst` secret-vault command (names, add a secret, which tags the agent is offered) + a tool-output secret-scrub hook that covers every vault secret, filtered or not.

### Agent Prompts (`agents/`)

The parent system prompt (`prompt.amp.system.md`), the shared rules (`rules.amp.md`), the pi
harness notes, and one prompt per sub-agent. `verify-patches.sh` checks each one is deployed.

### Claude Integration

Claude Max is used via pi's **native `anthropic` provider** + `extensions/anthropic-sub.ts`, which
keeps the three prompt phrases Anthropic treats as third-party usage out of every request and
explains a refusal in plain words. Tool names stay as they are. Check it any time with
`bun pi-setup/port-harness/anthropic-oauth-canary.ts`.

```bash
/login anthropic
/model anthropic/claude-opus-5-5
```

### Providers / Models

`enabledModels` in `settings.json` is what `/model` lists: the four Claude models (Max OAuth via
anthropic-sub, default `claude-opus-5-5`), `deepseek/deepseek-flash` and
`deepseek/deepseek-v4-pro` (`$DEEPSEEK_API_KEY`), `river/deepseek-ai/DeepSeek-V4.1-Flash`
(`$RIVER_API_KEY`; same weights, flat 20% under DeepSeek's off-peak rate, no peak surcharge),
`deepseek-flash-UF✨` (Fireworks Ultra-fast DeepSeek V4.1 Flash 1214), and one openrouter model (`z-ai/glm-5.3-flash`).
The `/model` picker's Tab cycles the `fireworks` scope for Nexus's direct models.

| Provider | Access |
|---|---|
| `anthropic` | Claude Max OAuth (`/login anthropic`) via `extensions/anthropic-sub.ts` |
| `deepseek` | `$DEEPSEEK_API_KEY` |
| `fireworks` | Nexus CLI (`nexus login`, then `/nexus connect` in pi) — `fireworks/auto` is Nexus Auto; `extensions/nexus` adds the served-model line, Ultra-fast badge, `/nexus` and `/rate` |
| `river` | `$RIVER_API_KEY`; models.json sets `supportsDeveloperRole: false` because River accepts the `developer` role and silently drops it |
| `openrouter`, `xai`, `openai-codex`, `kimi-coding` | `/login`; xai/codex/kimi models are in the catalog but not in `enabledModels` |
| `ollama` (`inkling-2-mini:26b-a5b-nvfp4`) | the Ollama app on this Mac, managed via `/local` |

### Themes (`themes/`)
gruvbox (active), nightowl, catppuccin-mocha, black-metal.

### Skills
Config-level (`config-skills/` → `~/.config/agents/skills/`):
`chrome-cdp`, `dataforseo`, `design-port`, `dig`, `jev`, `paper-chrome` (Paper + Chrome DevTools MCP),
`review`, `server-ops`, `tmux`
plus external skills adapted for pi (author-prefixed):
`c-sqr` (cursor — strict quality review), `mat-design` / `mat-tdd` (matt pocock), `dm-antislop` (dmmulroy).
Mnemonic: `c-` cursor, `mat-` matt, `dm-` dmmulroy.
`find-skills` and `userinterface-wiki` live in `~/.agents/skills/`; they are not part of this repo
and `install.sh` does not create them.

### Settings
- Default provider/model: `anthropic` / `claude-opus-5-5` (thinking high)
- Theme: gruvbox · Thinking: high · Compaction: **enabled**, read from the prompt cache by `prompt-cache.ts` (pi's own when in doubt)
- Steering/follow-up: all · Quiet startup: header only

### Permissions
- Git (in `extensions/tools/lib/git.ts`, not here): `git add .` / `-A` / `-u` without paths, `git commit -a`, force pushes and remote branch deletes are refused; every commit and push is checked for secrets by a git hook bash adds
- Blocks every way to delete on this Mac — `rm`, `rmdir`, `unlink`, `shred`, `find -delete`, `git rm -f`, `git clean`, delete calls in scripts; the agent uses `trash` instead. Plain `git rm` runs (git refuses it on unsaved changes). Deletes inside `ssh host '...'` run normally.
- Approvals are **off by default**: destroying data (SQL `DROP`/`TRUNCATE`/`DELETE` without `WHERE`, Docker volumes, cloud buckets and databases, disks, an MCP `DELETE`) run without asking, logged as `auto`. Set `"approvals": { "enabled": true }` in `~/.pi/agent/ext-config.json` and restart pi to turn them on.
- When on, the ask is a picker: Allow, Deny (the agent stops and waits), or type what to do instead (the agent carries on with that). No UI (a sub-agent) means refused; every answer, and anything you typed, goes to `~/.pi/agent/approvals.jsonl`.

### Pi Packages
None: `/goal` is vendored in `extensions/goal` and MCP is pi's built-in client.
See `AGENTS.md` → "Packages (npm)" for pi's version and patches, and "Removed — do not reinstall"
for the packages that were taken out on purpose (`verify-patches.sh` fails if one comes back).

## Directory Structure

```
pi-setup/
├── install.sh                  # One-command installer (deploys + re-applies patches; --dry-run, --with-deps, --prune-cache)
├── update-pi.sh                # The only supported way to update pi itself
├── pi-location.sh              # Finds pi's package dir from the `pi` on PATH (sourced by the scripts)
├── settings.json               # Pi settings (provider: anthropic, model: claude-opus-5-5)
├── agent-models.json           # Sub-agent model list + per-agent default model/thinking
├── keybindings.json            # Custom keybindings
├── models.json                 # Custom providers + context-window overrides
├── permissions.json            # Tool permission rules
├── mcp.json                    # MCP servers for pi's built-in client (~/.pi/agent/mcp.json)
├── build-extensions.ts         # Bundles each extension into one .js (run by install.sh)
├── verify-patches.sh           # Read-only audit of every patch/config
├── slim-sessions.ts            # Shrinks session files: drops images or slims kept sub-agent chats (--dry first)
├── cache-diag.py  cache-report.py  edit-scoreboard.py   # prompt-cache and edit diagnostics
├── extensions/                 # 21 extensions; tools/ holds the 31 tools (tests: bun test)
│   ├── editor/                 # Custom TUI editor + cache line
│   ├── command-palette/        # /help, Ctrl+Shift+P
│   ├── agents-ui/              # background-agent dock, list and full-screen view
│   ├── theme-studio/           # /theme — live theme + Ghostty preview
│   ├── deepseek-peak/          # /deepseek — peak/off-peak clock and peak-hour pricing
│   ├── focus/                  # /focus — prompts and answers only
│   ├── goal/                   # /goal and the goal tools
│   ├── ideas/                  # /idea — parked ideas
│   ├── guardrails/             # edit/write comment gate
│   ├── you-should-know/        # /ysk — side agent (off until asked)
│   ├── nexus/                  # Nexus Auto served-model line, /nexus, /rate, Ultra-fast badge
│   ├── tools/                  # custom tools + shared lib/
│   ├── stats/                  # /stats — usage analytics dashboard
│   ├── system-prompt.ts  session-name.ts  anthropic-sub.ts  prompt-cache.ts
│   └── md-export.ts  notify.ts  local-model.ts
├── agents/                     # system prompt, rules, sub-agent prompts
├── themes/                     # pi themes
├── config-skills/              # config skills (→ ~/.config/agents/skills/)
├── pi-core-patches/            # 6 patched pi core files, the pi-tui width patch, the speed patches; patches.sh lists them
├── pi-bundle/                  # build-pi-bundle.mjs: pi's bundle recipe run on the patched files
├── searchd/                    # the Rust index behind find and grep
├── port-harness/               # benchmarks, prompt and review evals, the Claude-plan canary
├── render-repro/               # reproduces TUI width smears
├── pi-migrations.md            # Per-update record. Read before updating pi
├── 2026-*.md                   # Investigations: the Claude login, the prompt-cache drain
└── README.md                   # This file
```

## If Anything Breaks

1. `bash pi-setup/verify-patches.sh` — each FAIL prints its exact fix command.
2. Read `AGENTS.md` — it has the full record of every patch, provider, and migration, plus
   rollback notes. Check there first.
