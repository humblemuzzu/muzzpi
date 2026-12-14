# muzzpi · agy

A setup for Google's [Antigravity CLI](https://antigravity.google/product/antigravity-cli)
(`agy`): it stops asking permission for everything, shows your quota and
context under the prompt, lets a conversation fill 786k tokens before it
compacts, trims TUI redraw and launch overhead, adds an `agyo` shortcut for
Orchestrator, reads every web page with the [crawlapi](https://crawlapi.dev)
`crawl` CLI, keeps its replies readable, and turns off every piece of telemetry
that has a switch.

```
  Neon High · accept-edits                    ctx 47% (367k) · rebill 1× 219k · 5h 96% · week 86% · main
```

## Install

Needs macOS or Linux, `python3`, and `agy` (signed in once).

```bash
git clone https://github.com/humblemuzzu/muzzpi.git
bash muzzpi/agy/install.sh
```

From inside this repo, `./install.sh agy` does the same.

Then, by hand:

1. **Open a new terminal tab**, so the telemetry and compaction lines load.
2. **Check it:** `agy -p "/config"` should list `toolPermission always-proceed`,
   `altScreenMode always` and the rest.
3. **Account telemetry:** open `agy`, type `/config`, type `telemetry`. If
   **Enable Telemetry** says `on`, press `←`. This one is saved to your Google
   account, not a file, so the script cannot change it.
4. **If the script printed a NOTE about ask rules:** open `/permissions` and
   delete them from the **Ask** tab. An ask rule beats every allow rule.
5. **Install and sign in to the crawl CLI:** follow
   [docs.crawlapi.dev/cli](https://docs.crawlapi.dev/cli), then run
   `crawl login` once (a [crawlapi](https://app.crawlapi.dev) account with
   credits). `crawl doctor` checks it. Until then `agy` cannot read web pages;
   see below.

The script merges into your existing settings (your model, theme and trusted
folders stay), backs the old file up as `settings.json.bak-<date>`, and is
safe to run again.

## What it changes

| Setting | Value | What you get |
|---|---|---|
| `toolPermission` | `always-proceed` | No permission prompts for commands, web pages or MCP tools |
| `agentMode` | `accept-edits` | File edits apply without a diff prompt |
| `artifactReviewPolicy` | `always-proceed` | It does not stop to wait for plan approval |
| `allowNonWorkspaceAccess` | `true` | It can work on files outside the folder you started in |
| allow rules | `command(*)`, `read_file(*)`, `write_file(<home>)`, `mcp(*)` | A backup for the setting above, in case one path skips it |
| deny rules | `rm -rf /`, `rm -rf ~`, `git push --force`, `git push -f`, writes to `~/.ssh`, `read_url(*)`, `execute_url(*)` | Always blocked, no matter what; `read_url(*)` turns off `agy`'s own page reader and `execute_url(*)` blocks the built-in browser subagent in favor of our isolated `chrome-devtools` MCP |
| `notifications` | `true` | A desktop notification when it finishes or needs you |
| `altScreenMode` | `always` | Full-screen mode: mouse scroll, click to expand, prompt pinned at the bottom |
| `queuedMessages` | `send-immediately` | What you type while it works goes in right away (`Alt+M` queues one instead) |
| `verbosity` | `low` | Collapses tool chatter into a compact summary to cut redraw lag (`Ctrl+O` expands) |
| `runningLightSpeed` | `off` | Turns off the moving progress animation while the model thinks |
| `hideActiveItems` | `true` | Hides the live task/subagent tray under the prompt (`/tasks` and `/agents` still list them) |
| `orchestrator` | Neon High + Hydrogen High | Saved planner and executor pair for Orchestrator; your default `model` stays untouched |
| `showTips`, `showFeedbackSurvey` | `false` | No tips, no surveys |
| `statusLine` | `statusline.py` | Model, mode, context used, 5-hour and weekly quota, git branch; also records quota changes for the usage report |

All of these live in `~/.gemini/antigravity-cli/settings.json`. On top of
them, the script adds two shell functions and four startup variables to
`~/.zshrc` (or `~/.bashrc`):

- **`agy()`** starts every session with `--dangerously-skip-permissions`, so
  the prompts that remain (files outside your home, ask rules) are approved
  too. Subcommands such as `agy usage`, `agy login`, and `agy update` run
  unchanged. `command agy` runs it without the flag.
- **`agyo()`** launches a single session in Orchestrator (using the saved Neon
  High planner + Hydrogen High executor pair) without changing your default
  model.
- **Faster startup and lighter rendering:** `AGY_CLI_DISABLE_AUTO_UPDATE=true`
  (update manually with `agy update`), `AGY_CLI_DISABLE_LATEX=1`,
  `AGY_CLI_GRAPHICS=off`, and `AGY_CLI_OSC94=off`.

None of this turns off Google's safety monitors (see below): they run on
Google's say, whatever the permission mode. Don't use `--mode auto` to go
faster: it adds one more model review for commands outside the sandbox.

## Compaction at 786k

By default Google's server tells `agy` to compact at 512k tokens, about half
of Gemini's 1M window (1,048,576 tokens), so a long session forgets its details
more often than it has to. The script adds this to `~/.zshrc` (or `~/.bashrc`):

```bash
export AGY_CLI_AUTO_COMPACT_OVERRIDE=75%
```

**75% is the most `agy` allows.** It compacts at whichever is lower, the
override or its ceiling of 786,432 tokens on Gemini (75% of the window). A
higher value such as `970000` still shows as `Auto-compact at 970.0k` in
`/context`, yet the conversation compacts at 786k. With `75%`, `/context`
reads `Auto-compact at 786.4k tokens (overridden by AGY_CLI_AUTO_COMPACT_OVERRIDE=75%)`,
which is what actually happens. It also takes a token count (`500000`) or
`K`/`M` shorthand (`400K`).

**It costs quota.** Every call re-sends the whole conversation, and Google
charges for cached tokens too. Measured on this setup, a million cached tokens
cost about 0.03 points of the weekly Gemini quota, a million uncached ones
about 0.35, a million output tokens about 1.7. So a call late in a 786k
conversation costs roughly 0.023 points before it writes a word, against 0.015
at 500k. If quota matters more than memory, set a lower number.

## Where your quota goes

```bash
python3 muzzpi/agy/usage-report.py            # last 7 days; --days 30 for more
```

It reads only `agy`'s own files and never starts `agy`. Per day it shows:

- **The agent's calls:** uncached and cached input, average input per call,
  output, compactions, subagent calls.
- **The hidden safety monitors.** Before most edits and shell commands, `agy`
  asks a small model (`sir_flash_lite`) whether the step looks risky. When it
  says yes, a bigger model (`severe_internal_risks_agy`) reads up to 100k tokens
  of the conversation. These calls are never cached, are missing from `/usage`
  and from the conversation files, and are counted here from `agy`'s logs.
  Whether they draw your quota is open
  ([#1886](https://github.com/google-antigravity/antigravity-cli/issues/1886));
  Google has not answered.
- **Cache breaks:** calls whose cached input fell below half of the call before,
  so the conversation was billed again in full. `idle` means the gap before it
  was over 5 minutes; `dropped mid-turn` means the cache vanished with no gap,
  on Google's side.
- **Quota drops** in percentage points, once the status line has recorded some
  history (below).

The status line appends each change of the quota buckets to
`~/.gemini/antigravity-cli/quota-history.jsonl`, one short line per change.
That file is what lets the report put a quota drop next to the calls that
caused it.

What saves quota, from measuring this setup:

- **Don't come back to a big conversation after a long break.** The cache
  rarely survives 30 minutes, so the next message re-sends everything at full
  price. Run `/compact` before you step away, or start a new conversation.
- **Subagents and `/swarm` multiply everything:** each one is a full agent with
  its own context and its own safety checks.
- **Higher effort means more thinking tokens on every call;** use `Low` for
  routine edits.

## The status line

One line under the prompt. Plain text; colour only when something needs you:

- **Left:** model and mode, then `waiting for you` (yellow) when it needs an
  approval, `error` (red), and how many agents, tasks and queued messages are
  running.
- **Right:** context used toward your compaction ceiling with current token
  count (`ctx 47% (367k)`), unexpected prompt-cache rebills in this session
  when any happen (`rebill 1× 219k`, hidden when zero; highlighted yellow/red
  on a turn that just broke cache, plain text once later turns stay cached),
  Gemini quota for the 5-hour and weekly windows, Claude quota once you have
  used some, cost when `agy` reports it, and the git branch.
- Context turns yellow at 70% and red at 85%. Quota turns yellow under 20% and
  red under 5%, and then shows how long until it resets.
- Cache tracking reads only newly appended transcript bytes via an offset cursor
  in `~/.gemini/antigravity-cli/cache-watch.json`, so idle redraws do no
  transcript reads or disk writes.
- On a narrow pane it drops the least useful parts first.

## Web pages through the crawl CLI

The script makes [crawlapi](https://docs.crawlapi.dev/cli)'s `crawl` command
the only way `agy` reads a public page, in place of its own `read_url_content`.
The CLI keeps its own sign-in, so nothing has to reconnect in `agy` (its MCP
sign-in did not last between sessions).

| File | What it holds |
|---|---|
| `~/.gemini/config/rules/web-reading.md` | an always-on rule: which `crawl` command for which job (one page, page data as JSON, a YouTube transcript, a URL list, a docs site), long pages saved to a file and read from there, what each exit code means, and that `curl` stays for localhost, JSON APIs, headers and downloads |
| `settings.json` deny rule `read_url(*)` | `read_url_content` is refused, so the model cannot drift back to it |

The script also removes an old `crawlapi` entry from
`~/.gemini/config/mcp_config.json` (backed up first). `search_web` still finds
pages.

To undo it: delete `web-reading.md` and move `read_url(*)` from **Deny** to
**Allow** in `/permissions`.

## Paper Design and isolated Chrome DevTools MCP

The script installs the `paper-chrome` skill (with its `render_font.py` SVG
outline helper) to `~/.gemini/config/skills/paper-chrome/` and merges two stdio
MCP servers into `~/.gemini/config/mcp_config.json` without overwriting any
existing entries:

- **`paper`**: local stdio relay (`~/.paper/bin/paper mcp`), added automatically
  when Paper Desktop's CLI is present.
- **`chrome-devtools`**: isolated `chrome-devtools-mcp@1.14.0` (`--isolated`,
  telemetry off, `cwd: "/tmp"`) so `agy` can inspect live DOM, computed CSS,
  fonts, assets, and screenshots without touching your personal Chrome profile.

Antigravity lazy-loads MCP tool schemas on disk by default, so these add almost
no token overhead when unused. `execute_url(*)` is denied in `settings.json` and
`web-reading.md` routes browser UI/DOM/screenshot work to `chrome-devtools` so
`agy` uses this isolated Chrome instead of its built-in `/browser` subagent. Run
`/mcp` inside `agy` to restart, disable, or re-enable either server.

## Readable replies

`agy`'s built-in prompt tells the model to link every file and code symbol and
to put names, paths and numbers in backticks, so a long reply turns into a wall
of highlighted chips and nested bullets. A rule in your GEMINI.md fades as a
conversation grows: after you ask for plainer replies, the next one is clean and
the ones after drift back.

| File | What it does |
|---|---|
| `~/.gemini/config/rules/response-format.md` | an always-on rule that overrides the built-in formatting: the shape follows the content (plain sentences for a simple answer, headings, short lists and tables only where they help), short sentences, blank lines, no nested lists, no file links, backticks only for commands you type |
| `~/.gemini/config/rules/where-answers-go.md` | reports, plans, research and walkthroughs come back in the chat, never as artifacts in `agy`'s brain folder; a markdown file only when you ask for one, written inside the project (its docs folder unless you name another place), with the full answer still in the chat |
| `~/.gemini/config/hooks/pre-invocation.py` + `pre-invocation` in `hooks.json` | a `PreInvocation` hook that repeats the reply-format reminder every 20 model calls and delivers one-time watchdog notices to a subagent and its parent when a command is stopped or runs long |

`agy`'s built-in prompt says to put extensive reports in artifacts and then
not to repeat them in the reply, only point to them; the second rule overrides
that.

To undo it: delete the three files and the `pre-invocation` entry in
`hooks.json`.

## Command guard and watchdog

Prevents stuck subagents, endless output loops, silent hangs, blinding pipes,
and `task-*.log` SSD write amplification without rewriting normal command lines:

| File | What it does |
|---|---|
| `~/.gemini/config/hooks/cmd-guard.py` + `cmd-guard` in `hooks.json` | `PreToolUse` on `run_command` blocks unbounded servers/watchers (requiring `IsDaemon: true` with stdout redirected, or a one-shot flag), hidden `&` backgrounding, bare `sleep 30+`, blinding pipes/redirects on test/build runners, and unredirected recursive `grep`; caps `rg` output and auto-fills `NotificationTimeoutSeconds` (180s subagent, 300s main) when omitted on non-instant commands. `PostToolUse` appends a warning if exit code 0 hides an earlier failure behind a pipe or `&&` |
| `~/.local/bin/agy-watchdog` + `~/Library/LaunchAgents/local.agy-watchdog.plist` (macOS) | a zero-write background LaunchAgent (30s idle / 15s active) that reads each command's `ANTIGRAVITY_SOURCE_METADATA` via `KERN_PROCARGS2` and stops only the offending process group on: wall-clock cap (15m subagent, 30m main, up to 60m when `NotificationTimeoutSeconds` is higher), 5m idle with 0 output and <5% CPU (with 60s Mac sleep forgiveness and remote-wait exemptions), endless repetitive output or 5 MB growing `task-*.log`, 150 MB/30s `agy` disk burst, or orphaned subagent daemons. Notifies both the subagent and parent via `pre-invocation.py` and highlights stuck/killed tasks in `statusline.py` |

Overrides: `AGY_WATCHDOG_SUBAGENT_MAX_SEC`, `AGY_WATCHDOG_MAIN_MAX_SEC`,
`AGY_WATCHDOG_CEILING_SEC`, `AGY_WATCHDOG_IDLE_SEC` (`0` disables),
`AGY_WATCHDOG_WARN_SEC`. Pass `AGY_ALLOW_SILENT=1` or `# allow-silent` in a
command to opt out of idle kill.

To undo it: delete `cmd-guard.py`, remove `cmd-guard` from `hooks.json`, and
run `launchctl bootout gui/$(id -u)/local.agy-watchdog`.

## Export a session to Markdown (`agymd`)

```bash
agymd --conversation=932951d1-5799-43e6-a930-09d696a8ac7e
```

Installs `~/.local/bin/agymd`, which reads the session database read-only and
writes a `.md` file in the current directory with your prompts, model thinking,
and responses (no tool calls). Accepts `--conversation=<id>`, `-r <id>`, a
unique prefix (`agymd 932951d1`), or no arguments for the latest session; flags:
`--final-only`, `--no-thinking`, `-n <turns>`, `-o <path>`, `--copy`, `--stdout`.

## Telemetry

| What | How it is turned off |
|---|---|
| Usage data (**Enable Telemetry**) | By hand in `/config`, step 3 above |
| Crash reports | `ANTIGRAVITY_SENTRY_SAMPLE_RATE=0` in `~/.zshrc` (or `~/.bashrc`) |
| Chrome DevTools usage stats for `/browser` | `CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1` in the same file |
| Feedback surveys | `showFeedbackSurvey: false` |
| Antigravity IDE crash reporter | `enable-crash-reporter: false` in `~/.antigravity/argv.json`, if you have the IDE |

What no switch turns off:

- `agy` sends logs straight to `play.googleapis.com/log`, and users report it
  keeps uploading there even with Enable Telemetry off. Blocking that host on
  your computer stops it; `agy` keeps working and just retries the upload
  quietly in the background. Google's own Antigravity guide for locked-down
  networks lists this host as optional and safe to block. It needs your
  password. Paste this as one line; it blocks both IPv4 and IPv6 and is safe
  to run twice:
  ```bash
  grep -q '0.0.0.0 play.googleapis.com' /etc/hosts || echo "0.0.0.0 play.googleapis.com" | sudo tee -a /etc/hosts; grep -q ':: play.googleapis.com' /etc/hosts || echo ":: play.googleapis.com" | sudo tee -a /etc/hosts; sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder
  ```
  Restart any `agy` session that was already open: a connection opened
  before the block can stay open. Undo:
  ```bash
  sudo sed -i '' '/play.googleapis.com/d' /etc/hosts; sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder
  ```
  Do this on your computer only, never on a router, Pi-hole or network DNS:
  phones on that network would stop downloading from the Google Play Store.
  The old Gemini CLI hangs when this host is blocked; `agy` does not.
- Logs that go through the same Google server `agy` uses for the AI itself.
  Blocking that server breaks `agy`.

## Optional: rules and `/handoff`

```bash
bash muzzpi/agy/install.sh --with-rules
```

Also installs:

- `rules/GEMINI.md` → `~/.gemini/GEMINI.md`: working rules every session
  follows (no comment spam, finish what was asked, stop before anything
  destructive, show proof before saying done, stage files by name, never push
  unasked, simple English). Your old file is backed up first.
- `skills/handoff/` → `~/.gemini/config/skills/handoff/`: type `/handoff` and it
  writes the agreed plan to `PLAN.md` at the repo root, complete enough for
  another session to carry out, and copies it to the clipboard.

## Colours

`agy` has no custom colour schemes, and its seasonal and named ones paint
their own fixed colours. The script sets `colorScheme` to `terminal`, which
draws with your terminal's 16-colour palette, and the `agy` shell function
gives its pane a gruvbox palette while `agy` runs (OSC 4) and hands the
pane's own back when it exits (OSC 104). Your shells and other programs keep
their colours; `agy` sits on your terminal's background and text colour.
Works in Ghostty and the Herdr app; `/theme` still switches schemes for a
session.

## Optional: pi workers and /ship, /squad, /recon, /design

```bash
bash muzzpi/agy/install.sh --with-workers
```

Needs [pi](https://github.com/earendil-works/pi) with a DeepSeek key (or any
model pi can reach). `agy` becomes the manager: it plans, writes each worker a
detailed task, checks their work and merges it. The workers are pi agents, so
their reading and coding spend no Antigravity quota. Google's terms allow this:
`agy` only runs a command, the same as `git` or `crawl`.

| File | What it does |
|---|---|
| `~/.local/bin/pi-worker` | runs one pi worker on a task file and prints its report: `build` writes code in a git worktree, `research` and `review` are read-only (review runs pi's `review_code`). DeepSeek Flash by default, `--model opus` and the rest from `~/.pi/agent/agent-models.json`; `--resume` sends the same worker a follow-up. Each step prints as it happens, so `/tasks` in `agy` shows what a worker is doing; `pi-worker --status` lists every running worker with its model, minutes, cost so far and last step |
| `~/.gemini/config/workers/roles/` | what each role is told: work only in its worktree, re-read its whole diff three to five times, and the report it returns |
| `~/.gemini/config/skills/workers` | how `agy` runs workers, and your pi words: "3 chads" starts three research workers, "2 delegates" two build workers, "review" a review worker, never `agy`'s own subagents; worktrees, task files in `.scratch/workers/`, background launch, checking, merging |
| `~/.gemini/config/skills/ship`, `squad`, `recon`, `design` | `/ship` builds a plan phase by phase, `/squad` runs separate tasks at once, `/recon` researches and comes back with a plan, `/design` designs with the design-taste skill |

Every worker also gets the HOW TO WORK or HOW TO RESEARCH part of
`~/.pi/agent/prompts/house.md`. Each run leaves its task, report, log and a
`.worker.json` (session, model, cost) in `.scratch/workers/`, kept out of git
through `.git/info/exclude`. Open any worker in pi with the `pi --session`
command printed at the end of its report.

## Before you run it

- **This is full auto.** Nothing asks before it runs a command or edits a
  file, anywhere. Only the deny list and `agy`'s own system command denylist
  still block, even under `--dangerously-skip-permissions`.
- **Work or school Google accounts** can have admin rules that override some of
  these settings.
- **Undo:** copy `settings.json.bak-<date>` back over `settings.json`, delete
  the Antigravity `export` lines and the `# >>> muzzpi agy >>>` block (`agy()`
  and `agyo()`) from `~/.zshrc`, and delete
  `~/.gemini/antigravity-cli/quota-history.jsonl` if you want.
- **Nothing here drives `agy` for you or switches off Google's checks.** Google
  suspends accounts that wrap or automate `agy`; this setup only changes
  settings `agy` documents and reads the files it writes.
