# agy-acp — Safe-mode Google Antigravity ACP provider for Pi

Brings Google Antigravity models (`antigravity/gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-4-hydrogen`, Orchestrator variants, `claude-opus-5-5`, and `claude-sonnet-5-5`) into Pi through the official, unmodified `agy acp` binary using Option B safe mode: Pi's tools are exposed over a per-session loopback HTTP MCP server, and Pi's harness instructions are appended through Google's official `_meta.antigravity.systemPrompt.append` hook.

Initial implementation and performance pass: commit `d2399cc`. Current baseline verified against `agy` CLI `1.6.4` and `@earendil-works/pi-coding-agent` `1.11.0`.

---

## Architecture (Option B · Safe Mode)

```
Pi agent loop
  │  streamSimple(model, context, options)
  ▼
extensions/agy-acp/session.ts (AgyAcpManager)
  ├── stdio JSON-RPC 2.0 ──▶ unmodified `agy acp --disable-telemetry`
  │                            ├── Google auth & session storage owned by `agy`
  │                            ├── `_meta.antigravity.systemPrompt.append` (Pi harness prompt + rules)
  │                            └── MCP client ──▶ http://127.0.0.1:<ephemeral>/mcp/<routeId>
  │                                                 (per-session Bearer token, PiMcpBridge)
  └── Pi executes tools natively (file locks, undo, guardrails, psst, searchd, subagents)
```

When an Antigravity model invokes a bridged Pi tool on MCP server `"pi"` (or `"pi_<hash>"` after reconnect/fork), `PiMcpBridge` parks the HTTP `tools/call` response, yields a native Pi `toolCall` event to Pi's agent loop, lets Pi execute the tool with all local hooks/guardrails, and resolves the parked MCP call when Pi returns the `toolResult`.

### Module map

| File | Responsibility |
|---|---|
| `protocol.ts` | ACP v1 JSON-RPC types (`AcpSessionOpenParams`, `AcpSessionResumeParams`, `AcpSessionForkParams`, `auth.logout`), config choice flattening, secret redaction |
| `rpc.ts` | Stdio newline-delimited JSON-RPC 2.0 transport (`StringDecoder` UTF-8, O(n) cursor framing, 32 MiB frame guard) |
| `process.ts` | `AcpClient` spawning unmodified `agy acp --disable-telemetry`, child env flags (`AGY_CLI_AUTO_COMPACT_OVERRIDE=75%`), `forkSession`/`resumeSession`/`newSession`, process-group reaper, shared `runAgyCommand` |
| `models.ts` | `SEED_MODELS` (6 Gemini/Orchestrator + 2 Claude 5.5), compaction constants (740k Gemini / 710k Claude Pi warm ceiling under AGY's 75% clamp), `GEMINI_INPUT_LIMITS` & `CLAUDE_INPUT_LIMITS`, `agy models` parser, API-equivalent cost fallbacks, exact thinking-level maps |
| `prompt.ts` | `policy_guardian` fake-429 scrubbing, AGY-duplicate prompt trimming (`extractDeduplicatedPiPrompt`, memoized per `cwd`, strips `<model>`), Option B tool map, AGY brain overrides, conditional harness rules, ephemeral no-tool prompt, steer & detached-result formatting, prefix hashing |
| `harness-rules.ts` | Pi harness reply-format and answer-placement rules used only when `~/.gemini/config/rules/*` is not installed (mirrors `agy/rules/response-format.md` and `agy/rules/where-answers-go.md`) |
| `mcp-bridge.ts` | Loopback `127.0.0.1` Streamable HTTP MCP server, per-session routes & Bearer auth, `agy 1.6.4` schema sanitizer, always-open vs lazy tool split, `readOnlyHint` tagging, `tools/list` preload readiness gate (`waitForToolsListed` with `AbortSignal`), deferred SSE keepalives, 120 s escalation + `pi_poll_tool` |
| `quota.ts` | `AgyQuotaTracker` running official `agy usage --json` (5 m TTL cache, 3 m post-turn cooldown) parsing Gemini (`gemini-5h`, `gemini-weekly`) and 3p (`3p-5h`, `3p-weekly`) buckets + model-aware HUD label |
| `keep-alive.ts` | `AgyKeepAlive` background-wait cache warmer (empirical model intervals, 70% ski-rental budget accounting for AGY's ~2.4k uncached floor, late-deadline skip, cold-miss abandon, `PI_AGY_KEEPALIVE=0` off switch) |
| `session.ts` | `AgyAcpManager` park-and-yield loop, sliding 8/24 ms parallel tool coalescing, background pre-warm, `session/resume`, per-turn `session/fork` (with atomic `lastMessageId` commits), race-free `pingSession`, warm-cache `compactSession`, model-switch continuity, mid-turn steers, ephemeral call isolation, reset-safe `turnUsage` deltas, quota/unavailable-model refusal normalization |
| `index.ts` | Registers `antigravity` provider, `/agy` command, model-aware editor HUD quota label (with stale-label cleanup), branch-scoped binding persistence, cross-branch divergence detection (`hasDivergedAcpSession`), warm-cache `session_before_compact` hook, `session_start` / `model_select` / `agent_end` / `session_tree` / `session_compact` / `session_shutdown` hooks |
| `agy-acp.test.ts` | Unit + fake-ACP subprocess E2E tests (run `bun test` in this directory for live count) |

---

## Terms of Service & Safe-Mode Boundaries

Google Antigravity Additional Terms of Service Section 6 (`https://antigravity.google/terms`) and FAQ (`https://antigravity.google/docs/faq/`) draw a sharp line:

- **Permitted:** Running the unmodified `agy` binary through supported interfaces — ACP (`agy acp`), headless CLI (`agy -p`), calling it as a tool/subagent, and configuring it via supported customization/extension mechanisms (custom agents, MCP servers, skills, rules, hooks, plugins, and `_meta.antigravity.systemPrompt.append`).
- **Prohibited (Section 6a–c):** Reading/extracting Antigravity OAuth tokens outside the official runtime, modifying/bypassing the runtime, **repurposing the harness as a raw model proxy for an external agent loop**, or sharing/pooling accounts. Enforcement suspends Antigravity access (`403`, separate from the broader Google Account) with a one-time appeal form.
- **Telemetry invariant (`--disable-telemetry`):** `process.ts` always launches `agy acp --disable-telemetry` with `ANTIGRAVITY_SENTRY_SAMPLE_RATE=0` and `CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1`. Section 5 notes that certain third-party models (naming Anthropic Fable 5 and 5.1 under consumer Antigravity) require telemetry enabled with 30-day safety retention; live testing on `agy 1.6.2` confirmed `claude-sonnet-5-5` runs cleanly with `--disable-telemetry` on Google AI Ultra. Telemetry is never turned on automatically.

### Deliberate non-goals (never add these)

1. **No OAuth token reading, copying, or direct `cloudcode-pa` calls.** Authentication stays 100% inside `agy`.
2. **No `--agent` with `excludeDefaultComponents: true` + `tools: []`.** Although `excludeDefaultComponents` is an official custom-agent frontmatter property for specialized Antigravity subagents, combining it with `tools: []` to hollow out AGY inside an external agent loop closely resembles a raw model proxy and has been associated with community 403 suspensions.
3. **No `--gemini-dir` fake-home isolation.**
4. **No `--include-default-customizations=false`.** Live testing against `agy 1.6.0` showed it saves only ~21 tokens because AGY's built-in skills are already lazy.
5. **No multi-account rotation or pooling.**

---

## Models, Efforts, Pricing & Limits

All 8 models exposed by live `agy 1.6.4` are seeded in `models.ts`, listed in `pi-setup/model-scopes.json` (`antigravity` Tab scope), and aligned in `pi-setup/settings.json`:

| Model ID | Efforts | Context / Max Out | Pi Compact Ceiling (Reserve) | API-Equivalent Cost ($/1M in / out / cacheRead / cacheWrite) |
|---|---|---:|---:|---|
| `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` | 1,048,576 / 65,536 | 740,000 (308,576) | 3.00 / 15.00 / 0.15 / 0 |
| `gemini-4-carbon` | `low`, `medium`, `high` | 1,048,576 / 65,536 | 740,000 (308,576) | 4.00 / 20.00 / 0.20 / 0 |
| `gemini-helium` | `low`, `medium`, `high`, `xhigh` | 1,048,576 / 65,536 | 740,000 (308,576) | 1.50 / 7.50 / 0.075 / 0 |
| `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` | 1,048,576 / 65,536 | 740,000 (308,576) | 1.50 / 7.50 / 0.075 / 0 |
| `gemini-pro-orchestrator-neon` | none | 1,048,576 / 65,536 | 740,000 (308,576) | 3.00 / 15.00 / 0.15 / 0 |
| `gemini-pro-orchestrator` | none | 1,048,576 / 65,536 | 740,000 (308,576) | 4.00 / 20.00 / 0.20 / 0 |
| `claude-opus-5-5` | `low`, `medium`, `high` | 1,000,000 / 128,000 | 710,000 (290,000) | 4.00 / 20.00 / 0.20 / 5.00 |
| `claude-sonnet-5-5` | `low`, `medium`, `high` | 1,000,000 / 128,000 | 710,000 (290,000) | 2.00 / 10.00 / 0.10 / 2.50 |

- **Live catalog sync:** On `session_start` (and `/agy models`), `resolveModelCost` reads live rates from Pi's `google` / `anthropic` catalog first and falls back to the table above if absent.
- **Input limits:** Gemini models carry `GEMINI_INPUT_LIMITS` (100 MiB request / 3,600 images, matching Pi's `google-ai-ultra` catalog; `agy 1.6.2` enforces a 64 MiB personal-account encoded-media cap). Claude 5.5 models carry `CLAUDE_INPUT_LIMITS` (32 MiB request / 600 images, matching Pi's `anthropic` catalog) even before `session_start`.

---

## Live-Probed `agy 1.6.4` ACP Contract

Verified directly against `agy 1.6.4`:

- **Protocol:** ACP `protocolVersion: 1`, stdio JSON-RPC 2.0.
- **Capabilities:** `mcpCapabilities.http: true`, `promptCapabilities.{image,audio,embeddedContext}: true`, `sessionCapabilities.{resume,close,load,list,fork,additionalDirectories}`, `auth.logout`, `_meta.antigravity.{tier,systemPrompt.append,autoReview,turnUsage}` (`agy 1.6.2` also mirrors `load_session`, `session_capabilities`, and `mcp_capabilities`).
- **Session config options (`session/set_config_option`):**
  - `model`: bare slugs (no effort suffix).
  - `thought_level`: `["low", "medium", "high", "xhigh"]` on Neon, Helium and Hydrogen (default `high`); `["low", "medium", "high"]` on Carbon (default `high`) and Claude Opus/Sonnet 5.5 (default `medium`); empty on Orchestrator variants.
  - `mode`: `default`, `accept-edits`, `auto`, `plan`.
- **Per-turn `session/fork`:** `agent_message_chunk` and `agent_thought_chunk` carry step-keyed `messageId` values (e.g. `"step-4"`). Live probing verified `session/fork` works immediately after `session/close`, honors `_meta.jetbrains.air.fork: { messageId }` to branch right after that turn (rejecting unknown IDs with `-32602`), preloads `tools/list` on the new MCP route before returning (~10 ms total), and supports immediate `session/set_config_option` model switching on the forked session.
- **Restart `session/resume`:** Live probing across fresh `agy acp` processes verified `session/resume` runs `server/discover`, `initialize`, `notifications/initialized`, and `tools/list` on the fresh loopback MCP route synchronously before returning.
- **Zero-quota `/usage`:** Advertised in `available_commands_update` (18 commands); returns session context and both Gemini + `3p` quota in Markdown without calling a model. HUD polling continues to use `agy usage --json` for clean structured JSON without touching an active session.
- **Thinking-level cycling:** `buildThinkingLevelMap` sets unsupported levels (`off`, `minimal`, `max`, plus `xhigh` on Carbon/Claude) to `null` so Pi's `Shift+Tab` cycles only through real supported levels with no duplicates. Switching thinking mid-session works on the warm session; Google's backend hashes thinking config into its KV cache key, so a thinking switch pays one cache-rebuild turn before resuming ~95% cache hits.
- **Usage, cache & cost semantics (aligned with Pi's native Gemini provider):**
  - `session/update` (`usage_update.used`) reports **single-step context occupancy** — mapped to Pi's `output.usage.totalTokens` so Pi's context bar and compaction check stay accurate across multi-step tool turns.
  - `session/update` (`usage_update._meta.antigravity.turnUsage`) is cumulative within a single `session/prompt` and resets to 0 on the next `session/prompt`; `outputTokens` already includes `thoughtTokens`. `subtractTurnUsage` emits exact per-step deltas on every `toolUse` and final `stop` message, resetting cleanly to the new baseline if backend compaction drops the counter.
  - When an older/test server omits `turnUsage`, `session/prompt` `result.usage` is scaled proportionally to `lastContextUsed` so overflow checks stay accurate without wiping `input` to `0`.
  - `calculateCost(model, output.usage)` writes Pi-format API-equivalent costs on every assistant message. `extensions/stats/sources/pi.ts` skips `provider: "antigravity"` because `extensions/stats/sources/antigravity.ts` reads AGY's SQLite database directly (zero double counting).
- **MCP behavior (`agy 1.6.0–1.6.4`):** Sends `User-Agent: antigravity-client/<version>`, preloads `tools/list` during `session/new`, `session/resume`, and `session/fork`, sorts enabled MCP tools deterministically, auto-approves MCP tools with `readOnlyHint: true` and `destructiveHint: false` in Auto mode, evicts skill/workflow/subagent summaries before MCP tools under the 20k customization budget, disables individual uncomposed object tools whose `required` names a missing/null property (sanitized in `mcp-bridge.ts`), dispatches HTTP MCP tool calls sequentially (~35–40 ms between calls, making Pi's `codemode` batching essential), and hashes duplicate server names to `pi_<8hex>` on reconnect/fork.

---

## Compaction Ceiling & Warm-Cache Compaction (740k Pi / 75% AGY Cap)

Live session forensics (Dec 22–24) and upstream issues #1953 and #2565 confirmed two upstream limits: `agy` silently clamps `AGY_CLI_AUTO_COMPACT_OVERRIDE` at **75%** (`786,432` on Gemini 1M / `750,000` on Claude 5.5), and AGY's own compaction above ~774k truncates the prefix and hits **0% prompt cache** (burning ~786k uncached input tokens per compaction).

1. **`process.ts` (`buildAgyChildEnv`):** Sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=75%` (if unset) alongside `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `ANTIGRAVITY_SENTRY_SAMPLE_RATE=0`, `CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1`, `AGY_CLI_DISABLE_LATEX=1`, `AGY_CLI_GRAPHICS=off`, `AGY_CLI_OSC94=off`, and loopback `NO_PROXY`/`no_proxy`. Telemetry stays disabled (`--disable-telemetry`).
2. **`pi-setup/settings.json`:** Sets `"reserveTokens": 308576` for all 6 Gemini `antigravity/*` models (`1,048,576 - 308,576 = 740,000`, ~70.6%) and `"reserveTokens": 290000` for both Claude 5.5 `antigravity/*` models (`1,000,000 - 290,000 = 710,000`, 71%). Pi always compacts cleanly before AGY's ~774k 0%-cache cliff and 75% silent clamp.
3. **Warm-cache ACP compaction (`session_before_compact` + `compactSession`):** When Pi triggers auto-compaction (at 740k/710k) or manual `/compact` on an attached, fresh, branch-synced AGY session, `agy-acp` sends Pi's checkpoint summary instruction (`tools/lib/cache-compaction.ts`) directly onto the already-warm `acpSessionId` with tool calls/permissions blocked. Compaction reads ~99% from Google's KV cache (~11× cheaper than AGY's 786k 0%-cache compaction), preserves `readFiles`/`modifiedFiles` and verbatim user requests, detaches/closes the old ACP session (marking `mustFork` at `lastMessageId` if aborted or rejected so a failed checkpoint prompt never leaks), and falls back cleanly to Pi's default compaction whenever the cache is cold, overflow-recovering, or out of sync.
4. **Media cap & MCP output offload:** `agy 1.6.2+` enforces a 64 MiB personal-account Gemini encoded-media cap and middle-truncates MCP tool results over ~10 KB into `.system_generated/steps/<N>/output.txt`; `AGY_BRAIN_OVERRIDES` directs the model to inspect those via Pi's `read` (`read_range`) instead of AGY's native `read_file`.

---

## Prompt, Rules, Scrubbing & Tool Split

### `policy_guardian` fake-429 scrubbing

Two exact strings in Pi's prompt trigger upstream `policy_guardian` fake-429 rejections when placed in system instructions:

- `"running inside pi, a coding agent harness"` → reworded to `"running inside the pi coding agent harness"`
- `"- When asked about: extensions (docs/"` → dropped (that line only; the rest of the Pi `docs` section stays)

### Harness prompt, reply rules, model stability & AGY brain overrides

`extractDeduplicatedPiPrompt` trims Pi's prompt where `agy acp` already owns the same content: H1 preamble sections whose heading exists in `~/.gemini/GEMINI.md`, workspace `AGENTS.md` (memoized per `cwd` and replaced by a one-line pointer), skill entries already listed from AGY's skill directories, and Pi's `<model>` section (because AGY owns model identity and injects native `<USER_SETTINGS_CHANGE>` updates on `session/set_config_option`). `docs`, `rules.amp.md`, `tool_guidelines`, `psst`, `codemode`, `mcp_servers` and Pi's `# Tool use` section are always sent.

`buildOptionBSystemAppend` appends the Pi harness reply-format and answer-placement rules only when their `~/.gemini/config/rules/*.md` files are absent (AGY loads them when installed; the texts stay in sync with `agy/rules/*.md` by test), then an override block (`AGY_BRAIN_OVERRIDES`) that makes the Pi harness own the flow:

- Pi's bridged tools on `"pi"` (or `"pi_<hash>"` after reconnect/fork — covering `mcp_pi_*` tool names, `call_mcp_tool` `ServerName`, `initialize.instructions`, and `STILL RUNNING` / `pi_poll_tool`), never AGY's built-in file, shell, search, web, question, subagent (`invoke_subagent`, `define_subagent`, `manage_subagents`, `manage_task`, `send_message`), planner (`update_steps`, `schedule`, `run_workflow`), or `swarm` tools.
- Skills are read via Pi's `skill` tool (or `pi/read` for skills listed in AGY's `<skills>` block); AGY-only built-in skills (`run-workflow`, `swarm_*`, `conversations`, `agy-customizations`) are ignored.
- Offloaded `.system_generated/steps/*/output.txt` files are read via Pi's `read` (`read_range`); offloaded `media_*` images in `.system_generated/steps/` remain the sole `read_file` exception.
- Temporary scripts go in the project's `.scratch/` directory rather than AGY's brain directory (`~/.gemini/antigravity-cli/brain`), and reports, plans, and research stay in chat. AGY's internal `update_steps` planner notes are suppressed from the reply stream.

AGY still loads its own built-in system prompt and tools (safe mode); the appended harness prompt and override block decide the flow and win where they conflict.

### Always-open vs lazy Pi tools (`mcp-bridge.ts`)

Omitting `_meta.antigravity.eagerMcpServers: ["pi"]` lets AGY honor per-tool `_meta: { "antigravity/alwaysLoad": true }` (sending `eagerMcpServers` forced all tools eager and cost +5,233 tokens).

- **Always open (17 + `pi_poll_tool`):** `bash`, `read`, `codemode`, `grep`, `ask`, `edit`, `find`, `skill`, `write`, `ls`, `chad`, `delegate`, `agents`, `review_code`, `read_web_page`, `web_search`, `commit`, `pi_poll_tool`.
- **Lazy:** `oracle`, `librarian`, `finder`, `undo_edit`, `redo_edit`, `read_session`, `search_sessions`, `screenshot`, `computer`, `create_goal`, `update_goal`, `get_goal` (plus the 7 GitHub tools exposed via `codemode`). All lazy tools remain registered by name and load their schema on demand.
- **Read-only hints (`annotations: { readOnlyHint: true, destructiveHint: false }`):** Tagged on all read-only Pi tools (including `screenshot` and `pi_poll_tool`) so AGY Auto mode approves them cleanly.

---

## Measured Benchmarks (`agy 1.6.0–1.6.2` · Pi `1.10.0–1.11.0`)

### Context token breakdown (large repo with ~57 KB `AGENTS.md`)

| Metric | Initial build | Optimized | Delta |
|---|---:|---:|---:|
| Always-open Pi tools | 37 | 17 (+ `pi_poll_tool`) | -5,233+ tok via lazy split + codemode GitHub |
| Bare `agy acp` baseline (large repo / no `AGENTS.md`) | — | 25,101 / 18,312 | Unmodified AGY base |
| Turn-2 KV cache hit (same thinking) | ~93% | 94.6%–96.3% | ~2.7k–4.9k uncached / turn |

The `d2399cc` dedup measured Turn-1 at 71,145 → 44,981 tokens (appended prompt ~27.3k → ~7.8k). This build uses the same dedup, keeps the Pi `docs` section (about +330 tokens), and strips Pi's duplicate `<model>` tag.

### Latency breakdown

| Layer | Before | After |
|---|---:|---:|
| Loopback MCP `tools/call` round-trip | 0.27 ms | 0.27 ms |
| `hashPrefix` on 500 messages (~750k tok) | 1.76 ms | 1.76 ms |
| `agy acp` spawn + `initialize` | 53 ms | 53 ms |
| Turn-1 `session/new` (+ Pi MCP) | 3,027 ms (cold daemon) | **21 ms** (background pre-warm, 144× faster) |
| Per-turn `session/fork` (+ fresh Pi MCP preload) | — | **~10 ms** (measured live on `agy 1.6.2`) |
| Live Turn-1 + Pi `read` tool end-to-end | ~14.0 s | **9.6 s** (-4.4 s) |
| Per-tool batch coalesce wait | 35 ms | **8 ms** sliding (24 ms max cap for 16-call bursts) |
| Fast SSE tool response | 2 frames (0 ms progress) | **1 frame** (keepalives start at 15 s) |
| Subagent Pi boot with `agy-acp` in `CHILD_EXTENSIONS` | 153 ms | 162 ms (+9 ms, 0 `agy` spawned) |

---

## Reliability Invariants

- **Long-tool survival:** AGY's MCP HTTP client times out around ~180 s. `PiMcpBridge` sends SSE `notifications/progress` every 15 s (after the first 15 s) and escalates at 120 s with `STILL RUNNING` + `callId`; the model waits in 110 s slices via `pi_poll_tool` (30 m hard TTL).
- **Per-session route isolation:** Each session owns `/mcp/<routeId>` with its own timing-safe Bearer token.
- **Mid-turn steers & background agent wakeups:** If a user steer or background `chad`/`delegate`/`bash` wakeup arrives immediately after a `toolResult`, `collectPendingToolTurn` folds the steer text and images into the returning `McpToolResult` so the parked ACP turn continues without losing tool output.
- **Concurrent ephemeral isolation:** No-tool calls (`/compact`, `session-name`) never touch `activeTurns`, automatically deny native permissions/elicitations, and close their ACP session even on early setup errors.
- **Early Pi stops (`terminate: true`):** `agent_end` cancels any still-parked ACP turn immediately (e.g., dismissed `ask` picker or denied `bash` approval).
- **Restart, `/resume`, `/tree`, `/fork` & model-switch continuity:**
  - Each completed turn atomically commits its own `lastMessageId` (never mutated mid-stream, never carried stale from a prior turn, never overwritten by a failed/aborted turn) and appends a branch-scoped `agy-acp-binding` entry (`piSessionId`, `acpSessionId`, `syncedCount`, `prefixHash`, `systemHash`, `toolsSignature`, `lastMessageId`).
  - Reopening an undiverged session calls `session/resume` with a fresh MCP route. Neither `session/resume` nor `session/fork` resends `_meta.antigravity.systemPrompt.append` — live probing proved AGY inherits the saved `session/new` append automatically and stacks a duplicate copy if a modified string is resent on resume or fork.
  - Forking a Pi session (`session_start` `reason: "fork"` or different `piSessionId`), jumping branches (`session_tree`), or reopening a session whose `acpSessionId` advanced on another branch (`hasDivergedAcpSession` across `getEntries()`) calls `session/fork` with `_meta.jetbrains.air.fork: { messageId }` when `lastMessageId` is present (and falls back to end-fork for non-diverged legacy sessions).
  - Cross-provider handoffs (`buildPriorContextHandoff`) include compact tool-call argument previews (capped at 160 chars) so switching into AGY from another provider keeps past commands and file paths clear.
  - Pi's `<model>` section is stripped from `systemPrompt.append` and `systemHash` drift does not tear down live, resumed, or forked sessions, so mid-session model switches and `/tree` + model switches stay on the native ACP session.
- **MCP preload readiness gate:** Before sending Turn 1 on a fresh, resumed, or forked HTTP MCP session, `ensureMcpPreloaded` checks `route.toolsListed` (`waitForToolsListed` with `AbortSignal`, 0 ms on the happy path) and retries once with a fresh session if `preloadMCPServers` silently failed.
- **Parallel tool batching:** Uses an 8 ms sliding debounce capped at 24 ms total wait so single calls stay snappy while `agy 1.6.2`'s up-to-16 parallel tool bursts coalesce into one Pi turn.
- **Background-wait cache keep-alive (`keep-alive.ts` + `session.ts`):** When a main Pi session on Neon, Helium, Hydrogen, or Carbon settles with live background subagents or bash jobs running (`muzzpi:agent-runs`), `AgyKeepAlive` sends a tiny `"ok"` `session/prompt` on the active `acpSessionId` (`10m` interval / `80k` min / `12` max on Neon; `75s` / `100k` / `12` max on Helium; `2.5m` / `100k` / `12` max on Hydrogen). Pings stay invisible in Pi's transcript, leave `lastMessageId` and `/tree` fork points untouched, refresh `lastWarmAt` for warm-cache compaction, auto-deny any native permissions/elicitations, cancel and serialize cleanly if a real prompt arrives mid-ping, emit `muzzpi:cache-ping` (`kept warm N×` in the editor detail row with zero `/stats` double-counting), cap total spend at ≤70% of one rebuild (including AGY's ~2.4k uncached per-turn floor), stop immediately on cold miss or idle session, and disable via `PI_AGY_KEEPALIVE=0`.
- **Model-aware quota HUD:** Prompt box bottom-left shows only Gemini quota (`agy 5h … · wk …`) on Gemini models, swaps cleanly to `agy 3p 5h … · wk …` only when a Claude/GPT model is active, clears any stale label if a bucket is absent, and shows both groups in `/agy` and `/agy quota`.
- **`/goal` error classification:** Confirmed quota and AI-credits refusals (`Usage Limit Reached`, `5-hour usage limit reached`, `third-party quota reached`, `AI credits balance is too low`, `out of prepaid AI credits`, `INSUFFICIENT_G1_CREDITS_BALANCE`) normalize to `"Antigravity quota exceeded: ..."`, and `agy 1.6.3+` account/license unavailable-model refusals normalize to `"Antigravity model unavailable: ..."` so `goal/src/recovery.ts` pauses cleanly instead of retry-looping. Generic `"Resource has been exhausted (e.g. check quota)."` is left unrewritten so transient capacity 429s can retry.

---

## Official Upstream Sources & Upgrade Playbook

### Where to check when Google updates `agy`

- **CLI ACP overview:** `https://antigravity.google/docs/cli/acp/`
- **Full ACP protocol, flags & auth guide:** `https://antigravity.google/docs/ide/extensions/acp/`
- **Antigravity CLI reference (flags, env vars, settings):** `https://antigravity.google/docs/cli/reference/`
- **Custom agents & subagents:** `https://antigravity.google/docs/subagents/`
- **Changelog (watch for ACP/MCP/compaction/model changes):** `https://antigravity.google/docs/changelog/`
- **Terms of Service (Section 6):** `https://antigravity.google/terms`
- **Official FAQ (third-party harness policy):** `https://antigravity.google/docs/faq/`
- **Agent Client Protocol spec:** `https://agentclientprotocol.com`

### Checklist after running `agy update`

1. **Inspect the updated CLI & capabilities (zero quota):**
   ```bash
   agy --version
   agy acp --help
   agy models
   agy usage --json
   ```
2. **Probe live `initialize` & `session/new` capabilities:** Check whether `agentCapabilities._meta.antigravity` added new fields (e.g., native prompt/tool controls, compaction ceilings, new config options, or changed `usage_update` / `turnUsage` schemas).
3. **Check models & thinking levels:** Compare `agy models` and `session/new` `configOptions` against `SEED_MODELS` in `models.ts`, `pi-setup/model-scopes.json`, and `compaction.modelOverrides` in `pi-setup/settings.json`.
4. **Watch for known upstream behaviors:**
   - **MCP tool-result size truncation:** `agy 1.6.2` middle-truncates MCP outputs over ~10 KB and offloads the full body to `.system_generated/steps/<N>/output.txt`; verify head/tail preview and file offload behavior if `agy` changes MCP handling.
   - **Compaction ceiling:** `AGY_CLI_AUTO_COMPACT_OVERRIDE=75%` matches AGY's hard clamp (`786,432` Gemini / `750,000` Claude), while Pi compacts warm at `740,000` / `710,000` to stay safely below GH #2565's ~774k 0%-cache cliff. If Google raises the clamp and fixes #2565, update `GEMINI_COMPACT_RESERVE_TOKENS`, `CLAUDE_COMPACT_RESERVE_TOKENS`, `AGY_AUTO_COMPACT_OVERRIDE`, and `settings.json` `reserveTokens` together.
   - **Section 6 Terms changes:** Re-read `https://antigravity.google/terms` §6 and `https://antigravity.google/docs/faq/` before changing how prompts, tools, or agents are configured.
5. **Run verification and deploy:**
   ```bash
   cd pi-setup/extensions/agy-acp && bun test
   cd pi-setup/extensions/tools && bun test lib/pi-spawn.test.ts model-scopes.test.ts
   cd pi-setup/extensions/stats && bun test pricing.test.ts sources/pi.test.ts
   bash pi-setup/install.sh
   bash pi-setup/verify-patches.sh
   ```
6. **Run one live end-to-end smoke check:**
   ```bash
   pi -p --no-session --mode json "Read pi-setup/pi-core-patches/base-version and reply with only its contents."
   ```
   Confirm `provider: "antigravity"`, `model: "gemini-helium"` (current default), Pi's own `read` tool ran (`pi_acp_1`), zero `policy_guardian` 429s, accurate per-step `usage` and `totalTokens`, and zero stray `agy acp` processes (`pgrep -fl "agy acp"`).
