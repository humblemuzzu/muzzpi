# agy-acp — Safe-mode Google Antigravity ACP provider for Pi

Brings Google Antigravity models (`antigravity/gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, and Orchestrator variants) into Pi through the official, unmodified `agy acp` binary using Option B safe mode: Pi's tools are exposed over a per-session loopback HTTP MCP server, and Pi's deduplicated instructions are appended through Google's official `_meta.antigravity.systemPrompt.append` hook.

Initial implementation and performance pass: commit `d2399cc` (tested against `agy` CLI `1.6.0` and `@earendil-works/pi-coding-agent` `1.10.0`).

---

## Architecture (Option B · Safe Mode)

```
Pi agent loop
  │  streamSimple(model, context, options)
  ▼
extensions/agy-acp/session.ts (AgyAcpManager)
  ├── stdio JSON-RPC 2.0 ──▶ unmodified `agy acp --disable-telemetry`
  │                            ├── Google auth & session storage owned by `agy`
  │                            ├── `_meta.antigravity.systemPrompt.append` (deduplicated Pi prompt)
  │                            └── MCP client ──▶ http://127.0.0.1:<ephemeral>/mcp/<routeId>
  │                                                 (per-session Bearer token, PiMcpBridge)
  └── Pi executes tools natively (file locks, undo, guardrails, psst, searchd, subagents)
```

When Neon invokes a bridged Pi tool on MCP server `"pi"`, `PiMcpBridge` parks the HTTP `tools/call` response, yields a native Pi `toolCall` event to Pi's agent loop, lets Pi execute the tool with all local hooks/guardrails, and resolves the parked MCP call when Pi returns the `toolResult`.

### Module map

| File | Responsibility |
|---|---|
| `protocol.ts` | ACP v1 JSON-RPC types, config choice flattening, secret redaction |
| `rpc.ts` | Stdio newline-delimited JSON-RPC 2.0 transport (`StringDecoder` UTF-8, O(n) cursor framing, 32 MiB frame guard) |
| `process.ts` | `AcpClient` spawning unmodified `agy acp --disable-telemetry`, child env flags, process-group reaper, shared `runAgyCommand` |
| `models.ts` | `SEED_MODELS`, 75% compaction constants (`786,432`), `agy models` parser, exact thinking-level maps |
| `prompt.ts` | `policy_guardian` fake-429 scrubbing, `extractDeduplicatedPiPrompt`, Option B tool map, ephemeral no-tool prompt, steer & detached-result formatting, prefix hashing |
| `mcp-bridge.ts` | Loopback `127.0.0.1` Streamable HTTP MCP server, per-session routes & Bearer auth, always-open vs lazy tool split, deferred SSE keepalives, 120s escalation + `pi_poll_tool` |
| `quota.ts` | `AgyQuotaTracker` running official `agy usage --json` (5m TTL cache, 3m post-turn cooldown) + HUD label formatting |
| `session.ts` | `AgyAcpManager` park-and-yield loop, 8 ms parallel tool coalescing, background pre-warm, `session/resume`, mid-turn steers, ephemeral call isolation, quota refusal normalization |
| `index.ts` | Registers `antigravity` provider, `/agy` command, editor HUD quota label, branch-scoped binding persistence, `agent_end` / `session_tree` / `session_compact` / `session_shutdown` hooks |
| `agy-acp.test.ts` | 22 unit + fake-ACP subprocess E2E tests (139 assertions) |

---

## Terms of Service & Safe-Mode Boundaries

Google Antigravity Additional Terms of Service Section 6 (`https://antigravity.google/terms`) and FAQ (`https://antigravity.google/docs/faq/`) draw a sharp line:

- **Permitted:** Running the unmodified `agy` binary through supported interfaces — ACP (`agy acp`), headless CLI (`agy -p`), calling it as a tool/subagent, and configuring it via supported customization/extension mechanisms (custom agents, MCP servers, skills, rules, hooks, plugins, and `_meta.antigravity.systemPrompt.append`).
- **Prohibited (Section 6a–c):** Reading/extracting Antigravity OAuth tokens outside the official runtime, modifying/bypassing the runtime, **repurposing the harness as a raw model proxy for an external agent loop**, or sharing/pooling accounts. Enforcement suspends Antigravity access (`403`, separate from the broader Google Account) with a one-time appeal form.

### Deliberate non-goals (never add these)

1. **No OAuth token reading, copying, or direct `cloudcode-pa` calls.** Authentication stays 100% inside `agy`.
2. **No `--agent` with `excludeDefaultComponents: true` + `tools: []`.** Although `excludeDefaultComponents` is an official custom-agent frontmatter property for specialized Antigravity subagents, combining it with `tools: []` to hollow out AGY inside an external agent loop closely resembles a raw model proxy and has been associated with community 403 suspensions.
3. **No `--gemini-dir` fake-home isolation.**
4. **No `--include-default-customizations=false`.** Live testing against `agy 1.6.0` showed it saves only ~21 tokens because AGY's built-in skills are already lazy.
5. **No multi-account rotation or pooling.**

---

## Live-Probed `agy 1.6.0` ACP Contract

Verified directly against `agy 1.6.0`:

- **Protocol:** ACP `protocolVersion: 1`, stdio JSON-RPC 2.0.
- **Capabilities:** `mcpCapabilities.http: true`, `promptCapabilities.{image,audio,embeddedContext}: true`, `sessionCapabilities.{resume,close,load,list,fork,additionalDirectories}`, `_meta.antigravity.{tier,systemPrompt.append,autoReview,turnUsage}`.
- **Session config options (`session/set_config_option`):**
  - `model`: `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator` (bare slugs, no effort suffix).
  - `thought_level`: `["low", "medium", "high", "xhigh"]` on Neon and Hydrogen; `["low", "medium", "high"]` on Carbon; empty on Orchestrator variants.
  - `mode`: `default`, `accept-edits`, `auto`, `plan`.
- **Thinking-level cycling:** `buildThinkingLevelMap` sets unsupported levels (`off`, `minimal`, `max`) to `null` so Pi's `Shift+Tab` cycles only through real supported levels with no duplicates. Switching thinking mid-session works on the warm session; Google's backend hashes thinking config into its KV cache key, so a thinking switch pays one cache-rebuild turn before resuming ~95% cache hits.
- **Usage telemetry semantics:**
  - `session/update` (`usage_update.used`) reports **single-step context occupancy** — mapped to Pi's `output.usage.totalTokens` so Pi's context bar and compaction check stay accurate across multi-step tool turns.
  - `session/prompt` `result.usage.inputTokens` is already **uncached** input tokens (cumulative across steps of the turn), `cachedReadTokens` is cached input, and `outputTokens` includes `thoughtTokens`.
  - Pi-side per-token cost stays `0` because Antigravity uses subscription quota and `extensions/stats/` already reads AGY's SQLite database directly (avoiding double counting).

---

## Compaction Ceiling (75% · 786,432 Tokens)

By default Google's server compacts around 512k tokens; `agy`'s hard maximum is **75%** of Gemini's `1,048,576`-token window (**`786,432` tokens** — higher overrides like `970000` are clamped back to `786,432` by `agy`).

Both sides are pinned to that exact ceiling:

1. **`process.ts` (`buildAgyChildEnv`):** Sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=75%` (if unset) alongside `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `ANTIGRAVITY_SENTRY_SAMPLE_RATE=0`, `CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1`, `AGY_CLI_DISABLE_LATEX=1`, `AGY_CLI_GRAPHICS=off`, `AGY_CLI_OSC94=off`, and loopback `NO_PROXY`/`no_proxy`.
2. **`pi-setup/settings.json`:** Sets `"reserveTokens": 262144` (`1,048,576 - 786,432`) in `compaction.modelOverrides` for all 5 `antigravity/*` models.
3. **No double compaction:** If AGY compacts mid-turn on the backend, its lower `usage_update.used` overwrites `lastContextUsed`, keeping Pi below threshold. When Pi triggers `/compact`, the summarization call has zero tools (`isEphemeral = true`), runs in an isolated no-tool ACP session (`"Do not call any tools. Reply with plain text only."`), and `session_compact` resets the warm binding so the next turn starts cleanly from the summary.

---

## Prompt Deduplication, Scrubbing & Tool Split

### `policy_guardian` fake-429 scrubbing

Two exact strings in Pi's prompt trigger upstream `policy_guardian` fake-429 rejections when placed in system instructions:

- `"running inside pi, a coding agent harness"` → reworded to `"running inside the pi coding agent harness"`
- `"- When asked about: extensions (docs/"` → dropped (the `docs` section is also omitted on `agy-acp`)

### Prompt deduplication (`extractDeduplicatedPiPrompt`)

Because `agy acp` already loads `~/.gemini/GEMINI.md`, `~/.gemini/config/rules/*`, `~/.gemini/skills/*`, and workspace `AGENTS.md`, sending Pi's full rendered system prompt duplicated ~19.4k tokens. `extractDeduplicatedPiPrompt` inspects Pi's structured `system.sections` (memoizing AGY's headings/skills once per process so the prompt prefix stays byte-stable for KV caching):

- Strips H1 sections from `preamble` whose heading already exists in `~/.gemini/GEMINI.md` (always keeping `# Coding agent`, `# Tool use` / sub-agent models, and `# AGENTS.md` / `pi Notes`).
- Drops `project_context` when `AGENTS.md` exists (and `CLAUDE.md` does not), replacing it with a one-line pointer to read `AGENTS.md` via `pi/read` if truncated.
- Drops `docs` (Pi CLI internal docs index).
- Filters overlapping skill entries already present in AGY's skill directories while keeping all Pi-only skills intact.
- Keeps 100% of `rules.amp.md`, `tool_guidelines`, `psst`, `codemode`, `mcp_servers`, and the 1-to-1 Pi-over-AGY tool map.

### Always-open vs lazy Pi tools (`mcp-bridge.ts`)

Omitting `_meta.antigravity.eagerMcpServers: ["pi"]` lets AGY honor per-tool `_meta: { "antigravity/alwaysLoad": true }` (sending `eagerMcpServers` forced all 37 tools eager and cost +5,233 tokens).

- **Always open (22 + `mpl_render` + `pi_poll_tool`):** `bash`, `read`, `codemode`, `grep`, `ask`, `edit`, `find`, `skill`, `write`, `ls`, `chad`, `delegate`, `agents`, `read_web_page`, `web_search`, `read_session`, `search_sessions`, `computer`, `commit`, `screenshot`, `mpl_render`, `undo_edit`, `redo_edit`, `pi_poll_tool`.
- **Lazy (15):** `review_code`, `oracle`, `librarian`, `finder`, `x_search`, `create_goal`, `update_goal`, `get_goal`, `commit_search`, `search_github`, `list_repositories`, `glob_github`, `diff`, `read_github`, `list_directory_github`. All 15 remain registered by name and load their schema on demand.

---

## Measured Benchmarks (`agy 1.6.0` · Pi `1.10.0`)

### Context token breakdown (large repo with ~57 KB `AGENTS.md`)

| Metric | Initial build | Optimized (`d2399cc`) | Delta |
|---|---:|---:|---:|
| Turn-1 total prompt tokens | 71,145 | 44,981 | -26,164 (-36.8%) |
| Pi appended prompt size | ~27.3k | ~7.8k | -19.4k (-71%) |
| Always-open Pi tools | 37 | 22 (+ poll) | -5,233 tok via lazy 15 |
| Bare `agy acp` baseline (large repo / no `AGENTS.md`) | — | 25,101 / 18,312 | Unmodified AGY base |
| Turn-2 KV cache hit (same thinking) | ~93% | 94.6%–96.3% | ~2.7k–4.9k uncached / turn |

In a typical repo with a small `AGENTS.md`, Turn-1 lands around **38k–40k tokens** (~5% of the 786k ceiling).

### Latency breakdown

| Layer | Before | After |
|---|---:|---:|
| Loopback MCP `tools/call` round-trip | 0.27 ms | 0.27 ms |
| `hashPrefix` on 500 messages (~750k tok) | 1.76 ms | 1.76 ms |
| `agy acp` spawn + `initialize` | 53 ms | 53 ms |
| Turn-1 `session/new` (+ Pi MCP) | 3,027 ms (cold daemon) | **21 ms** (background pre-warm, 144× faster) |
| Live Turn-1 + Pi `read` tool end-to-end | ~14.0 s | **9.6 s** (-4.4 s) |
| Per-tool batch coalesce wait | 35 ms | **8 ms** |
| Fast SSE tool response | 2 frames (0 ms progress) | **1 frame** (keepalives start at 15 s) |
| Subagent Pi boot with `agy-acp` in `CHILD_EXTENSIONS` | 153 ms | 162 ms (+9 ms, 0 `agy` spawned) |

---

## Reliability Invariants

- **Long-tool survival:** AGY's MCP HTTP client times out around ~180 s. `PiMcpBridge` sends SSE `notifications/progress` every 15 s (after the first 15 s) and escalates at 120 s with `STILL RUNNING` + `callId`; Neon waits in 110 s slices via `pi_poll_tool` (30 m hard TTL).
- **Per-session route isolation:** Each session owns `/mcp/<routeId>` with its own timing-safe Bearer token.
- **Mid-turn steers & background agent wakeups:** If a user steer or background `chad`/`delegate`/`bash` wakeup arrives immediately after a `toolResult`, `collectPendingToolTurn` folds the steer text and images into the returning `McpToolResult` so the parked ACP turn continues without losing tool output.
- **Concurrent ephemeral isolation:** No-tool calls (`/compact`, `session-name`, `/ysk`) never touch `activeTurns`, automatically deny native permissions/elicitations, and close their ACP session even on early setup errors.
- **Early Pi stops (`terminate: true`):** `agent_end` cancels any still-parked ACP turn immediately (e.g., dismissed `ask` picker or denied `bash` approval).
- **Restart & `/resume` continuity:** Each completed turn appends a branch-scoped `agy-acp-binding` entry (`piSessionId`, `acpSessionId`, `syncedCount`, `prefixHash`, `systemHash`, `toolsSignature`). Reopening the same session restores and calls `session/resume` with a fresh MCP route; forks have a different `piSessionId` and start clean; prefix mismatches or pruned AGY sessions fall back cleanly to `session/new` + 120k-char handoff.
- **`/goal` error classification:** Quota/limit refusals normalize to `"Antigravity quota exceeded: ..."` so `goal/src/recovery.ts` pauses cleanly as a non-retryable provider limit instead of retry-looping.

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
2. **Probe live `initialize` & `session/new` capabilities:** Check whether `agentCapabilities._meta.antigravity` added new fields (e.g., native prompt/tool controls, higher compaction ceilings, new config options, or changed `usage_update` / `turnUsage` schemas).
3. **Check models & thinking levels:** Compare `agy models` and `session/new` `configOptions` against `SEED_MODELS` in `models.ts`, `pi-setup/model-scopes.json`, and `compaction.modelOverrides` in `pi-setup/settings.json`.
4. **Watch for known upstream behaviors:**
   - **MCP tool-result size truncation:** Monitor whether newer `agy` versions truncate large MCP tool results (some `1.5.x` builds replaced results over ~10 KB with an unreadable link; verify with a >16 KB `read` result if behavior regresses).
   - **Compaction ceiling:** Check `/context` in `agy` if Google raises the 75% (`786,432`) cap, and update `GEMINI_COMPACT_CEILING`, `AGY_AUTO_COMPACT_OVERRIDE`, and `settings.json` `reserveTokens` together.
   - **Section 6 Terms changes:** Re-read `https://antigravity.google/terms` §6 and `https://antigravity.google/docs/faq/` before changing how prompts, tools, or agents are configured.
5. **Run verification before deploying:**
   ```bash
   cd pi-setup/extensions/agy-acp && bun test
   cd pi-setup/extensions/tools && bun test lib/pi-spawn.test.ts model-scopes.test.ts
   bash pi-setup/install.sh
   bash pi-setup/verify-patches.sh
   ```
6. **Run one live end-to-end smoke check:**
   ```bash
   pi -p --no-session --mode json "Read pi-setup/pi-core-patches/base-version and reply with only its contents."
   ```
   Confirm `provider: "antigravity"`, `model: "gemini-4-neon"`, Pi's own `read` tool ran (`pi_acp_1`), zero `policy_guardian` 429s, accurate `totalTokens`, and zero stray `agy acp` processes (`pgrep -fl "agy acp"`).
