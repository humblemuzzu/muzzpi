# AGENTS.md — muzzpi reference

Read by pi and other coding agents at session start. Facts and rules only.

This repo is muzzpi: a portable pi harness in `pi-setup/` (`./install.sh pi`), Ghostty
config in `ghostty/` (`./install.sh ghostty`), two optional separate herdr setups in `herdr/`
(`herdr/in-ghostty/` → `./install.sh herdr-ghostty`; `herdr/app/` → `./install.sh herdr-app`),
plus standalone `agy/` (`./install.sh agy`) and `opencode/` (`./install.sh opencode`).
Keep every installer isolated — none touches another's files. `README.md` is the public pitch; keep its numbers true.

- **`agy/` shares nothing with `pi-setup/`:** `agy/rules` and `agy/skills` never name pi or its tools; pi workers live in `agy/workers/` (`--with-workers`). Never extract agy OAuth or repurpose agy as a raw model proxy (Antigravity terms §6); unmodified `agy acp` and `agy -p` are allowed. agy reads public pages only with `crawl` CLI, denies `read_url(*)` / `execute_url(*)` (routing browser work to isolated `chrome-devtools` MCP), and keeps its reply format via rule + `PreInvocation` hook.
- **`opencode/`** uses crawlapi's hosted MCP (OAuth), denies `webfetch` by permission and policy (`explore` re-allows it after user rules), and puts its rule in `instructions` (never global `AGENTS.md`, which blocks `~/.claude/CLAUDE.md`).
- **`herdr` is opt-in (never wire into `install.sh pi` or `ghostty`):** `ghostty/config` keeps only `config-file = ?herdr-keys`. `herdr/in-ghostty/ghostty-keys` sends `text:\x02c` bytes, so edit it and `herdr-keys.toml` together. The installer merges a `# muzzpi` marked block (never change its `BEGIN` line) and runs `herdr config check` before swapping (herdr drops its whole config on parse error).
- **Herdr Mac app:** learns pi state from OSC 7501 (`7501;?`); pickers report `blocked` via `ctx.ui.custom`'s `blocked` option; start pi via `zsh -lic` (herdr-core skips `~/.zshrc`); mods are `muzz-*`; merge `layouts/.state/main.json` `nodes` before `layout.set` or user pane sizes reset.

## Rules for editing this file

**A reference, not a logbook.** It is loaded into every session in this repo,
so every line costs tokens on every request. Keep it under ~560 lines; trim
rather than append.

Anything added must pass all four:

1. **A future agent needs it to avoid breaking something.**
2. **It is not discoverable from the code.** File lists, tool inventories and
   anything `ls`/`grep` answers in one call do not go here.
3. **It is a rule or a fact, not a story.** One or two lines. No dates, test
   counts, measurement tables or reproduction steps.
4. **It has no better home.** Per-update detail goes in `pi-setup/pi-migrations.md`, never in a code
   comment. **Do not write a new .md file for a fix**: the commit message holds the story.

**Never append a changelog entry** — `git log -p AGENTS.md` is the changelog.
Write the one-line rule and delete whatever it supersedes.

---

## Providers and defaults

```
pi CLI (v1.11.0) — @earendil-works/pi-coding-agent
  ├─ anthropic + anthropic-sub.ts     → Claude Max OAuth (/login)
  ├─ xai, openai-codex, kimi-coding   → /login (auth.json)
  ├─ openrouter                       → /login (auth.json)
  ├─ antigravity (agy-acp)            → official `agy acp` (Ultra quota) [DEFAULT]
  ├─ deepseek                         → DEEPSEEK_API_KEY in ~/.zshrc
  ├─ river                            → RIVER_API_KEY in ~/.zshrc
  ├─ fireworks                        → Nexus CLI key (`nexus login` → /nexus connect): `auto` + direct models
  └─ ollama                           → the Ollama app via /local
```

Default: `antigravity` / `gemini-helium`, thinking `high` (sub-agents in `agent-models.json`: `review_code` on Helium high, the rest DeepSeek Flash), theme gruvbox,
`cacheWarming: "off"` (`prompt-cache` owns warming), `tuiMode: "fullscreen"`,
`quietStartup: "header"` (`"regular"` restores normal scrollback), `markdown.mermaid: "final"`
(`"streaming"` lexes the whole reply again every frame).

`/model` shows only `settings.json` `enabledModels`; the rest of the catalog
stays hidden. DeepSeek's `deepseek-flash` always serves its newest release, so it
needs no update; `models.json` only sets its off-peak cost. pi prices every reply at that one rate, so
tools' `message_end` hook (`lib/deepseek-cost.ts`, children load it too) re-prices a DeepSeek reply made
in peak hours at 2× (`deepseek-peak/peak.ts` `priceMultiplierAt`); a direct `modelRegistry` call gets no
`message_end`, so `read_session` and `/ysk` call `peakPriced` themselves, and so must any new one.

**Fireworks Nexus.** `fireworks/auto` (Nexus Auto; the `models.json` row mirrors `nexus pi`) routes each turn
to a Fireworks open model or your own Claude/OpenAI; its `thinkingLevelMap` hides `off`/`minimal` (Fireworks
has no `minimal`) and sends `low`..`max`. Account-only direct ids pi's catalog lacks are rows too:
`deepseek-v4p1-flash-1214`, `deepseek-v4p1-flash-1214-ultrafast` (the high-tps tier, 2.5× price), `minimax-m4`.
`/nexus connect` copies `nexus key export --stored-only` into
`auth.json` (`fireworks`, `managedBy: muzzpi-nexus`); `session_start` refreshes that entry when the CLI holds a
newer key. Pro/Team allow only `auto` (a direct open-model ID is a 403); `model-scopes.json`'s `fireworks`
tab lists the direct aliases. The Ultra-fast boost (the `nexus/` badge, shown only while
`fireworks` is the current provider; a `DAILY_DROP` window that starts on the account's first
`auto` request) speeds `auto` only, so `fireworks/auto` stays in `enabledModels`. Keys saved by `nexus auto` are sent as `x-anthropic-api-key`/`x-openai-api-key`
from `~/.nexus/config.json`; an `auto.providers` scope (`nexus auto --providers fireworks`) sends
`x-nexus-providers` instead and withholds them; a dashboard Provider Key needs no header. Never write rows for
Fireworks ids pi's catalog already has (replaces pi's tuned row). The footer shows the served model and the
last turn's generated t/s (`usage.output` ÷ request time). Fireworks rows display their short `name`
(`modelOverrides` for catalog rows, `name` on custom rows — e.g. `deepseek-flash-UF✨`) in the `/model`
picker, the editor label and the footer; the full `accounts/fireworks/...` id stays the API model id.

**Claude-plan billing.** An OAuth request whose system prompt holds the phrases
in `tools/lib/anthropic-sub.ts` bills as extra usage (here a 400). **Tool names count too**:
a tool named `code_review` billed as extra usage while `review_code` bills to plan (description
and schema made no difference), so a new or renamed tool must pass the canary (it bisects pi's real tool names) before it ships. Never write
them into a prompt or drop `anthropic-sub`; `update-pi.sh` runs
`bun pi-setup/port-harness/anthropic-oauth-canary.ts`, run it by hand otherwise. pi's extra-usage banner
(`warnings.anthropicExtraUsage: false`) is not a billing signal.

**Prompt cache (Claude Code's rules).** `anthropic-sub` gives every `cache_control`
of the main session's plan requests `ttl: "1h"` (+ beta `extended-cache-ttl-2025-04-11`);
sub-agents keep pi's 5m; a response served from extra usage drops it to 5m. Knobs:
`PI_PROMPT_CACHE_TTL` / `PI_SUBAGENT_PROMPT_CACHE_TTL` (`5m`|`1h`), `PI_FORCE_PROMPT_CACHING_5M=1`.
**Never set `PI_CACHE_RETENTION=long`**: it is process-wide and sends DeepSeek, River and OpenRouter
`prompt_cache_retention: "24h"`. `prompt-cache` captures each conversation request after
`anthropic-sub` and replays it byte for byte: while a turn runs or a background agent is live it
re-reads the entry (`max_tokens: 1`) at 90% of its TTL (the payload's label or the reply's
`cacheWrite1h` receipt, the shorter), never past 95%, never for an idle session, until the reads
cost one rebuild. Reads are `cache-ping` entries: `/stats` and a child's run usage count them, the
child stall watchdog does not. **Keep pi's `cacheWarming` off**: it would double the reads. Compaction (parent only) replays the capture plus a summary instruction (`cache-compaction.ts`); any doubt runs pi's own. 1M models compact at 970k (`reserve = window − 970k`), except `antigravity/*` which reserves 65,536 tokens (`AGY_CLI_AUTO_COMPACT_OVERRIDE=983040`, compacting at 983,040 on Gemini 1M and 934,464 on Claude 5.5). `cache-report.py`, `cache/prefix-breaks.jsonl`, and `PI_ANTHROPIC_METER_LOG=<file>` diagnose breaks and meter state.

### System prompt assembly

1. `extensions/system-prompt.ts` sets `systemPromptOptions.customPrompt`, which replaces pi's
   preamble, tool list, rules and docs block; pi still renders project context, skills and cwd.
   Parent: `agents/prompt.amp.system.md` interpolated (`{identity} {harness} {date} {cwd} {roots}
   {os} {repo} {sessionId} {ls} {harness_docs_section} {agent_models}`). Parent and children both
   get `rules.amp.md` as a `rules` section, every tool's registered guidelines as `tool_guidelines`,
   and pi's docs block as `docs`. **Never return `systemPrompt` from `before_agent_start`**: it
   freezes one opaque prompt before later handlers' edits. Edit `systemPromptOptions.sections`
   instead (psst does).
2. `tools/lib/sub-agent-prompt.ts` — **sub-agents** get a short generated prompt naming exactly
   their tools, driven by `PI_SUBAGENT_TOOLS`, which `pi-spawn.ts` sets from the same array it
   builds `--tools` from. The child's agent prompt arrives as `--append-system-prompt` (delegate's is
   `agent.amp.delegate.md`); a child on a fast family (`isFastWorkerModel`) adds `rules.worker-fast.md`.
3. **Each fact has one home.** A tool's call shapes and when-to-use live in its own description;
   the template carries only cross-tool routing. Every copy is paid on every request.
4. **Nothing in the prompt or tool schemas may change mid-session.** A changed prefix re-writes the
   whole prompt cache; `interpolate.ts` memoizes the workspace listing for that reason, and the
   sub-agent model list is built once at load.
5. **Prompt text is measured, not argued.** The engineering sections are amp's (official-modes) and
   droid's wording. Change any prompt only with `port-harness/prompt-eval/run.ts` showing no case
   lost (`--variant base=<old dir> --variant new=pi-setup/agents`; `PI_AGENT_PROMPTS_DIR` swaps every
   prompt read, children included). Its judge is Sonnet at low thinking: Haiku contradicted itself.
   review_code's two prompts and `reviewSpawnParts` go through `port-harness/review-eval/run.ts`
   instead (`--legacy` for a variant from before rounds and levels): no planted bug lost, no noise added.

## Patches and configs that must survive updates

Run after **any** `pi update`, `pi install`, or package update:

```bash
bash pi-setup/verify-patches.sh     # read-only audit; each FAIL prints its fix
```

| What | Where | Why |
|---|---|---|
| `resource-loader.js` | pi core `dist/core/` | suppresses extension tool-conflict boot errors |
| `session-selector.js` + `keybindings.js` | pi core | session pinning, `Ctrl+B` in `/resume`; pins in `~/.pi/agent/pinned-sessions.json` (user data) |
| `session-manager.js` + `session-selector-search.js` | pi core | fast `/resume`: unparsed tool-result counts, per-dir size+mtime cache (`cache/session-info/`), incremental query narrowing; stock order/matches |
| `model-selector.js` | pi core `dist/modes/interactive/components/` | `/model` named scopes from `model-scopes.json` (`antigravity`, `opencode`, `silk`) cycling after `scoped` on `Tab` (lets `enabledModels` stay short; legacy `opencode-scope.json` still works). Silk Compute (`$SILK_API_KEY`) caches automatically — send no `prompt_cache_key`/retention/store |
| `mcp-index.js` | pi core `dist/extensions/mcp/index.js` | lazy MCP connect + per-server `idleTimeout` (s) transport close |
| **pi-tui width patch** | **every** pi-tui copy | conservative grapheme widths; prevents TUI smear on Indic/exotic unicode |
| **our bundle** | `dist/muzzpi-bundle/`, `pi` → launcher | bundled patched files (~45% faster boot); launcher sets `MallocLargeCache=0` for pi alone (`cli.js` drops it so children never inherit) |
| speed patches | `pi-core-patches/text-patches.mjs` | sha256-gated edits (native ESM extension loader with `.ts` cache in `cache/native-ts/` needing Node ≥ 22.15, jiti fallback; skill/prompt frontmatter caches; `tool-row-result`, `migrations`, single-clone models, frozen store); drifted ones skip safely until re-derived |
| extension bundles | `~/.pi/agent/extensions/` | `.js` only; a stray `.ts` shadows its bundle |
| MCP config | `~/.pi/agent/mcp.json` | every server has a `description`; no `-builtin:mcp` in `settings.json` |
| sub-agent models | `~/.pi/agent/agent-models.json` | valid, every id listed by `pi --list-models` |

`install.sh` applies every patch, rebuilds our bundle and runs
`verify-patches.sh` last; each FAIL there prints its own fix command. **Never
hardcode `/opt/homebrew` in a script**: `install.sh`, `verify-patches.sh` and
`update-pi.sh` all locate pi via `pi-location.sh`
(strangers run pi from nvm and Intel prefixes too).

### pi runs our bundle of the patched files

`pi-bundle/build-pi-bundle.mjs` runs pi's own bundle recipe (`UPSTREAM.tag`) on
the patched `dist/` (~45% faster to start than `dist/cli.js`).
- **A changed patched file needs a rebuild**, or pi runs the old code. Both installers rebuild;
  `verify-patches.sh` fails a stale build. Rollback: `ln -sfn "$PI_PKG/dist/cli.js" "$PI_BIN"`.
- A pi whose recipe or esbuild differs from `UPSTREAM` is refused (exit 3, pi
  stays on `dist/cli.js`): re-derive, then `port-harness/bundle-fidelity.mjs`.
- Rebuilds keep only the previous build's chunks (a live pi imports them lazily); a pi update's
  `npm install -g` deletes them all, so restart every open pi session after updating. esbuild
  loads by path: `~/node_modules` holds an older one that a lookup finds.
- Extensions get pi's virtual modules: locate pi's files with `tools/lib/pi-package-dir.ts`.

## Packages (npm)

No pi packages: `settings.json` has no `packages`. A future one goes there
and in `install.sh`, pinned; move a pin with `pi install npm:<pkg>@<ver>` (a
bare `pi update <source>` reported success without installing).

### Removed — do not reinstall

`verify-patches.sh` `REMOVED_PKGS` enforces the full ban list (fails on any trace) — notably never reinstall `pi-mcp-adapter` (writes `-builtin:mcp`), `pi-codex-goal` (vendored as `extensions/goal`), `@tomooshi/condensed-milk-pi` (reported failed git commands as success), `pi-autoresearch` (mutated `promptGuidelines` mid-session), `pi-tool-display` (rewrote context every call), or `pi-tasks`.

### One install, no duplicates

pi loads packages from **exactly one** place: `~/.pi/agent/npm/node_modules`
(plus `~/.pi/agent/git/<host>/<org>/<repo>` for git sources). Always install
with `pi install npm:<name>`, from a cwd outside `~` (`~/package.json` is a bun
project whose `devEngines` breaks npm).

**Never `npm install -g` a pi package.** It becomes unloadable, can hijack a
pinned version, and brings an unpatched pi-tui copy. **`npm ls -g` lies here**
(node is nvm, pi is homebrew) — read versions from
`~/.pi/agent/npm/node_modules/*/package.json`.

`extensions/tools/node_modules` is gitignored **deployment source**. Its pi
packages are `file:` links to the installed pi (devDeps + `overrides`), so
tests run against the real, patched pi-tui. **Never put `"*"` back** for those links —
it installs stale pi copies. The live dir installs with `--no-package-lock`
because the lockfile stores the links relative to the checkout.

## MCP servers

pi's built-in client reads `~/.pi/agent/mcp.json` (source: `pi-setup/mcp.json`).
Tools are `mcp__<server>__<tool>`, called from codemode; the model learns the
servers from the `<mcp_servers>` prompt section, and a connected one from the `<codemode>`
section instead: its first use in a session appends one section update to the next prompt
(folded into the cached head on models without mid-conversation system messages).
**Every server needs a `description`**: it is the line both sections show. `mcp-index.js`
makes connecting lazy: a server starts when a script names it (whole `__` segments, any
case, so `cloudflare_docs` never starts `cloudflare`), a discovery
call (`api()` included) or resource tool needs it, or `/mcp` runs; a failed one is retried on the
next call that needs it. Only `direct`-exposure servers connect at startup.
Rarely used servers stay in `pi-setup/mcp.json` with `"enabled": false`; `/mcp` turns one on.

**chrome-devtools flags are load-bearing.** Keep `--isolated`, `--no-usage-statistics`, `--no-performance-crux`, `CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1`, `"cwd": "/tmp"` (otherwise `npx` reads `~/package.json`'s bun `devEngines` and fails `EBADDEVENGINES`), and a pinned version (never `@latest`; `verify-patches.sh` checks the pin). Its arg parser only warns on typos — confirm flags by startup notices disappearing.

`auth` takes only `{ "provider": "<pi login>" }` (not `"oauth"`/`false`). OAuth servers returning 401 use `/mcp login <server>` (`~/.pi/agent/mcp-auth.json`, mode 0600).

## Extensions (`extensions/`)

The repo holds TypeScript; `install.sh` runs `build-extensions.ts`, which
bundles each extension into one file (`<dir>/index.js`, `<name>.js`, npm
packages external), so pi does not resolve every import through jiti at boot
(~190 ms on every start and every sub-agent). **Never copy `.ts` into the live
dir**: pi prefers `index.ts` over `index.js`; `settings.json` lists the `.js`.
There is **no** disabled state; delete or move out to disable. The live dir also
holds other installers' TypeScript, leave it: `herdr-agent-state.ts` (herdr),
`broski-link/` (the Broski bridge), and an old `herdr-app-status.ts` until `./install.sh herdr-app` moves it aside.

| Extension | Non-obvious invariants |
|---|---|
| `anthropic-sub.ts` | Claude-plan billing: scrubs trigger phrases, 1h/5m TTL, `PI_ANTHROPIC_PAYLOAD_LOG`. Parent + children |
| `prompt-cache.ts` | Keep-alive (parent + children) and cache compaction (parent only); `PI_CACHE_COMPACTION_MAX_AGE_SEC` |
| `session-name.ts` | Auto-names on DeepSeek Flash thinking off (falls back to main model without key) |
| `stats/` | `/stats` (Ctrl+Shift+S). `stats/core/` is vendored from Broski: edit there and run `bun sync-core.ts <broski>` (`core.test.ts` catches drift). Per-harness ledgers in `cache/stats` preserve pruned history — never delete casually; bump `ledger.ts` `VERSION` on parser changes. OpenCode/agy read via `sqlite3` read-only. Never expose to model; widget reads pi's ledger only |
| `editor/` | Box editor + meta row + `/hud` (Ctrl+Shift+I). Labels take `priority` and `when: "idle"\|"detail"`; values stay plain text, colour only for alerts |
| `deepseek-peak/` | Editor border clock shown only while DeepSeek is active; `CHINA_HOLIDAYS` (in `stats/core/`) needs each November's notice |
| `local-model.ts` | `/local` (`ollama`) and `/llama` (`llama.cpp`): replaces prompt with bare crib; never widen those two gates |
| `nexus/` | Fireworks Nexus: `Nexus Auto → <served> · N t/s` footer from `message.responseModel` + `usage.output`; Ultra-fast badge (2-min poll, `NEXUS_ULTRAFAST_STATUS=0` off); `/nexus` (status/models/connect); `/rate` (Signals API). Parent only; `fireworks-nexus` (what `nexus pi` installs) is retired in `install.sh` |
| `agy-acp/` | Safe-mode `antigravity/*` provider over unmodified `agy acp --disable-telemetry` (no `--agent`/`excludeDefaultComponents`, no token access), Option B loopback MCP bridge (18 eager + lazy + 120s `pi_poll_tool`), 983k ceiling (65,536 reserve), per-turn `session/fork`, background pre-warm, `/agy` + model-aware quota HUD; see `extensions/agy-acp/README.md` |
| `you-should-know/` | `/ysk` side agent on deepseek-flash; **off until `/ysk on`** |
| `ideas/` | `<agent dir>/ideas/*.jsonl` is append-only user data (`.md` views regenerated); `cli.js` is herdr's ⌘I popup. Parent only |
| `focus/` | `/focus` (Ctrl+Shift+H): reads pi-tui's private chat height (`verify-patches.sh` checks it), forwards unowned keys to editor; goal/`/ysk` prompts must build from `tools/lib/injected-prompts.ts`. Parent only |
| `goal/` | Vendored pi-codex-goal (`pi-codex-goal` entry type must stay for old sessions); merge upstream via `port-harness/goal-upstream-tests.mjs`; post-stop continuations rewrite once as `context_edit` |

### guardrails — the comment gate, and where the rules live

`guardrails/` blocks an `edit` or `write` that adds a comment run over 12 lines
**or** more than 0.5 comment lines per line of code (each trigger catches what
the other misses). It sees arguments after pi's `prepareArguments`, so only
pi's two shapes. Only real source extensions are gated. **It fails open on
any error.** `PI_GUARDRAILS_OFF=1` disables it; `PI_GUARDRAILS_MAX_COMMENT_RUN`,
`_MAX_COMMENT_RATIO`, `_MIN_COMMENTS` retune it.

**The rules live in the system prompt, never in a `context` hook.** Mutating
the message list from `context` on every call makes pi re-send the system
prompt and tool declarations, which invalidated the Anthropic prompt cache on
every turn. `system-prompt.ts` puts `agents/rules.amp.md` in a `rules` section.
Edit the rules in that .md, never in an extension. **`COMMENTS` in
`rules.amp.md` is the only copy of the comment rule.**

### Extension rules learned the hard way

- **A deployed extension may import `@earendil-works/pi-ai` (root), `/compat`, `/models`, `/oauth`,
  `/providers/all` and nothing deeper.** pi's loader aliases exactly those (plus `@mariozechner/*`,
  agent-core, pi-tui, typebox); any other subpath (`/utils/*`, `/api/*`) resolves to nothing at runtime
  although `tsconfig` paths hide it: inline what you need from there.
- **Every transcript component caches its lines per width.** In fullscreen mode pi-tui renders the
  whole transcript every frame (a fresh cache per frame, `layout.js`), and `Box` reuses its output
  only when child lines come back unchanged. One row rebuilding its lines made each keystroke cost
  O(session): 180 ms at 700k context. `render-cache.test.ts` pins ours.
- **Extensions do not share module state.** Each loads with its own jiti instance and `moduleCache:
  false`; a module-level Map imported from another extension reads *empty*. Importing pure
  functions/constants is fine; cross-extension state goes over `pi.on(...)` events.
- **Any timer that outlives a session must be cleared on `session_shutdown`**, and anything a timer
  calls must be in `try`/`catch`. After session replacement the ctx is stale and every `pi.*` call
  throws — inside a timer that is an uncaughtException, and pi exits. A timer calling
  `invalidate()`/ `requestRender()` counts.
- **A `context` handler never returns a changed list**: pi then folds the system messages into one
  (`restoreSystemMessages`) and the cache is re-written. Edit `event.messages` in place for one
  request; store a lasting change as a `context_edit` from `turn_end` (goal) or a
  `before_agent_start` message.
- **Clipboard paste** loads pi's `dist/utils/clipboard-image.js` on the first paste,
  not at startup; if it is missing, leave `onPasteImage` unset (pi's path-insert).
- **Slash commands:** typed alone one opens `lib/command-menu.ts`; words go through
  `command-args.ts` (unknown word = error; no suggestion equals the typed text, or enter accepts it
  instead of sending); a setting a command changes is saved (new ones in `lib/prefs.ts`); retired
  names stay in `tools/retired-commands.ts`; shortcuts reach `/help` only through
  `contributeHelp`. pi: `ui.input` never shows its placeholder (`askText`),
  `sendUserMessage` runs a command only with
  `expandPromptTemplates: true`, and a command handler is awaited before the next prompt.

## Custom tools

`codemode` is a pi built-in enabled by `defaultTools: ["+codemode"]`. `read`
declares `outputSchema: Type.String()`, so scripts get raw text. **Every tool
result is redacted** (`psst.ts` `redactSecretPatterns`), scripts included; **cap
every quantifier there**: an uncapped `[\w.-]*token[\w.-]*` took 284 s on 1 MB.

`glob.ts` registers as `find`; there is no `glob` tool. The 7 GitHub tools are
separate (`read_github` … `diff`); **there is no tool named `github`**.
`web_search` tries `ext-config.json` `web-search.order` (Exa → Context.dev → DeepSeek); auth and
credit failures are held for every process in `<agent dir>/cache/web-search-health.json`. A
Context.dev key allows 2 requests in flight: the chain skips it rather than queue. Exa maps `fast` →
`lite`, `one-shot` → `auto`, `agentic` → `deep` (with `additionalQueries`), uses `contents: {
highlights: true }`, forwards `notices` to the model, and never forwards `warnings`.

**`read_web_page` is one crawlapi.dev call** (`CRAWLAPI_API_KEY` in `~/.zshrc`; `POST /v1/scrape`,
only `url`, `format`, `timeout`): crawlapi renders and converts, we keep no fetch, HTML parsing or
fallback; retries follow `error.retryable`. Agents read page content only through it; `curl` in bash
stays for APIs, headers, raw HTML and localhost. **Never route pi's page reads through the crawlapi
MCP's `scrape`**: pi cuts the middle out of any MCP text over 20 KB and `scrape` sends 48 KB windows,
and children have no MCP client. The MCP stays for `site` and `account` (`mcp.json` hides `scrape`).

**`x_search` needs the Grok CLI login, never pi's `/login xai`**: that token reaches the proxy with
API-tier limits and no X tools, and Grok then invents posts. It renews an expiring token by running
`grok models` (it never writes `~/.grok/auth.json`), must send `x-grok-client-version` (426 without;
the floor is re-learned from the 426), keeps the relay rules in the user message (sent as
`instructions`, Grok skipped the tool), and refuses any answer without an X tool call.
**Grok only lists post ids; the posts load from FxTwitter, then X's embed endpoint** (`lib/x/hydrate.ts`).
Never make Grok retype posts by default: it streams ~94 tok/s on grok-4.6, so two long posts took
90 s. X's citations are the ground truth and arrive however little Grok writes. Grok's copy stays
for `users` and as the fallback when no source loads. A retired model is replaced from `/v1/models`.

**`mpl_render` is codemode-only** (`exposure: "codemode"`, reference in namespace `mpl`); mpl is a
git dependency pinned by sha in `tools/package.json` (not on npm; its `prepare` builds `dist/` while npm packs it;
**keep `tools/.npmrc` `allow-git=root`**: npm 12 refuses git dependencies without it, and the npm 12 warning that
mpl's `prepare` was blocked is harmless), imported
on the first chart, never at startup. Its PNG reaches the script inside `structuredContent`, so
`scrubJson` leaves an image block's `data` alone (a pattern hit corrupts the image and fails the request).

### Nothing heavy on pi's main thread

- **One thread draws, reads keys and runs tools**: read big files in chunks and yield (`createSlicer`).
  Measure under Node, never Bun (its readline splits on U+2028); `port-harness/frame-timer.ts` logs freezes.
- **`search_sessions` reads `lib/session-index.ts` summaries**, never the history. `read_session` parses one session
  (`lib/session-transcript.ts`) in yielding slices and hands it to one tool-less `ctx.modelRegistry.streamSimple` call,
  in parallel parts when it outgrows the window. **Scrub every text before clipping it**: a clip through a secret leaves a piece no scrubber knows.
- **`read`'s script copy is byte-exact or refused over 4 MB**: a shortened copy written back cuts the file.
- **`slim-sessions.ts` rewrites user sessions**: `--dry` first; `--images` is run by hand.

### searchd — the index behind find and grep

`pi-setup/searchd` (Rust, ripgrep crates) serves both tools over `~/.pi/agent/searchd/searchd.sock` (`lib/searchd.ts`); **any refusal, error, or >100 ms ack falls back to `rg`** (never touched at pi startup; wait capped at 8 s).
- **Contract:** inside repos answers must equal `rg` or refuse (`cargo test` + `searchd selftest` + `selftest.json` stamp). **Bump `Cargo.toml` version on any behavior change.** A glob only narrows, never lists `.gitignored` files.
- **Safety & FSEvents:** credential files (`is_secret`) never enter the index; single FSEvents stream on one root — **never exclude `/System`** (silences events); `same_app` restricts search to the daemon's app; no Full Disk Access (`~/Desktop|Documents|Downloads` gated in `unlocked.json`); `searchd uninstall` removes it.

### Sub-agents

- **One spawn path:** the six agent tools use `lib/agent-runs.ts` (queue of 16), `read_web_page` uses `run-sub-agent.ts`; both call `pi-spawn.ts` `startChild` in RPC mode (task over stdin, closed on `agent_settled`; dialogs answered cancelled; `PI_SUBAGENT_TOOLS` treated as no UI by `approval.ts`).
- **Always background (`exposure: "model-only"`):** returns `continueId` immediately; wakeable parents receive batched `agent-result` steers (`triggerTurn`); children and `-p` runs hold at `agent_before_settle` beside bash jobs. Esc does not stop them; `/reload` hands them over (`takeReloadHandoff`); other shutdowns stop them.
- **Persistence & UI:** `<agent>-<uuid>` sessions (`unresumableReason` + `session-repair.ts` for killed calls; `slimMessages` keeps parent `details` slim). `agents-ui` owns no state (uses `muzzpi:agent-runs` / `:control`); **never bind `ctrl+x`** (pi's copy key; stop-all is `X` twice; `↓` enters dock only from empty editor).
- **Acyclic spawn graph (`tool-contract.test.ts`):** only `delegate → finder`, depth ≤ 2. **Never pass `--no-tools`** (empties registry). Repeating child replies (`lib/repetition.ts`) retry twice then stop.
- **Children load only `CHILD_EXTENSIONS`** (tools, system-prompt, guardrails, anthropic-sub, prompt-cache, agy-acp) via `--no-extensions -e`, plus `-e builtin:codemode` when tools include `codemode`. `PI_SUBAGENT_ALL_EXTENSIONS=1` restores all; `verify-patches.sh` pins `--no-extensions`.

### chad — read-only

`readOnlyBash: true` sets `PI_BASH_READ_ONLY=1`; `lib/read-only-bash.ts` is an
**allowlist** of command names (fails closed) plus a **denylist** of write/exec
flags, `WRITE_FLAGS` / `POSITIONAL_OUTPUT`, matched as `-oFILE`, `-so`, and `--out`
(only for `GETOPT_LONG_ABBREVIATES`); sed scripts are parsed command by command
(`w`, `s///w`, `e`); `awk` is out. git `-c`/`--config-env`/`--exec-path=`
are refused (config names commands to run). Check anything added for
output/exec flags. A guardrail, not a sandbox.

### edit / write — pi's tools, thinly wrapped

`edit-write.ts` wraps pi's `create*ToolDefinition` via injected `operations` — **never reimplement matching**. Adds undo records (saved before write; 7-day TTL), realpath `permissions.json`, `lib/mutex.ts` + cross-process `lib/file-lock.ts` (`~/.pi/agent/locks`, 60 s stale / 10 s wait; edit/write only, bash/undo can still race), `[REDACTED]` write guard, control-char guard, and `seen-files.ts` drift refusal. **Keep `constrainedSampling: false`** until pi drops strict mode on Claude (pi #10074 garbles non-ASCII).

- **Local deletes rejected (`trash <path>`), SSH deletes allowed** (`lib/remote-command.ts` splits remote parts; keep its real-bash oracle green).
- **Approvals off by default (yolo):** `lib/approval.ts` auto-approves `ask` rules / MCP DELETE and logs to `approvals.jsonl`. `"approvals": { "enabled": true }` in `ext-config.json` enables the picker (cursor on Deny; reject > ask > allow; refused with no UI).
- **`ask` is parent-only** (`ask.test.ts`), shares `lib/choice-dialog.ts`, emits `herdr:blocked`, and parses stringified arrays in `prepareArguments`.
- **Undo/redo** order by `activeIds` (**never `Date.now()`**) and refuse if the file drifted (`force: true` overrides).

### bash — nothing runs unbounded, nothing runs blind

Bounds: **L1** `timeout` required (1–3600 s, capped in `prepareArguments`), **L2** 300 s idle kill (no output + no CPU; `proc-cpu.ts` only extends life, never kills; sleep guard `SLEEP_JUMP_MS` wins), **L3** 900 s `startChild` stall watchdog (above pi's 300 s HTTP idle + retry; `FORCE_RELEASE_MS` 10 s resolves even if grandchildren hold stdout; TUI children lead own process group). Overrides: `PI_BASH_{MAX_TIMEOUT,IDLE_KILL,YIELD}_SEC`, `PI_SPAWN_{STALL_SEC,RELEASE_MS}`, `PI_BASH_CPU_LIVENESS`.

- **Background jobs (`lib/bash-jobs.ts`):** commands past 60 s (or `background: true`, Ctrl+B, `wake_on`) become `bash-xxxx` jobs (codemode `/` and git always wait). Results arrive via `bash-job` steer (scrubbed by host, held at `agent_before_settle` for children/`-p`, shared with `agents` + `broski:tasks`, handed over on `/reload`). `commandEnv` strips `PI_SUBAGENT_*` and `PI_BASH_READ_ONLY`, sets `PYTHONUNBUFFERED=1`.
- **Refused pre-run (`lib/command-shape.ts`):** tests/builds/typechecks/installs piped into `tail`/`head`/`grep` or redirected, streaming pipes without `pipefail`, bare `sleep 30+`.
- **Codemode contract:** `structuredContent` on every exit code (timeout/idle/abort stay errors); `tool_result` scrub hook must return `structuredContent` too or pi drops it.

### git — the commit tool, the guard, the secret scan

No git skill (`RETIRED_SKILLS`); `lib/git.ts` owns git helpers.
- **`commit` runs `git commit --only <files>`** (delegate has it, chad never); `git hunks` (`pi-setup/git/`) stages per-hunk. `gitRefusal` blocks whole-tree staging locally and force/delete pushes over ssh too.
- **Secret scan runs inside git** via `GIT_CONFIG_COUNT` (`prepare-commit-msg` + `pre-push`, git 2.54+, `--no-verify` does not skip `prepare-commit-msg`). `tools/git-hook.mjs` is standalone — **may import nothing from pi**. Blocks only certainties (user secrets or checksummed formats); `pi:allow-secret` clears formats only; never tells the agent to stop and wait; `PI_SECRET_SCAN_OFF=1` disables. `Session-Id` trailer goes only on commits with an explicit message.

### screenshot / vision budget

- **`fitImageFile` is the only pixel→vision path** (`screenshot`, `read`; `sips` is codec only, EXIF via `orient()`, media type from bytes). Every output must pass pi's normalizer untouched (≤ 2000 px, < 4.5 MiB base64; pinned by `image-fit.test.ts`; `vision.test.ts` matches Anthropic's token math).
- **Request-size budget (`lib/image-budget.ts`):** pi does not enforce `maxRequestBytes` (413 poisons later turns). Claude first-party models override `maxRequestBytes` to `128000000` in `models.json` (`verify-patches.sh` checks enabled `anthropic/` models); per-call share stays 8 MiB.
- **Capture gotchas:** Chromium blanks past `16384` px (`MAX_RENDERABLE_HEIGHT` clips); macOS `CGWindowListCopyWindowInfo` option `0` (never `1`), activate by pid only on failure; `permissions.json` blocks `screencapture` in bash (not `sips`); test with `port-harness/screenshot-live.ts`.

## TUI width — the invariant

**Clamp with the same function pi-tui asserts with** (`visibleWidth` /
`truncateToWidth`). pi-tui throws `Rendered line N exceeds terminal width` as an
uncaughtException, which kills pi. `lib/box-format.ts` `normalizeForDisplay()`
is the render chokepoint for box and sub-agent rendering (display only — model
text is never modified).

1. **Undercount → smear.** pi-tui measures grapheme clusters; terminals advance per spacing
   codepoint. The width patch makes `graphemeWidth()` overcount, never undercount.
2. **Control char in a single-line sink → smear.** A `\n` is width-0 to every check yet moves the
   cursor: editor labels (`flattenLabelText`), widget rows (`flattenSegmentText`) and any truncated
   summary must flatten. Multi-row `renderCall` output is fine.

The width patch's single-cell fast path must count exactly what `graphemeWidth` counts: a code it
covers that `__clusterAdvance` counts 2 goes in `__twoCellPictographs` (`width-fast-path.test.ts` fails otherwise).

If it returns: `apply-pi-tui-width-patch.mjs --check` first, then
`pi-setup/render-repro/`, then hunt for a control char in a single-line string.

## Sub-agent models, local models, and skills

- **`pi-setup/agent-models.json`** is the single home for sub-agent models (`lib/agent-models.ts`). Keep the prompt line forbidding substitution (xAI enforces enum decoding). Missing default creds fall back to pi's default; explicit unknown/unauthed models refuse. `pi-spawn.ts` SIGKILLs a child answering on the wrong provider/model (`modelViolation`; `continueId` resumes keep their saved model). **`"$main"`** follows main only when `/agents models main` is set — never put it in a prompt or schema.
- **Local models (`/local` → `ollama`, `/llama` → `llama.cpp`):** Ollama's OpenAI endpoint ignores `num_ctx` (`contextWindow` must not exceed `ollama ps`); Inkling 2 Mini needs Ollama ≥ 0.40.17; always time out local runs; use `ctx.hasUI` (not `canPrompt`) and `toLocaleString("en-US")`.
- **Skills:** `~/.config/agents/skills/` (source `pi-setup/config-skills/`) + `~/.agents/skills/`. Keep descriptions tight (sent every request). The `skill` tool reads `systemPromptOptions.skills` only. Ports with `c-`, `mat-`, `dm-` prefixes spawn read-only subagents only.

## Update workflow

0. **Update pi with `bash pi-setup/update-pi.sh <ver>`, never `pi update --self`.** Self-update
   repoints `bin/pi` at `dist/bundle/cli.js`, which disables every core patch. It and `install.sh`
   refuse a pi whose stock patched files (listed once, in `pi-core-patches/patches.sh`) differ from
   `base-version`'s.
1. **`bash pi-setup/verify-patches.sh`** — always first.
2. **Grep our own CLI call sites.** An import-level audit cannot see a change in how pi reads the
   arguments `pi-spawn.ts` passes (`--model --thinking --tools --mode --session-id`) or the RPC
   records it uses (`prompt`+`streamingBehavior`, `abort`, `agent_settled`, dialog requests); pi
   0.84's #7327 silently killed every sub-agent that way. When a release touches model resolution,
   tool filtering, CLI arguments or RPC, call one real sub-agent before declaring it clean.
3. **pi core update** → re-derive every core patch in `patches.sh` against the new stock files (never blind-copy;
   see `pi-migrations.md`) + the width patch + each speed patch `update-pi.sh` reports as DRIFT,
   then rebuild (`update-pi.sh` does). The
   `@mariozechner/*` compat aliases will eventually go — then rename imports.
4. **tools extension deps** (`extensions/tools/package.json`) → `npm outdated`
   there; `npm ci` (node_modules is gitignored), then `bun test --parallel` before deploying.
5. **After any pi update, make one real `edit` and `write`**: the wrapper rides
   on pi's `operations` and error strings.

Per-version record: `pi-setup/pi-migrations.md`. Read it before `pi update`.

## What NOT to do

- **Don't edit `/opt/homebrew/lib/node_modules/` directly** — wiped on update.
  Edit in `pi-setup/`, deploy with `install.sh`.
- **Don't run `install.sh` without checking what changed** — it overwrites live tweaks (after
  backing them up). `--dry-run` prints every write first.

## Where the detail lives

- `pi-setup/2026-10-03-cache-playbook.md` — the Max-plan cache drain: measurement, root
  cause, fix, every wrong turn. **Read before touching anything that shapes the prompt.**
- `pi-setup/2026-06-15-anthropic-login-analysis.md` — `/login anthropic` vs Claude Code OAuth
- `pi-setup/pi-migrations.md` — per-update record. **Read before `pi update`.**
- `git log -p AGENTS.md` — everything ever cut from this file
- `git log --diff-filter=D --name-only -- pi-setup/` — deleted incident write-ups

## Security update note (2026-12-18)

Note from an external agent running from the parent workspace (`Documents/Code stuff`) performing a Mac-wide Nov–Dec 2026 security patch pass:

- `pi-setup/searchd/Cargo.lock`: bumped `serde_json` `1.0.154` → `1.0.157` (fixes Dec 2026 RustSec advisories `RUSTSEC-2026-0649`, `RUSTSEC-2026-0650`, and `RUSTSEC-2026-0659`).
- Verified locally on `rustc 1.100.0`: `cargo check --locked` passed in `pi-setup/searchd` with 0 errors.
- Note: Mac-wide toolchain updates were also applied (`nvm` Node `22.24.0`, Homebrew Node `26.15.1`, Go `1.27.5`, Python `3.14.11`, OpenSSL `3.5.10`/`4.1.1`). Changes left uncommitted for review.
