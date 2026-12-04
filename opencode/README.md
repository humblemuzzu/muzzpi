# muzzpi · opencode

Makes [OpenCode](https://opencode.ai) read every public web page through
[crawlapi](https://crawlapi.dev)'s hosted MCP server, and turns its own
`webfetch` off so it cannot drift back to it.

## Install

Needs `python3` and OpenCode 2 (its `mcp.servers`, `permissions` and `policies`
format; checked on 2.4.3).

```bash
bash muzzpi/opencode/install.sh     # or ./install.sh opencode inside the repo
opencode mcp auth crawlapi          # sign in once, in the browser
opencode mcp list                   # crawlapi should say connected
```

A [crawlapi](https://app.crawlapi.dev) account with credits is needed: each
page costs 1 credit, failures cost nothing. Sign-in is OAuth, so no key sits in
a file; OpenCode keeps the token in its own credential store.

The script merges into `~/.config/opencode/opencode.json` (or `opencode.jsonc`
when that is the only one), keeps everything else in it, backs it up as
`opencode.json.bak-<date>`, and is safe to run again.

## What it changes

| Entry | Value | What you get |
|---|---|---|
| `mcp.servers.crawlapi` | `{"type": "remote", "url": "https://mcp.crawlapi.dev/mcp", "codemode": false}` | `crawlapi_scrape`, `crawlapi_site` and `crawlapi_account` on the model's own tool list, not behind Code Mode |
| `permissions` | `{"action": "webfetch", "resource": "*", "effect": "deny"}` | `webfetch` leaves the tool list |
| `policies` | `{"action": "tool.use", "resource": "webfetch:*", "effect": "deny"}` | the built-in `explore` agent allows `webfetch` after your rules; a policy is the only deny it cannot lift |
| `instructions` | `~/.config/opencode/web-reading.md` | the rule: which crawlapi tool for which job, what each failure means, and that `curl` stays for localhost, JSON APIs, headers and downloads |

The rule goes in `instructions` rather than a global `AGENTS.md` on purpose:
without `~/.config/opencode/AGENTS.md`, OpenCode reads `~/.claude/CLAUDE.md`,
and creating that file would silently stop it.

`crawlapi_scrape` reads one page or document (PDF, Office, EPUB, CSV, JSON,
feeds, X posts with their replies, YouTube videos) as markdown or structured
JSON; long pages come in 48 KB windows that continue with `offset`, which fits
OpenCode's 50 KiB tool output limit. `crawlapi_site` crawls one host within the
page and credit limits it is given. `websearch` still finds pages.

## Undo

Delete the four entries above from `opencode.json` and delete
`~/.config/opencode/web-reading.md`; `opencode mcp logout crawlapi` removes the
stored sign-in.
