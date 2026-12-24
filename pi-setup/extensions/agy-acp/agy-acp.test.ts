import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { normalizeContext, type AssistantMessage, type Model, type Tool } from "@earendil-works/pi-ai";
import { agyWarmCompactionBlocker, hasDivergedAcpSession } from "./index";
import {
	AGY_KEEPALIVE_PROMPT,
	AgyKeepAlive,
	agyKeepAlivePolicy,
	agyPingBudget,
	isAgyKeepAliveDisabled,
	type AgyPingResult,
} from "./keep-alive";
import { ALWAYS_LOAD_PI_TOOLS, MCP_BRIDGE_NAME, POLL_TOOL_NAME, PiMcpBridge, toJsonSchema } from "./mcp-bridge";
import {
	AGY_API_ID,
	AGY_CLAUDE_HARD_COMPACT_CEILING,
	AGY_GEMINI_HARD_COMPACT_CEILING,
	AGY_PROVIDER_ID,
	CLAUDE_COMPACT_CEILING,
	CLAUDE_COMPACT_RESERVE_TOKENS,
	CLAUDE_CONTEXT_WINDOW,
	CLAUDE_INPUT_LIMITS,
	CLAUDE_MAX_TOKENS,
	GEMINI_COMPACT_CEILING,
	GEMINI_COMPACT_RESERVE_TOKENS,
	GEMINI_CONTEXT_WINDOW,
	GEMINI_INPUT_LIMITS,
	SEED_MODELS,
	agyHardCompactCeiling,
	buildThinkingLevelMap,
	mapThinkingLevelToAcp,
	parseAgyModelsOutput,
	resolveModelCost,
	toProviderModels,
} from "./models";
import { AGY_AUTO_COMPACT_OVERRIDE, AcpClient, buildAgyChildEnv } from "./process";
import { ANSWER_PLACEMENT_RULE, REPLY_FORMAT_RULE } from "./harness-rules";
import {
	AGY_BRAIN_OVERRIDES,
	buildEphemeralSystemAppend,
	buildOptionBSystemAppend,
	buildPriorContextHandoff,
	extractDeduplicatedPiPrompt,
	filterDuplicateSkills,
	neutralizeSlashCommand,
	scrubPolicyTriggers,
	stripDuplicatePreambleSections,
} from "./prompt";
import { flattenConfigChoices, redactSecrets } from "./protocol";
import { formatQuotaHudLabel, formatQuotaReport, parseAgyUsageJson } from "./quota";
import { AcpRpc, AcpRpcError } from "./rpc";
import {
	AgyAcpManager,
	applyAcpUsage,
	extractTurnUsage,
	formatAgyNativeToolNote,
	isInternalPiMcpCall,
	subtractTurnUsage,
} from "./session";

const TEST_MODEL: Model<any> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon (AGY ACP)",
	api: AGY_API_ID,
	provider: AGY_PROVIDER_ID,
	baseUrl: "acp://agy",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: GEMINI_CONTEXT_WINDOW,
	maxTokens: 65_536,
};

const SAMPLE_TOOLS: Tool[] = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as any,
	},
	{
		name: "codemode",
		description: "Run batched JS",
		parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } as any,
	},
];

describe("protocol & models", () => {
	test("compaction constants match 740k Gemini / 710k Claude Pi ceiling and 75% AGY cap", () => {
		expect(GEMINI_CONTEXT_WINDOW).toBe(1_048_576);
		expect(GEMINI_COMPACT_RESERVE_TOKENS).toBe(308_576);
		expect(GEMINI_COMPACT_CEILING).toBe(740_000);
		expect(AGY_GEMINI_HARD_COMPACT_CEILING).toBe(786_432);
		expect(CLAUDE_CONTEXT_WINDOW).toBe(1_000_000);
		expect(CLAUDE_MAX_TOKENS).toBe(128_000);
		expect(CLAUDE_COMPACT_RESERVE_TOKENS).toBe(290_000);
		expect(CLAUDE_COMPACT_CEILING).toBe(710_000);
		expect(AGY_CLAUDE_HARD_COMPACT_CEILING).toBe(750_000);
		expect(agyHardCompactCeiling("gemini-4-neon")).toBe(786_432);
		expect(agyHardCompactCeiling("claude-sonnet-5-5")).toBe(750_000);
		expect(AGY_AUTO_COMPACT_OVERRIDE).toBe("75%");

		const models = toProviderModels(SEED_MODELS);
		const sonnet = models.find((m) => m.id === "claude-sonnet-5-5") as any;
		expect(sonnet?.inputLimits).toEqual(CLAUDE_INPUT_LIMITS);
	});

	test("buildAgyChildEnv sets 75% auto-compact default, telemetry/TUI flags off, and loopback NO_PROXY", () => {
		const env = buildAgyChildEnv({ PATH: "/usr/bin" });
		expect(env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("75%");
		expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
		expect(env.ANTIGRAVITY_SENTRY_SAMPLE_RATE).toBe("0");
		expect(env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS).toBe("1");
		expect(env.AGY_CLI_DISABLE_LATEX).toBe("1");
		expect(env.AGY_CLI_GRAPHICS).toBe("off");
		expect(env.AGY_CLI_OSC94).toBe("off");
		expect(env.NO_PROXY).toContain("127.0.0.1");
		expect(env.NO_PROXY).toContain("localhost");

		const preserved = buildAgyChildEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "50%", NO_PROXY: "corp.local" });
		expect(preserved.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("50%");
		expect(preserved.NO_PROXY).toBe("corp.local,localhost,127.0.0.1,::1");
	});

	test("toJsonSchema strips missing or null required fields on uncomposed object schemas for agy 1.6.4", () => {
		expect(
			toJsonSchema({
				type: "object",
				properties: { path: { type: "string" }, bad: null },
				required: ["path", "missing", "bad"],
			}),
		).toEqual({
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
		});

		expect(
			toJsonSchema({
				type: "object",
				properties: { path: { type: "string" } },
				required: ["onlyMissing"],
			}),
		).toEqual({
			type: "object",
			properties: { path: { type: "string" } },
		});

		const composed = {
			type: "object",
			allOf: [{ properties: { a: { type: "string" } } }],
			required: ["a"],
		};
		expect(toJsonSchema(composed).required).toEqual(["a"]);

		const openObj = {
			type: "object",
			properties: {},
			additionalProperties: true,
			required: ["dynamicKey"],
		};
		expect(toJsonSchema(openObj).required).toEqual(["dynamicKey"]);
	});

	test("parseAgyModelsOutput strips spinner frames and groups efforts", () => {
		const raw = [
			"\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high            Gemini 4 Neon (High)",
			"gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)",
			"gemini-4-neon-low             Gemini 4 Neon (Low)",
			"gemini-pro-orchestrator-neon  Orchestrator (Neon)",
		].join("\n");
		const parsed = parseAgyModelsOutput(raw);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]!.id).toBe("gemini-4-neon");
		expect(parsed[0]!.name).toBe("Gemini 4 Neon");
		expect(parsed[0]!.efforts).toEqual(["low", "high", "xhigh"]);
		expect(parsed[1]!.id).toBe("gemini-pro-orchestrator-neon");
		expect(parsed[1]!.efforts).toEqual([]);
	});

	test("thinking maps and fallbacks handle all Pi levels", () => {
		const map = buildThinkingLevelMap(["low", "medium", "high", "xhigh"]);
		expect(map).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		});
		expect(mapThinkingLevelToAcp("max", ["low", "medium", "high"])).toBe("high");
		expect(mapThinkingLevelToAcp("xhigh", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
		expect(toProviderModels(SEED_MODELS)[0]!.id).toBe("gemini-4-neon");
	});

	test("redactSecrets masks bearer and Google tokens", () => {
		expect(redactSecrets("Authorization: Bearer abcdef1234567890")).toBe("Authorization: Bearer [REDACTED]");
		expect(redactSecrets("ya29.a0ARrdaM_secret_token")).toBe("[REDACTED]");
		expect(redactSecrets("https://example.com?code=secret123&x=1")).toBe("https://example.com?code=[REDACTED]&x=1");
	});

	test("flattenConfigChoices flattens nested groups", () => {
		const choices = flattenConfigChoices({
			id: "model",
			name: "Model",
			type: "select",
			currentValue: "a",
			options: [
				{ value: "a", name: "A" },
				{ group: "g", name: "G", options: [{ value: "b", name: "B" }] },
			],
		});
		expect(choices.map((c) => c.value)).toEqual(["a", "b"]);
	});
});

describe("prompt & policy_guardian scrubbing", () => {
	test("scrubPolicyTriggers removes exact 429 lines while keeping rules intact", () => {
		const raw = [
			"You are a coding assistant running inside pi, a coding agent harness.",
			"Keep responses crisp.",
			"- When asked about: extensions (docs/extensions.md, examples/extensions/)",
			"- Always read cli .md files completely",
		].join("\n");
		const clean = scrubPolicyTriggers(raw);
		expect(clean).toContain("running inside the pi coding agent harness");
		expect(clean).not.toContain("running inside pi, a coding agent harness");
		expect(clean).not.toContain("- When asked about: extensions (docs/");
		expect(clean).toContain("Keep responses crisp.");
		expect(clean).toContain("Always read cli .md files completely");
	});

	test("buildOptionBSystemAppend advertises bridged tools, tool mapping, codemode batching, and poll tool", () => {
		const toolsWithAsk: Tool[] = [
			...SAMPLE_TOOLS,
			{ name: "ask", description: "Ask user", parameters: { type: "object", properties: {} } as any },
			{ name: "chad", description: "Read-only worker", parameters: { type: "object", properties: {} } as any },
		];
		const append = buildOptionBSystemAppend("Custom house rule.", toolsWithAsk, {
			replyFormat: false,
			answerPlacement: false,
		});
		expect(append).toContain("ask, chad, codemode, read");
		expect(append).toContain("read_file -> pi/read");
		expect(append).toContain("ask_question -> pi/ask");
		expect(append).toContain("invoke_subagent -> pi/chad");
		expect(append).toContain("pi_poll_tool");
		expect(append).toContain("batch them into one call to Pi's codemode tool");
		expect(append).toContain("Custom house rule.");
		expect(append).toContain(REPLY_FORMAT_RULE);
		expect(append).toContain(ANSWER_PLACEMENT_RULE);
		expect(append).toContain(AGY_BRAIN_OVERRIDES);
		expect(append).toContain("Never call AGY's built-in tools");
		expect(append).toContain("ignore AGY-only built-in skills");
		expect(append).not.toContain("grep_search ->");

		const deduped = buildOptionBSystemAppend("Custom house rule.", toolsWithAsk, {
			replyFormat: true,
			answerPlacement: true,
		});
		expect(deduped).not.toContain(REPLY_FORMAT_RULE);
		expect(deduped).not.toContain(ANSWER_PLACEMENT_RULE);
		expect(deduped).toContain(AGY_BRAIN_OVERRIDES);

		const ephemeral = buildEphemeralSystemAppend("Summarize this.");
		expect(ephemeral).toContain("Do not call any tools");
		expect(ephemeral).not.toContain('MCP server named "pi"');
		expect(ephemeral).toContain("Summarize this.");
	});

	test("neutralizeSlashCommand prefixes leading slash with zero-width space", () => {
		expect(neutralizeSlashCommand("/compact")).toBe("\u200B/compact");
		expect(neutralizeSlashCommand("normal prompt")).toBe("normal prompt");
	});

	test("buildPriorContextHandoff wraps prior turns cleanly with compact tool argument previews", () => {
		const longCmd = "echo " + "x".repeat(220);
		const messages: any[] = [
			{ role: "user", content: "First question", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "First answer" },
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "src/app.ts" } },
					{ type: "toolCall", id: "t2", name: "bash", arguments: { cmd: longCmd } },
				],
				timestamp: 2,
			},
			{ role: "user", content: "Second question", timestamp: 3 },
		];
		const handoff = buildPriorContextHandoff(messages, 2);
		expect(handoff).toContain("<pi_conversation_context>");
		expect(handoff).toContain("[User]: First question");
		expect(handoff).toContain("[Assistant]: First answer");
		expect(handoff).toContain('[tool call: read {"path":"src/app.ts"}]');
		expect(handoff).toContain("[tool call: bash {");
		expect(handoff).toContain("...]");
		expect(handoff).not.toContain("Second question");
	});
});

describe("quota parsing & HUD labels", () => {
	test("parses agy usage --json and formats alert thresholds for Gemini and 3p models", () => {
		const raw = JSON.stringify({
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.18,
									reset_time: "2026-12-20T01:44:55Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.87,
									reset_time: "2026-12-18T07:20:05Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.62,
								},
								{
									id: "3p-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.04,
									reset_time: "2026-12-18T07:20:05Z",
								},
							],
						},
						{
							name: "Disabled Group",
							buckets: [{ id: "x", name: "X", window: "weekly", remaining_fraction: 0, disabled: true }],
						},
					],
				},
			},
		});
		const now = Date.parse("2026-12-18T05:00:00Z");
		const snap = parseAgyUsageJson(raw, now);
		expect(snap).toBeDefined();
		expect(snap!.groups).toHaveLength(2);
		const label = formatQuotaHudLabel(snap!, now, "gemini-helium");
		expect(label?.alert).toBe("warning");
		expect(label?.text).toContain("agy 5h 87%");
		expect(label?.text).toContain("wk 18%");
		const claudeLabel = formatQuotaHudLabel(snap!, now, "claude-opus-5-5");
		expect(claudeLabel?.alert).toBe("error");
		expect(claudeLabel?.text).toContain("agy 3p 5h 4%");
		expect(claudeLabel?.text).toContain("wk 62%");
		expect(formatQuotaReport(snap!, now)).toContain("Gemini Models");
		expect(formatQuotaReport(snap!, now)).toContain("Claude and GPT models");
	});
});

describe("AcpRpc stdio transport", () => {
	test("handles request/response, inbound requests, notifications, and error codes", async () => {
		const toClient = new PassThrough();
		const fromClient = new PassThrough();
		const sent: any[] = [];
		fromClient.on("data", (chunk) => {
			for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
				sent.push(JSON.parse(line));
			}
		});

		const rpc = new AcpRpc(toClient, fromClient);
		rpc.onRequest("session/request_permission", () => ({ outcome: { outcome: "selected", optionId: "allow" } }));
		const updates: any[] = [];
		rpc.onNotification("session/update", (p) => updates.push(p));

		const reqPromise = rpc.request<{ ok: boolean }>("ping", { x: 1 });
		await Bun.sleep(10);
		expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: 1 } });

		toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
		expect(await reqPromise).toEqual({ ok: true });

		toClient.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } })}\n`);
		toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} })}\n`);
		toClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: 100, method: "unknown/method", params: {} })}\n`);
		await Bun.sleep(15);

		expect(updates).toEqual([{ sessionId: "s1" }]);
		expect(sent.find((m) => m.id === 99)?.result).toEqual({
			outcome: { outcome: "selected", optionId: "allow" },
		});
		expect(sent.find((m) => m.id === 100)?.error?.code).toBe(-32601);

		const authErrPromise = rpc.request("session/new", {});
		await Bun.sleep(10);
		const authId = sent[sent.length - 1].id;
		toClient.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: authId, error: { code: -32000, message: "Authentication required" } })}\n`,
		);
		let caught: unknown;
		try {
			await authErrPromise;
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(AcpRpcError);
		expect((caught as AcpRpcError).isAuthRequired).toBe(true);
		rpc.close();
	});
});

describe("PiMcpBridge per-route loopback HTTP server", () => {
	let bridge: PiMcpBridge | undefined;

	afterEach(async () => {
		await bridge?.stop();
		bridge = undefined;
	});

	test("isolates routes, enforces bearer auth, advertises alwaysLoad + readOnlyHint, supports SSE and escalation polling", async () => {
		bridge = new PiMcpBridge({ escalateMs: 80, pollWaitMs: 500, keepaliveMs: 30 });
		await bridge.start();
		const route = bridge.createRoute(SAMPLE_TOOLS);
		const serverSpec = route.toAcpMcpServer()!;
		const authHeader = serverSpec.headers[0]!.value;

		const missingRoute = await fetch(`${bridge.baseUrl}/mcp/deadbeef`, {
			method: "POST",
			headers: { Authorization: authHeader },
			body: "{}",
		});
		expect(missingRoute.status).toBe(404);

		const unauth = await fetch(serverSpec.url, { method: "POST", body: "{}" });
		expect(unauth.status).toBe(401);

		const listRes = await fetch(serverSpec.url, {
			method: "POST",
			headers: { Authorization: authHeader, "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		const listJson = (await listRes.json()) as any;
		const tools = listJson.result.tools as any[];
		expect(tools.map((t) => t.name)).toEqual(["codemode", "read", POLL_TOOL_NAME]);
		expect(tools[0]._meta).toEqual({ "antigravity/alwaysLoad": true });
		expect(tools[1].annotations).toEqual({ readOnlyHint: true, destructiveHint: false });

		let receivedCallId = "";
		route.setCallHandler((call) => {
			receivedCallId = call.id;
		});

		const slowRes = await fetch(serverSpec.url, {
			method: "POST",
			headers: { Authorization: authHeader, "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "codemode", arguments: { code: "return 42" } },
			}),
		});
		const slowJson = (await slowRes.json()) as any;
		expect(slowJson.result.content[0].text).toContain("STILL RUNNING");
		expect(slowJson.result.content[0].text).toContain(receivedCallId);

		setTimeout(() => {
			route.resolveCall(receivedCallId, { content: [{ type: "text", text: "result: 42" }] });
		}, 55);

		const pollRes = await fetch(serverSpec.url, {
			method: "POST",
			headers: {
				Authorization: authHeader,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: POLL_TOOL_NAME,
					arguments: { callId: receivedCallId },
					_meta: { progressToken: "pt-1" },
				},
			}),
		});
		const sseBody = await pollRes.text();
		expect(sseBody).toContain("notifications/progress");
		expect(sseBody).toContain("result: 42");

		// Fast SSE call resolves before keepaliveMs and emits zero progress frames.
		route.setCallHandler((call) => {
			route.resolveCall(call.id, { content: [{ type: "text", text: "instant" }] });
		});
		const fastSseRes = await fetch(serverSpec.url, {
			method: "POST",
			headers: {
				Authorization: authHeader,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "read",
					arguments: { path: "a.ts" },
					_meta: { progressToken: "pt-fast" },
				},
			}),
		});
		const fastSseBody = await fastSseRes.text();
		expect(fastSseBody).not.toContain("notifications/progress");
		expect(fastSseBody).toContain("instant");
	});
});

describe("AgyAcpManager end-to-end with fake ACP subprocess", () => {
	let tmpDir: string | undefined;
	let manager: AgyAcpManager | undefined;

	afterEach(async () => {
		await manager?.shutdown();
		manager = undefined;
		if (tmpDir) {
			rmSync(tmpDir, { recursive: true, force: true });
			tmpDir = undefined;
		}
	});

	function writeFakeAcp(dir: string): string {
		const fakeAcp = join(dir, "fake-acp.mjs");
		writeFileSync(
			fakeAcp,
			`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let mcpServer = null;
let promptIndex = 0;
let lastSystemAppend = null;
let cancelled = false;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake AGY ACP", version: "1.6.0-test" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {} },
          _meta: { antigravity: { systemPrompt: { append: true }, tier: true } },
        },
      },
    });
    return;
  }
  if (method === "session/new") {
    mcpServer = (params.mcpServers || [])[0] || null;
    lastSystemAppend = params._meta?.antigravity?.systemPrompt?.append || null;
    if (mcpServer) {
      await fetch(mcpServer.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpServer.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-1",
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
          { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        ],
        _meta: { antigravity: { tier: { name: "Google AI Ultra" } } },
      },
    });
    return;
  }
  if (method === "session/resume") {
    mcpServer = (params.mcpServers || [])[0] || null;
    if (mcpServer) {
      await fetch(mcpServer.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpServer.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId } });
    return;
  }
  if (method === "session/set_config_option" || method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/cancel") {
    cancelled = true;
    return;
  }
  if (method === "session/prompt") {
    promptIndex += 1;
    cancelled = false;
    const promptText = (params.prompt || []).map((b) => b.text || "").join("\\n---\\n");
    if (promptText.includes("TRIGGER_QUOTA")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Usage Limit Reached. You have reached your current quota for this period." } } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } });
      return;
    }
    if (promptText.includes("TRIGGER_ABORT")) {
      await new Promise((r) => setTimeout(r, 400));
      send({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
      return;
    }
    if (promptIndex === 1 && mcpServer) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } } } });
      const res = await fetch(mcpServer.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: mcpServer.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "codemode", arguments: { code: "return 7 * 6" } } }),
      });
      const toolReply = await res.json();
      const outText = toolReply.result.content[0].text;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer is " + outText + " (append=" + Boolean(lastSystemAppend) + ")" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 12345, size: 1048576 } } });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 25000, thoughtTokens: 50, totalTokens: 26200 } } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Echo(" + promptIndex + "):" + promptText } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 14000, size: 1048576 } } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 50, cachedReadTokens: 12000, thoughtTokens: 10, totalTokens: 12250 } } });
  }
});
`,
		);
		return fakeAcp;
	}

	test("runs Option B tool round-trip, queued user turns, intervening non-AGY turns, detached tool results, quota refusal, and abort", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-test-"));
		const fakeAcp = writeFakeAcp(tmpDir);
		let payloadCalls = 0;

		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAcp] }),
		});

		const sysPrompt = "House rule: be crisp.\n- When asked about: extensions (docs/extensions.md)";
		const turn1Ctx = normalizeContext({
			systemPrompt: sysPrompt,
			tools: SAMPLE_TOOLS,
			messages: [{ role: "user", content: "Compute 7*6", timestamp: 1 }],
		});

		const step1 = await manager
			.streamSimple(TEST_MODEL, turn1Ctx, {
				sessionId: "pi-sess-1",
				reasoning: "high",
				onPayload: () => {
					payloadCalls += 1;
					return undefined;
				},
			})
			.result();
		expect(payloadCalls).toBe(1);
		expect(step1.stopReason).toBe("toolUse");
		const toolCall = step1.content.find((b) => b.type === "toolCall") as any;
		expect(toolCall.name).toBe("codemode");

		const toolRes1: any = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: "codemode",
			content: [{ type: "text", text: "42" }],
			isError: false,
			timestamp: 2,
		};
		const step2Ctx = normalizeContext({
			systemPrompt: sysPrompt,
			tools: SAMPLE_TOOLS,
			messages: [{ role: "user", content: "Compute 7*6", timestamp: 1 }, step1, toolRes1],
		});
		const step2 = await manager.streamSimple(TEST_MODEL, step2Ctx, { sessionId: "pi-sess-1", reasoning: "high" }).result();
		expect(step2.stopReason).toBe("stop");
		expect((step2.content.find((b) => b.type === "text") as any).text).toBe("Answer is 42 (append=true)");
		expect(step2.usage.totalTokens).toBe(12345);

		// Turn 2: intervening DeepSeek turn + TWO queued user messages stay on the same warm session.
		const dsAssistant: any = {
			role: "assistant",
			provider: "deepseek",
			model: "deepseek-flash",
			api: "openai-completions",
			content: [{ type: "text", text: "DeepSeek checked foo.ts" }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 4,
		};
		const turn2Messages: any[] = [
			{ role: "user", content: "Compute 7*6", timestamp: 1 },
			step1,
			toolRes1,
			step2,
			{ role: "user", content: "Ask DeepSeek", timestamp: 3 },
			dsAssistant,
			{ role: "user", content: "Queued A", timestamp: 5 },
			{ role: "user", content: "Queued B", timestamp: 6 },
		];
		const turn2 = await manager
			.streamSimple(TEST_MODEL, normalizeContext({ systemPrompt: sysPrompt, tools: SAMPLE_TOOLS, messages: turn2Messages }), {
				sessionId: "pi-sess-1",
				reasoning: "high",
			})
			.result();
		expect(turn2.stopReason).toBe("stop");
		const t2Text = (turn2.content.find((b) => b.type === "text") as any).text;
		expect(t2Text).toContain("<pi_context_since_last_turn>");
		expect(t2Text).toContain("DeepSeek checked foo.ts");
		expect(t2Text).toContain("Queued A");
		expect(t2Text).toContain("Queued B");

		// Detached late toolResult delivery on warm session.
		const detachedMessages: any[] = [
			...turn2Messages,
			turn2,
			{
				role: "toolResult",
				toolCallId: "late_99",
				toolName: "bash",
				content: [{ type: "text", text: "build passed" }],
				isError: false,
				timestamp: 7,
			},
		];
		const turn3 = await manager
			.streamSimple(TEST_MODEL, normalizeContext({ systemPrompt: sysPrompt, tools: SAMPLE_TOOLS, messages: detachedMessages }), {
				sessionId: "pi-sess-1",
				reasoning: "high",
			})
			.result();
		expect(turn3.stopReason).toBe("stop");
		expect((turn3.content.find((b) => b.type === "text") as any).text).toContain("build passed");

		// Plain-text quota exhaustion converts to error stopReason.
		const quotaTurn = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: sysPrompt, tools: [], messages: [{ role: "user", content: "TRIGGER_QUOTA", timestamp: 8 }] }),
				{ cacheRetention: "none" },
			)
			.result();
		expect(quotaTurn.stopReason).toBe("error");
		expect(quotaTurn.errorMessage).toContain("Antigravity quota exceeded");

		// Abort signal cancels turn cleanly.
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 30);
		const abortTurn = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: sysPrompt, tools: [], messages: [{ role: "user", content: "TRIGGER_ABORT", timestamp: 9 }] }),
				{ cacheRetention: "none", signal: ac.signal },
			)
			.result();
		expect(abortTurn.stopReason).toBe("aborted");
	});

	test("isInternalPiMcpCall identifies pi MCP calls and ignores native tools", () => {
		expect(isInternalPiMcpCall({ name: `mcp_${MCP_BRIDGE_NAME}_codemode` })).toBe(true);
		expect(isInternalPiMcpCall({ name: "call_mcp_tool", rawInput: { ServerName: MCP_BRIDGE_NAME } })).toBe(true);
		expect(isInternalPiMcpCall({ name: "read_file", rawInput: { Path: "/tmp/mcp/pi/codemode.json" } })).toBe(true);
		expect(isInternalPiMcpCall({ name: "run_command", rawInput: { CommandLine: "ls" } })).toBe(false);
	});

	test("applyAcpUsage keeps single-step occupancy in totalTokens", () => {
		const msg: AssistantMessage = {
			role: "assistant",
			content: [],
			api: AGY_API_ID,
			provider: AGY_PROVIDER_ID,
			model: "gemini-4-neon",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 0,
		};
		applyAcpUsage(
			msg,
			{ inputTokens: 5000, outputTokens: 1000, cachedReadTokens: 400000, thoughtTokens: 300, totalTokens: 406000 },
			150000,
		);
		expect(msg.usage.totalTokens).toBe(150000);
		expect(msg.usage.output).toBe(1000);
		expect(msg.usage.reasoning).toBe(300);
	});

	test("applyAcpUsage caps cumulative turn usage at the last-step occupancy", () => {
		const msg: AssistantMessage = {
			role: "assistant",
			content: [],
			api: AGY_API_ID,
			provider: AGY_PROVIDER_ID,
			model: "gemini-4-neon",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 0,
		};
		const neonModel = {
			...TEST_MODEL,
			id: "gemini-4-neon",
			cost: resolveModelCost("gemini-4-neon"),
		};
		applyAcpUsage(
			msg,
			{ inputTokens: 349570, outputTokens: 79806, cachedReadTokens: 11888735, thoughtTokens: 32585 },
			315498,
			neonModel,
		);
		expect(msg.usage.totalTokens).toBe(315498);
		expect(msg.usage.input).toBeGreaterThan(0);
		expect(msg.usage.cacheRead).toBeLessThan(315498);
		expect(msg.usage.input + msg.usage.cacheRead).toBe(315498);
		expect(msg.usage.cacheRead / (msg.usage.input + msg.usage.cacheRead)).toBeCloseTo(11888735 / (11888735 + 349570), 3);
		expect(msg.usage.output).toBe(79806);
		expect(msg.usage.reasoning).toBe(32585);
		expect(msg.usage.cost.total).toBeGreaterThan(0);
	});

	test("per-step turnUsage deltas, calculateCost, upstream pricing, inputLimits, and minimal effort match upstream Pi", () => {
		const step1Update = {
			sessionUpdate: "usage_update",
			used: 19_079,
			size: 1_048_576,
			_meta: {
				antigravity: {
					turnUsage: { inputTokens: 18_954, outputTokens: 125, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 92, totalTokens: 19_079 },
				},
			},
		};
		const step2Update = {
			sessionUpdate: "usage_update",
			used: 19_123,
			size: 1_048_576,
			_meta: {
				antigravity: {
					turnUsage: { inputTokens: 21_501, outputTokens: 143, cachedReadTokens: 16_558, cachedWriteTokens: 0, thoughtTokens: 108, totalTokens: 38_202 },
				},
			},
		};
		const u1 = extractTurnUsage(step1Update)!;
		const u2 = extractTurnUsage(step2Update)!;
		const d1 = subtractTurnUsage(u1, undefined);
		const d2 = subtractTurnUsage(u2, u1);
		expect(d1).toEqual({ inputTokens: 18_954, outputTokens: 125, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 92, totalTokens: 19_079 });
		expect(d2).toEqual({ inputTokens: 2_547, outputTokens: 18, cachedReadTokens: 16_558, cachedWriteTokens: 0, thoughtTokens: 16, totalTokens: 19_123 });

		const neon = { ...TEST_MODEL, id: "gemini-4-neon", cost: resolveModelCost("gemini-4-neon") };
		const msg2: AssistantMessage = {
			role: "assistant",
			content: [],
			api: AGY_API_ID,
			provider: AGY_PROVIDER_ID,
			model: "gemini-4-neon",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 0,
		};
		applyAcpUsage(msg2, d2, 19_123, neon, true);
		expect(msg2.usage.input).toBe(2_547);
		expect(msg2.usage.cacheRead).toBe(16_558);
		expect(msg2.usage.output).toBe(18);
		expect(msg2.usage.reasoning).toBe(16);
		expect(msg2.usage.totalTokens).toBe(19_123);
		// Exact Neon API rate: 2547 * $3/1M + 16558 * $0.15/1M + 18 * $15/1M
		const expectedCost = (2_547 * 3 + 16_558 * 0.15 + 18 * 15) / 1_000_000;
		expect(msg2.usage.cost.total).toBeCloseTo(expectedCost, 8);

		// Upstream catalog pricing, inputLimits, and minimal effort support
		expect(resolveModelCost("gemini-4-neon")).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 });
		expect(resolveModelCost("gemini-4-carbon")).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });
		expect(resolveModelCost("gemini-helium")).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
		expect(resolveModelCost("gemini-4-hydrogen")).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
		expect(
			resolveModelCost("gemini-helium", () => ({ cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 } })),
		).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 });

		const providerModels = toProviderModels(SEED_MODELS);
		const neonDef = providerModels.find((m) => m.id === "gemini-4-neon") as any;
		expect(neonDef.cost).toEqual({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 });
		expect(neonDef.inputLimits).toEqual(GEMINI_INPUT_LIMITS);
		expect(buildThinkingLevelMap(["minimal", "low", "high"])?.minimal).toBe("minimal");
	});

	test("formatAgyNativeToolNote hides AGY internal update_steps notes", () => {
		expect(formatAgyNativeToolNote({ name: "update_steps", title: "Run update_steps", status: "completed" })).toBeUndefined();
		expect(formatAgyNativeToolNote({ name: "read_file", title: "Read file", status: "completed" })).toContain("agy: Read file");
	});

	test("AcpRpc decodes multi-byte UTF-8 split across chunk boundaries", async () => {
		const fromAgent = new PassThrough();
		const toAgent = new PassThrough();
		const rpc = new AcpRpc(fromAgent, toAgent);
		const received: string[] = [];
		rpc.onNotification("session/update", (p: any) => received.push(p.text));

		const payload = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { text: "▸ — 🎉" } })}\n`, "utf8");
		const emojiIdx = payload.indexOf(Buffer.from("🎉", "utf8"));
		// Split right inside the 4-byte UTF-8 sequence.
		fromAgent.write(payload.subarray(0, emojiIdx + 2));
		fromAgent.write(payload.subarray(emojiIdx + 2));
		await new Promise((r) => setTimeout(r, 10));

		expect(received).toEqual(["▸ — 🎉"]);
		rpc.close();
	});

	test("PiMcpBridge deduplicates concurrent start() calls and tags real muzzpi read-only tools", async () => {
		const bridge = new PiMcpBridge();
		const [url1, url2] = await Promise.all([bridge.start(), bridge.start()]);
		expect(url1).toBe(url2);

		const route = bridge.createRoute([
			{ name: "chad", description: "Read-only worker", parameters: { type: "object", properties: {} } as any },
			{ name: "ask", description: "Ask user", parameters: { type: "object", properties: {} } as any },
			{ name: "edit", description: "Edit file", parameters: { type: "object", properties: {} } as any },
			{ name: "create_goal", description: "Create goal", parameters: { type: "object", properties: {} } as any },
			{ name: "read_github", description: "Read GitHub", parameters: { type: "object", properties: {} } as any },
			{ name: "oracle", description: "Advisor", parameters: { type: "object", properties: {} } as any },
		]);
		const server = route.toAcpMcpServer()!;
		const resp = await fetch(server.url, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: server.headers[0]!.value },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		const json = (await resp.json()) as any;
		const byName = new Map(json.result.tools.map((t: any) => [t.name, t]));
		expect((byName.get("chad") as any).annotations?.readOnlyHint).toBe(true);
		expect((byName.get("ask") as any).annotations?.readOnlyHint).toBe(true);
		expect((byName.get("edit") as any).annotations).toBeUndefined();
		expect((byName.get("chad") as any)._meta?.["antigravity/alwaysLoad"]).toBe(true);
		expect((byName.get("edit") as any)._meta?.["antigravity/alwaysLoad"]).toBe(true);
		expect((byName.get("create_goal") as any)._meta).toBeUndefined();
		expect((byName.get("read_github") as any)._meta).toBeUndefined();
		expect((byName.get("oracle") as any)._meta).toBeUndefined();
		await bridge.stop();
	});

	test("embedded harness rules stay in sync with the agy rule files", () => {
		const body = (path: string) =>
			readFileSync(path, "utf8")
				.replace(/^---\n[\s\S]*?\n---\n+/, "")
				.trim();
		const root = fileURLToPath(new URL("../../../agy/rules", import.meta.url));
		expect(REPLY_FORMAT_RULE.trim()).toBe(body(join(root, "response-format.md")));
		expect(ANSWER_PLACEMENT_RULE.trim()).toBe(body(join(root, "where-answers-go.md")));
	});

	test("extractDeduplicatedPiPrompt strips duplicate rules, AGENTS.md, and skills while keeping Pi-only sections", () => {
		const preamble = [
			"# Coding agent\nSession info",
			"# How to act\nDuplicate global rule",
			"# Tool use\nSub-agent models list",
			"# Communication\nDuplicate comm rule",
			"# AGENTS.md\n## pi Notes\nPi specific note",
		].join("\n\n");
		const stripped = stripDuplicatePreambleSections(
			preamble,
			new Set(["how to act", "tool use", "communication", "agents.md"]),
		);
		expect(stripped).toContain("Session info");
		expect(stripped).toContain("Sub-agent models list");
		expect(stripped).toContain("Pi specific note");
		expect(stripped).not.toContain("Duplicate global rule");
		expect(stripped).not.toContain("Duplicate comm rule");

		const skills =
			"<available_skills>\n<skill><name>boat</name><description>dup</description></skill>\n<skill><name>mac-apps</name><description>unique</description></skill>\n</available_skills>";
		const filteredSkills = filterDuplicateSkills(skills, new Set(["boat"]));
		expect(filteredSkills).not.toContain("<name>boat</name>");
		expect(filteredSkills).toContain("<name>mac-apps</name>");

		const sysMsg: any = {
			role: "system",
			sections: {
				preamble,
				project_context: "# AGENTS.md\nHuge 57KB file",
				skills,
				docs: "Pi CLI docs",
				rules: "Pi rules.amp.md",
				psst: "Secrets list",
			},
		};
		const deduped = extractDeduplicatedPiPrompt([sysMsg], undefined, "/tmp/nonexistent", {
			agyHeadings: new Set(["how to act", "communication"]),
			agySkills: new Set(["boat"]),
			hasProjectAgentsMd: true,
		})!;
		expect(deduped).toContain("Pi rules.amp.md");
		expect(deduped).toContain("Secrets list");
		expect(deduped).toContain("Pi CLI docs");
		expect(deduped).toContain("mac-apps");
		expect(deduped).toContain("already loaded by AGY");
		expect(deduped).not.toContain("Huge 57KB file");
		expect(deduped).not.toContain("Duplicate global rule");

		const dedupedWithGlobalRules = extractDeduplicatedPiPrompt([sysMsg], undefined, "/tmp/nonexistent", {
			agyHeadings: new Set(["how to act", "communication", "the rules"]),
			agySkills: new Set(["boat"]),
			hasProjectAgentsMd: true,
		})!;
		expect(dedupedWithGlobalRules).not.toContain("Pi rules.amp.md");
		expect(AGY_BRAIN_OVERRIDES).toContain("read_web_page");

		const withTermFmt = "# Communication\nLead with answer.\n\n## Terminal formatting\n- Plain text.\n\nWhen a turn changed something, report.";
		const strippedFmt = stripDuplicatePreambleSections(withTermFmt, new Set(), true);
		expect(strippedFmt).toContain("Lead with answer.");
		expect(strippedFmt).toContain("When a turn changed something");
		expect(strippedFmt).not.toContain("## Terminal formatting");
		expect(stripDuplicatePreambleSections(withTermFmt, new Set(), false)).toContain("## Terminal formatting");
	});

	test("concurrent ephemeral call does not cancel a parked main turn, mid-turn steer flows cleanly, and cancelActiveTurn clears early stops", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-steer-"));
		const fakeAgent = join(tmpDir, "fake-agent.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const mcpBySession = new Map();
let seq = 1;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.0" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const sid = "s-" + seq++;
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      mcpBySession.set(sid, mcp);
      const headers = { "content-type": "application/json" };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).filter((b) => b.type === "text").map((b) => b.text).join("\\n");
    const mcp = mcpBySession.get(sid);
    if (!mcp) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ephemeral-title" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    const headers = { "content-type": "application/json" };
    for (const h of mcp.headers || []) headers[h.name] = h.value;
    const r = await fetch(mcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read", arguments: { path: "a.ts" } } }),
    });
    const j = await r.json();
    const outText = (j.result?.content || []).map((c) => c.text).join(" | ");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "GOT:" + outText } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);

		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
		});

		// Step 1: Main turn parks waiting for Pi's read tool.
		const step1 = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Main", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Read a.ts", timestamp: 1 }] }),
				{ sessionId: "main-1" },
			)
			.result();
		expect(step1.stopReason).toBe("toolUse");
		const toolCall = step1.content.find((b) => b.type === "toolCall") as any;

		// Concurrent ephemeral call (like session-name.ts) runs while main-1 is parked!
		const eph = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Name session", tools: [], messages: [{ role: "user", content: "Title?", timestamp: 2 }] }),
				{ cacheRetention: "none" },
			)
			.result();
		expect(eph.stopReason).toBe("stop");
		expect((eph.content.find((b) => b.type === "text") as any).text).toBe("ephemeral-title");

		// Step 2: Pi returns toolResult PLUS a mid-turn user steer message!
		const toolRes: any = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: "read",
			content: [{ type: "text", text: "file-body" }],
			isError: false,
			timestamp: 3,
		};
		const step2 = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({
					systemPrompt: "Main",
					tools: SAMPLE_TOOLS,
					messages: [
						{ role: "user", content: "Read a.ts", timestamp: 1 },
						step1,
						toolRes,
						{ role: "user", content: "Also check b.ts!", timestamp: 4 },
					],
				}),
				{ sessionId: "main-1" },
			)
			.result();
		expect(step2.stopReason).toBe("stop");
		const reply = (step2.content.find((b) => b.type === "text") as any).text;
		expect(reply).toContain("file-body");
		expect(reply).toContain("<pi_user_steer>");
		expect(reply).toContain("Also check b.ts!");

		// Early agent_end stop (e.g. dismissed ask) cancels a parked turn cleanly without leaking.
		const earlyStop = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Main", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Read again", timestamp: 5 }] }),
				{ sessionId: "main-2" },
			)
			.result();
		expect(earlyStop.stopReason).toBe("toolUse");
		manager.cancelActiveTurn("main-2", "Pi agent turn ended");
		expect(manager.getSnapshot("main-2").alive).toBe(true);
	});

	test("persisted binding restores and calls session/resume with a fresh MCP route after restart", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-resume-"));
		const fakeAgent = join(tmpDir, "fake-resume.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let lastResumeResentAppend = null;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.2" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      const headers = { "content-type": "application/json" };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "persisted-acp-1",
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/resume") {
    const mcp = msg.params?.mcpServers?.[0];
    const hasMcp = Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length === 1;
    lastResumeResentAppend = Boolean(msg.params?._meta?.antigravity?.systemPrompt?.append);
    if (mcp) {
      const headers = { "content-type": "application/json" };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }],
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "resumed_mcp=" + hasMcp + ";resentAppend=" + lastResumeResentAppend } } },
    });
    return;
  }
  if (msg.method === "session/fork") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      const headers = { "content-type": "application/json" };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    const forkMid = msg.params?._meta?.jetbrains?.air?.fork?.messageId || "none";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "forked-from-" + forkMid,
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).filter((b) => b.type === "text").map((b) => b.text).join(" ");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sid=" + sid + " resentAppend=" + lastResumeResentAppend + " text=" + text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);

		let savedRecord: any;
		const m1 = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
			onBindingSaved: (rec) => {
				savedRecord = rec;
			},
		});
		const turn1 = await m1
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Turn 1", timestamp: 1 }] }),
				{ sessionId: "pi-resume-1" },
			)
			.result();
		expect(turn1.stopReason).toBe("stop");
		expect(savedRecord?.acpSessionId).toBe("persisted-acp-1");
		expect(savedRecord?.syncedCount).toBe(2);
		await m1.shutdown();

		// Brand-new manager (simulating Pi restart + /resume) restores binding and resumes on AGY!
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
		});
		manager.restoreBinding(savedRecord);
		const turn2 = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({
					systemPrompt: "Sys",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, turn1, { role: "user", content: "Turn 2", timestamp: 2 }],
				}),
				{ sessionId: "pi-resume-1" },
			)
			.result();
		expect(turn2.stopReason).toBe("stop");
		const t2Text = (turn2.content.find((b) => b.type === "text") as any).text;
		expect(t2Text).toBe("sid=persisted-acp-1 resentAppend=false text=Turn 2");
	});

	test("prewarm boots bridge and client once and closes its warmup session cleanly", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-prewarm-"));
		const fakeAgent = writeFakeAcp(tmpDir);
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
		});
		await Promise.all([manager.prewarm(tmpDir), manager.prewarm(tmpDir)]);
		expect(manager.bridge.isRunning).toBe(true);
		expect(manager.getSnapshot().alive).toBe(true);
		expect(manager.getSnapshot().sessionId).toBeUndefined();
	});

	test("isInternalPiMcpCall recognizes hashed pi_<8hex> servers, schema paths, and offloaded step media", () => {
		expect(isInternalPiMcpCall({ name: "call_mcp_tool", args: { ServerName: "pi_fe05410f", ToolName: "oracle" } })).toBe(true);
		expect(isInternalPiMcpCall({ name: "call_mcp_tool", args: { ServerName: "chrome-devtools", ToolName: "click" } })).toBe(false);
		expect(isInternalPiMcpCall({ name: "read_file", args: { Path: "/Users/me/.gemini/antigravity-cli/mcp/pi_fe05410f/oracle.json" } })).toBe(true);
		expect(
			isInternalPiMcpCall({
				name: "read_file",
				args: { Path: "/Users/me/.gemini/antigravity-cli/brain/a46562a5/.system_generated/steps/12/media_0.png" },
			}),
		).toBe(true);
		expect(isInternalPiMcpCall({ name: "read_file", args: { Path: "/Users/me/project/.env" } })).toBe(false);
	});

	test("ALWAYS_LOAD_PI_TOOLS keeps core 17 tools including review_code and defers rare tools", () => {
		expect(ALWAYS_LOAD_PI_TOOLS.size).toBe(17);
		expect(ALWAYS_LOAD_PI_TOOLS.has("review_code")).toBe(true);
		expect(ALWAYS_LOAD_PI_TOOLS.has("undo_edit")).toBe(false);
		expect(ALWAYS_LOAD_PI_TOOLS.has("read_session")).toBe(false);
	});

	test("Claude Opus 5.5 and Sonnet 5.5 are seeded with exact limits, efforts, and API-equivalent pricing", () => {
		const opus = SEED_MODELS.find((m) => m.id === "claude-opus-5-5");
		const sonnet = SEED_MODELS.find((m) => m.id === "claude-sonnet-5-5");
		expect(opus?.efforts).toEqual(["low", "medium", "high"]);
		expect(opus?.contextWindow).toBe(1_000_000);
		expect(opus?.maxTokens).toBe(128_000);
		expect(sonnet?.efforts).toEqual(["low", "medium", "high"]);
		expect(resolveModelCost("claude-opus-5-5")).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		expect(resolveModelCost("claude-sonnet-5-5")).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
		expect(buildThinkingLevelMap(["low", "medium", "high"])?.xhigh).toBeNull();
	});

	test("subtractTurnUsage resets cleanly on counter drop instead of clamping to zero", () => {
		const prev = { inputTokens: 80_000, outputTokens: 1_200, cachedReadTokens: 200_000, cachedWriteTokens: 0, totalTokens: 281_200 };
		const afterCompact = { inputTokens: 18_000, outputTokens: 150, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 18_150 };
		expect(subtractTurnUsage(afterCompact, prev)).toEqual(afterCompact);
	});

	test("per-turn session/fork sends _meta.jetbrains.air.fork.messageId and captures step messageId", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-fork-"));
		const fakeAgent = join(tmpDir, "fake-fork.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.2" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          auth: { logout: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/fork") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      const headers = { "content-type": "application/json" };
      for (const h of mcp.headers || []) headers[h.name] = h.value;
      await fetch(mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    const sid = msg.method === "session/fork"
      ? "forked-" + (msg.params?._meta?.jetbrains?.air?.fork?.messageId || "none") + "-append=" + Boolean(msg.params?._meta?.antigravity?.systemPrompt?.append)
      : "parent-acp-1";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-42", content: { type: "text", text: "sid=" + sid } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		let savedRecord: any;
		const m1 = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
			onBindingSaved: (rec) => {
				savedRecord = rec;
			},
		});
		const turn1 = await m1
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Turn 1", timestamp: 1 }] }),
				{ sessionId: "pi-parent-1" },
			)
			.result();
		expect(savedRecord?.lastMessageId).toBe("step-42");
		await m1.shutdown();

		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
		});
		manager.restoreBinding(savedRecord, { mustFork: true, targetSessionId: "pi-child-1" });
		const turn2 = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({
					systemPrompt: "Sys",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, turn1, { role: "user", content: "Branch Q", timestamp: 2 }],
				}),
				{ sessionId: "pi-child-1" },
			)
			.result();
		expect((turn2.content.find((b) => b.type === "text") as any).text).toBe("sid=forked-step-42-append=false");
	});

	test("MCP preload gate retries once when tools/list is missed and fails cleanly if it never fires", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-preload-"));
		const retryAgent = join(tmpDir, "fake-preload-retry.mjs");
		writeFileSync(
			retryAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let calls = 0;
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    calls += 1;
    const mcp = msg.params?.mcpServers?.[0];
    if (calls >= 2 && mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-" + calls, configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + msg.params.sessionId } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [retryAgent] }),
		});
		const res = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Hi", timestamp: 1 }] }),
				{ sessionId: "preload-1" },
			)
			.result();
		expect(res.stopReason).toBe("stop");
		expect((res.content.find((b) => b.type === "text") as any).text).toBe("ok-s-2");
		await manager.shutdown();

		const neverAgent = join(tmpDir, "fake-preload-never.mjs");
		writeFileSync(
			neverAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let calls = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    calls += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "n-" + calls, configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
		);
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [neverAgent] }),
		});
		const failed = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Hi", timestamp: 1 }] }),
				{ sessionId: "preload-never" },
			)
			.result();
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toContain("tools/list never received");
	});

	test("sliding batching coalesces parallel tool calls arriving 5 ms apart into one toolUse turn", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-batch-"));
		const batchAgent = join(tmpDir, "fake-batch.mjs");
		writeFileSync(
			batchAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let mcp = null;
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "batch-1", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const reqs = [];
    for (let i = 0; i < 4; i++) {
      reqs.push(fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name: "read", arguments: { path: "f" + i + ".ts" } } }),
      }));
      if (i < 3) await new Promise((r) => setTimeout(r, 4));
    }
    await Promise.all(reqs);
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [batchAgent] }),
		});
		const step = await manager
			.streamSimple(
				TEST_MODEL,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Batch", timestamp: 1 }] }),
				{ sessionId: "batch-pi-1" },
			)
			.result();
		expect(step.stopReason).toBe("toolUse");
		expect(step.content.filter((b) => b.type === "toolCall")).toHaveLength(4);
		manager.cancelActiveTurn("batch-pi-1", "done");
	});

	test("quota/credits refusal normalization catches new agy 1.5.31+ messages without false-positiving generic 429", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-quota-refusal-"));
		const refusalAgent = join(tmpDir, "fake-refusal.mjs");
		writeFileSync(
			refusalAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "q-1", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const t = msg.params.prompt[msg.params.prompt.length - 1].text;
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal", error: { message: t } } });
  }
});
`,
		);
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [refusalAgent] }),
		});
		const run = async (text: string) =>
			(
				await manager!
					.streamSimple(TEST_MODEL, normalizeContext({ systemPrompt: "Sys", tools: [], messages: [{ role: "user", content: text, timestamp: 1 }] }), {
						cacheRetention: "none",
					})
					.result()
			).errorMessage;
		expect(await run("Your AI credits balance is too low to continue.")).toMatch(/^Antigravity quota exceeded:/);
		expect(await run("Your organization is out of prepaid AI credits.")).toMatch(/^Antigravity quota exceeded:/);
		expect(await run("third-party quota reached")).toMatch(/^Antigravity quota exceeded:/);
		expect(await run("5-hour usage limit reached")).toMatch(/^Antigravity quota exceeded:/);
		expect(await run("Resource has been exhausted (e.g. check quota).")).toBe("Resource has been exhausted (e.g. check quota).");
	});

	test("extractDeduplicatedPiPrompt memoizes AGENTS.md check per cwd", () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-cwd-memo-"));
		const msgs: any[] = [
			{ role: "system", sections: { project_context: "FULL AGENTS CONTENT", docs: "Docs" } },
			{ role: "user", content: "hi", timestamp: 1 },
		];
		const first = extractDeduplicatedPiPrompt(msgs, undefined, tmpDir);
		expect(first).toContain("FULL AGENTS CONTENT");
		writeFileSync(join(tmpDir, "AGENTS.md"), "# late file");
		const second = extractDeduplicatedPiPrompt(msgs, undefined, tmpDir);
		expect(second).toBe(first);
	});

	test("extractDeduplicatedPiPrompt strips <model> section and fallback tag so model switches stay prompt-stable", () => {
		const heliumSys: any = {
			role: "system",
			sections: {
				preamble: "# Coding agent",
				model: "<model>\nYou are powered by Gemini Helium.\n</model>",
				docs: "<docs>Docs</docs>",
			},
		};
		const neonSys: any = {
			role: "system",
			sections: {
				preamble: "# Coding agent",
				model: "<model>\nYou are powered by Gemini Neon.\n</model>",
				docs: "<docs>Docs</docs>",
			},
		};
		const a = extractDeduplicatedPiPrompt([heliumSys], undefined, "/tmp/nonexistent", {
			agyHeadings: new Set(),
			agySkills: new Set(),
			hasProjectAgentsMd: false,
		});
		const b = extractDeduplicatedPiPrompt([neonSys], undefined, "/tmp/nonexistent", {
			agyHeadings: new Set(),
			agySkills: new Set(),
			hasProjectAgentsMd: false,
		});
		expect(a).toBe(b);
		expect(a).not.toContain("Gemini Helium");
		expect(a).not.toContain("<model>");

		const fallback = extractDeduplicatedPiPrompt(
			[{ role: "user", content: "hi", timestamp: 1 }],
			"Intro\n\n<model>\nYou are powered by Gemini Neon.\n</model>\n\nTail",
			"/tmp/nonexistent",
		);
		expect(fallback).toBe("Intro\n\nTail");
	});

	test("mid-session model switch preserves live ACP session, /tree + model switch uses session/fork, and aborted turns never clobber lastMessageId", async () => {
		tmpDir = mkdtempSync(join(tmpdir(), "agy-acp-switch-fork-"));
		const fakeAgent = join(tmpDir, "fake-switch-fork.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let newCount = 0;
let currentModel = "gemini-helium";

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.2" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/fork") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    if (msg.method === "session/new") newCount += 1;
    const sid = msg.method === "session/fork"
      ? "forked:" + (msg.params?._meta?.jetbrains?.air?.fork?.messageId || "end")
      : "live-" + newCount;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "gemini-helium", name: "Helium" },
              { value: "gemini-4-neon", name: "Neon" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "gemini-helium", name: "Helium" },
              { value: "gemini-4-neon", name: "Neon" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params?.prompt?.map((p) => p.text || "").join("") || "";
    if (text.includes("FAIL_ME")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-bad-99", content: { type: "text", text: "partial" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal", error: { message: "bad turn" } } });
      return;
    }
    const stepId = text.includes("Turn 2") ? "step-20" : text.includes("Forked") ? "step-30" : "step-10";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: stepId, content: { type: "text", text: sid + "|" + currentModel + "|new=" + newCount } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		const saved: any[] = [];
		const heliumModel: Model<any> = { ...TEST_MODEL, id: "gemini-helium", name: "Gemini Helium (AGY ACP)" };
		const neonModel: Model<any> = { ...TEST_MODEL, id: "gemini-4-neon", name: "Gemini Neon (AGY ACP)" };
		manager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
			onBindingSaved: (rec) => saved.push(rec),
		});

		const t1 = await manager
			.streamSimple(
				heliumModel,
				normalizeContext({
					systemPrompt: "Base\n<model>You are powered by Gemini Helium.</model>",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }],
				}),
				{ sessionId: "pi-sw-1" },
			)
			.result();
		expect((t1.content.find((b) => b.type === "text") as any).text).toBe("live-1|gemini-helium|new=1");
		expect(saved.at(-1)?.lastMessageId).toBe("step-10");

		// Switch model mid-session to Neon (system prompt <model> changes, must stay on live-1!)
		const t2 = await manager
			.streamSimple(
				neonModel,
				normalizeContext({
					systemPrompt: "Base\n<model>You are powered by Gemini Neon.</model>",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, t1, { role: "user", content: "Turn 2", timestamp: 2 }],
				}),
				{ sessionId: "pi-sw-1" },
			)
			.result();
		expect((t2.content.find((b) => b.type === "text") as any).text).toBe("live-1|gemini-4-neon|new=1");
		expect(saved.at(-1)?.lastMessageId).toBe("step-20");

		// Failed turn must NOT clobber lastMessageId
		const tFail = await manager
			.streamSimple(
				neonModel,
				normalizeContext({
					systemPrompt: "Base\n<model>You are powered by Gemini Neon.</model>",
					tools: SAMPLE_TOOLS,
					messages: [
						{ role: "user", content: "Turn 1", timestamp: 1 },
						t1,
						{ role: "user", content: "Turn 2", timestamp: 2 },
						t2,
						{ role: "user", content: "FAIL_ME", timestamp: 3 },
					],
				}),
				{ sessionId: "pi-sw-1" },
			)
			.result();
		expect(tFail.stopReason).toBe("error");
		expect(saved.at(-1)?.lastMessageId).toBe("step-20");

		// Simulate /tree rewind back to Turn 1 + switch model to Neon -> must call session/fork at step-10
		await manager.resetSession("pi-sw-1");
		manager.restoreBinding(saved[0], { mustFork: true, targetSessionId: "pi-sw-1" });
		const tFork = await manager
			.streamSimple(
				neonModel,
				normalizeContext({
					systemPrompt: "Base\n<model>You are powered by Gemini Neon.</model>",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, t1, { role: "user", content: "Forked Q", timestamp: 4 }],
				}),
				{ sessionId: "pi-sw-1" },
			)
			.result();
		expect((tFork.content.find((b) => b.type === "text") as any).text).toBe("forked:step-10|gemini-4-neon|new=1");
	});

	test("hasDivergedAcpSession detects when an ACP session advanced on another branch", () => {
		const entries = [
			{
				id: "e1",
				type: "custom",
				customType: "agy-acp-binding",
				data: { acpSessionId: "acp-1", syncedCount: 2, lastMessageId: "step-4" },
			},
			{
				id: "e2",
				type: "custom",
				customType: "agy-acp-binding",
				data: { acpSessionId: "acp-1", syncedCount: 4, lastMessageId: "step-7" },
			},
		];
		expect(hasDivergedAcpSession(entries, "e1", "acp-1", 2, "step-4")).toBe(true);
		expect(hasDivergedAcpSession(entries, "e2", "acp-1", 4, "step-7")).toBe(false);
		expect(hasDivergedAcpSession([entries[0]!], "e1", "acp-1", 2, "step-4")).toBe(false);
	});
});

describe("AgyKeepAlive (Neon & Helium background-wait cache warmer)", () => {
	let kaTmpDir: string | undefined;
	let kaManager: AgyAcpManager | undefined;

	afterEach(async () => {
		if (kaManager) {
			await kaManager.shutdown();
			kaManager = undefined;
		}
		if (kaTmpDir) {
			rmSync(kaTmpDir, { recursive: true, force: true });
			kaTmpDir = undefined;
		}
	});

	const neonModel: Model<any> = {
		...TEST_MODEL,
		id: "gemini-4-neon",
		cost: resolveModelCost("gemini-4-neon"),
	};
	const heliumModel: Model<any> = {
		...TEST_MODEL,
		id: "gemini-helium",
		cost: resolveModelCost("gemini-helium"),
	};

	function createFakeClock() {
		let t = 1_000_000;
		const timers = new Map<number, { at: number; fire: () => void }>();
		let seq = 1;
		return {
			now: () => t,
			schedule: (fire: () => void, ms: number) => {
				const id = seq++;
				timers.set(id, { at: t + ms, fire });
				return () => {
					timers.delete(id);
				};
			},
			advance: async (ms: number) => {
				const target = t + ms;
				while (true) {
					let nextId: number | undefined;
					let nextAt = Infinity;
					for (const [id, entry] of timers) {
						if (entry.at <= target && entry.at < nextAt) {
							nextAt = entry.at;
							nextId = id;
						}
					}
					if (nextId === undefined) break;
					const entry = timers.get(nextId)!;
					timers.delete(nextId);
					t = entry.at;
					entry.fire();
					await new Promise((r) => setTimeout(r, 0));
				}
				t = target;
			},
			pendingCount: () => timers.size,
		};
	}

	test("policies and ski-rental budgets match Neon, Helium, Hydrogen, Carbon, and skip Claude", () => {
		expect(agyKeepAlivePolicy("gemini-4-neon")).toMatchObject({ intervalMs: 600_000, deadlineMs: 840_000, minPromptTokens: 80_000, maxPings: 12 });
		expect(agyKeepAlivePolicy("gemini-helium")).toMatchObject({ intervalMs: 75_000, deadlineMs: 95_000, minPromptTokens: 100_000, maxPings: 12 });
		expect(agyKeepAlivePolicy("gemini-4-helium-high")).toMatchObject({ intervalMs: 75_000, maxPings: 12 });
		expect(agyKeepAlivePolicy("gemini-4-hydrogen")).toMatchObject({ intervalMs: 150_000, maxPings: 12 });
		expect(agyKeepAlivePolicy("claude-sonnet-5-5")).toBeUndefined();

		expect(agyPingBudget(heliumModel, 50_000, agyKeepAlivePolicy("gemini-helium")!)).toBe(0);
		expect(agyPingBudget(heliumModel, 100_000, agyKeepAlivePolicy("gemini-helium")!)).toBe(8);
		expect(agyPingBudget(heliumModel, 420_000, agyKeepAlivePolicy("gemini-helium")!)).toBe(11);
		expect(agyPingBudget(heliumModel, 520_000, agyKeepAlivePolicy("gemini-helium")!)).toBe(12);
		expect(agyPingBudget(neonModel, 70_000, agyKeepAlivePolicy("gemini-4-neon")!)).toBe(0);
		expect(agyPingBudget(neonModel, 300_000, agyKeepAlivePolicy("gemini-4-neon")!)).toBe(11);
		expect(agyPingBudget(neonModel, 520_000, agyKeepAlivePolicy("gemini-4-neon")!)).toBe(12);

		expect(isAgyKeepAliveDisabled({ PI_AGY_KEEPALIVE: "0" })).toBe(true);
		expect(isAgyKeepAliveDisabled({ PI_AGY_KEEPALIVE: "off" })).toBe(true);
		expect(isAgyKeepAliveDisabled({})).toBe(false);
	});

	test("fires only while background runs are active, respects budget, stops on miss/terminal, survives 0->1 flaps, and ignores idle sessions", async () => {
		const clock = createFakeClock();
		const pings: Array<{ sessionKey: string; modelId: string; at: number }> = [];
		const warmed: number[] = [];
		let nextOutcome: AgyPingResult = {
			kind: "hit",
			usage: { input: 2300, output: 12, cacheRead: 200_000, cacheWrite: 0, totalTokens: 202_312, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};

		const ka = new AgyKeepAlive({
			now: clock.now,
			schedule: clock.schedule,
			isDisabled: () => false,
			ping: async (sessionKey, model) => {
				pings.push({ sessionKey, modelId: model.id, at: clock.now() });
				return nextOutcome;
			},
			warmed: (_model, _usage, ttl) => warmed.push(ttl),
		});

		// Idle session (liveRuns = 0) must NEVER fire
		ka.onTurnEnd({ sessionKey: "s1", model: heliumModel, promptTokens: 200_000 });
		await clock.advance(300_000);
		expect(pings).toHaveLength(0);

		// Background delegate starts -> fires at 75s intervals
		ka.onTurnEnd({ sessionKey: "s1", model: heliumModel, promptTokens: 200_000 });
		ka.onBackgroundRuns(2);
		await clock.advance(75_000);
		expect(pings).toHaveLength(1);
		expect(warmed).toHaveLength(1);
		await clock.advance(75_000);
		expect(pings).toHaveLength(2);
		expect(warmed).toHaveLength(2);

		// Cold cache miss stops further pings immediately (never loop-burns quota)
		nextOutcome = {
			kind: "miss",
			usage: { input: 205_000, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 205_012, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		await clock.advance(75_000);
		expect(pings).toHaveLength(3);
		expect(warmed).toHaveLength(2);
		await clock.advance(300_000);
		expect(pings).toHaveLength(3);

		// Terminal refusal/quota error abandons immediately with zero retries and no refund
		const termClock = createFakeClock();
		let termCalls = 0;
		const termKa = new AgyKeepAlive({
			now: termClock.now,
			schedule: termClock.schedule,
			isDisabled: () => false,
			ping: async () => {
				termCalls++;
				return { kind: "terminal" };
			},
			warmed: () => {},
		});
		termKa.onTurnEnd({ sessionKey: "s-term", model: heliumModel, promptTokens: 200_000 });
		termKa.onBackgroundRuns(1);
		await termClock.advance(300_000);
		expect(termCalls).toBe(1);
		expect(termKa.getStatus().armed).toBe(false);

		// Unsolicited server "cancelled" (without local abort) must abandon immediately, never 0ms-burst budget
		const unsolClock = createFakeClock();
		let unsolCalls = 0;
		const unsolKa = new AgyKeepAlive({
			now: unsolClock.now,
			schedule: unsolClock.schedule,
			isDisabled: () => false,
			ping: async () => {
				unsolCalls++;
				return { kind: "cancelled" };
			},
			warmed: () => {},
		});
		unsolKa.onTurnEnd({ sessionKey: "s-unsol", model: heliumModel, promptTokens: 200_000 });
		unsolKa.onBackgroundRuns(1);
		await unsolClock.advance(300_000);
		expect(unsolCalls).toBe(1);
		expect(unsolKa.getStatus().armed).toBe(false);

		// Brief 0->1->0->1 background-run flap while a ping is settling must NOT falsely abandon
		const flapClock = createFakeClock();
		let releaseFirstPing!: () => void;
		let flapCalls = 0;
		let flapWarmed = 0;
		const flapKa = new AgyKeepAlive({
			now: flapClock.now,
			schedule: flapClock.schedule,
			isDisabled: () => false,
			ping: async (_sk, _m, sig) => {
				flapCalls++;
				if (flapCalls === 1) {
					await new Promise<void>((r) => {
						releaseFirstPing = r;
					});
					return sig.aborted ? { kind: "cancelled" } : { kind: "hit", usage: (nextOutcome as any).usage };
				}
				return {
					kind: "hit",
					usage: { input: 2300, output: 12, cacheRead: 200_000, cacheWrite: 0, totalTokens: 202_312, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
			},
			warmed: () => {
				flapWarmed++;
			},
		});
		flapKa.onTurnEnd({ sessionKey: "s-flap", model: heliumModel, promptTokens: 200_000 });
		flapKa.onBackgroundRuns(1);
		await flapClock.advance(75_000);
		expect(flapCalls).toBe(1);
		flapKa.onBackgroundRuns(0);
		flapKa.onBackgroundRuns(1);
		// Must not start ping #2 while ping #1 is still settling
		expect(flapCalls).toBe(1);
		releaseFirstPing();
		await new Promise((r) => setTimeout(r, 0));
		await flapClock.advance(1_000);
		expect(flapCalls).toBe(2);
		expect(flapWarmed).toBe(1);
		expect(flapKa.getStatus().armed).toBe(true);

		// New turn resets budget; stopping background runs cancels timer
		nextOutcome = {
			kind: "hit",
			usage: { input: 2300, output: 12, cacheRead: 200_000, cacheWrite: 0, totalTokens: 202_312, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		ka.onTurnEnd({ sessionKey: "s1", model: neonModel, promptTokens: 300_000 });
		ka.onBackgroundRuns(1);
		expect(ka.getStatus().armed).toBe(true);
		ka.onBackgroundRuns(0);
		expect(ka.getStatus().armed).toBe(false);
		await clock.advance(1_000_000);
		expect(pings).toHaveLength(3);

		// Late timer past deadline (e.g. laptop sleep) abandons without firing
		const lateClock = createFakeClock();
		const latePings: number[] = [];
		let savedFire: (() => void) | undefined;
		const lateKa = new AgyKeepAlive({
			now: lateClock.now,
			schedule: (fire) => {
				savedFire = fire;
				return () => {
					savedFire = undefined;
				};
			},
			isDisabled: () => false,
			ping: async () => {
				latePings.push(lateClock.now());
				return nextOutcome;
			},
			warmed: () => {},
		});
		lateKa.onTurnEnd({ sessionKey: "s2", model: heliumModel, promptTokens: 200_000 });
		lateKa.onBackgroundRuns(1);
		await lateClock.advance(100_000); // > 95s deadline before timer executes
		savedFire?.();
		await new Promise((r) => setTimeout(r, 0));
		expect(latePings).toHaveLength(0);

		// Transient failure retries once halfway to deadline, then abandons on second failure
		const retryClock = createFakeClock();
		let failCalls = 0;
		const retryKa = new AgyKeepAlive({
			now: retryClock.now,
			schedule: retryClock.schedule,
			isDisabled: () => false,
			ping: async () => {
				failCalls++;
				return { kind: "transient" };
			},
			warmed: () => {},
		});
		retryKa.onTurnEnd({ sessionKey: "s3", model: heliumModel, promptTokens: 200_000 });
		retryKa.onBackgroundRuns(1);
		await retryClock.advance(120_000);
		expect(failCalls).toBe(2);
	});

	test("pingSession warms without mutating lastMessageId/syncedCount and serializes cleanly when a real turn arrives mid-ping", async () => {
		kaTmpDir = mkdtempSync(join(tmpdir(), "agy-acp-keepalive-"));
		const fakeAgent = join(kaTmpDir, "fake-keepalive.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activePingTimer = null;
let activePingId = null;
let pingCount = 0;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.2" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ka-acp-1",
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-helium", options: [{ value: "gemini-helium", name: "Helium" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/fork") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "forked-" + (msg.params?._meta?.jetbrains?.air?.fork?.messageId || "none"),
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-helium", options: [{ value: "gemini-helium", name: "Helium" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/cancel") {
    if (activePingTimer && activePingId !== null) {
      clearTimeout(activePingTimer);
      activePingTimer = null;
      const cid = activePingId;
      activePingId = null;
      send({ jsonrpc: "2.0", id: cid, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    if (text.includes("Cache keepalive ping")) {
      pingCount += 1;
      if (pingCount === 2) {
        // Slow second ping to test mid-ping cancellation race when a real prompt arrives!
        activePingId = msg.id;
        activePingTimer = setTimeout(() => {
          activePingTimer = null;
          activePingId = null;
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 500);
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 202_312,
            size: 1_048_576,
            _meta: { antigravity: { turnUsage: { inputTokens: 2300, outputTokens: 12, cachedReadTokens: 200_000, cachedWriteTokens: 0, thoughtTokens: 6, totalTokens: 202_312 } } },
          },
        },
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-ping-999", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "usage_update",
          used: 200_000,
          size: 1_048_576,
          _meta: { antigravity: { turnUsage: { inputTokens: 200_000, outputTokens: 40, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 200_040 } } },
        },
      },
    });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "step-real-10", content: { type: "text", text: "real:" + sid + ":" + text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);

		let savedRecord: any;
		kaManager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
			onBindingSaved: (rec) => {
				savedRecord = rec;
			},
		});

		const t1 = await kaManager
			.streamSimple(
				heliumModel,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Turn 1", timestamp: 1 }] }),
				{ sessionId: "pi-ka-1" },
			)
			.result();
		expect(savedRecord?.lastMessageId).toBe("step-real-10");
		expect(kaManager.getSnapshot("pi-ka-1").lastContextUsed).toBe(200_000);

		// Model mismatch returns terminal without touching ACP
		expect(await kaManager.pingSession("pi-ka-1", neonModel)).toEqual({ kind: "terminal" });
		expect(kaManager.getSnapshot("pi-ka-1").lastTurnOk).toBe(true);
		expect(kaManager.getSnapshot("pi-ka-1").lastRequestAt).toBeGreaterThan(0);

		// Ping #1 succeeds with 98.9% cache hit and must NOT overwrite lastMessageId
		const ping1 = await kaManager.pingSession("pi-ka-1", heliumModel);
		expect(ping1.kind).toBe("hit");
		if (ping1.kind === "hit") {
			expect(ping1.usage.cacheRead).toBe(200_000);
			expect(ping1.usage.cost.total).toBeGreaterThan(0);
		}
		expect(savedRecord?.lastMessageId).toBe("step-real-10");

		// Ping #2 is slow -> real Turn 2 arrives mid-ping -> must cancel ping cleanly and finish on same session!
		const slowPingPromise = kaManager.pingSession("pi-ka-1", heliumModel);
		await new Promise((r) => setTimeout(r, 20));
		const t2 = await kaManager
			.streamSimple(
				heliumModel,
				normalizeContext({
					systemPrompt: "Sys",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, t1, { role: "user", content: "Turn 2", timestamp: 2 }],
				}),
				{ sessionId: "pi-ka-1" },
			)
			.result();
		const slowPingRes = await slowPingPromise;
		expect(slowPingRes).toEqual({ kind: "cancelled" });
		expect(t2.stopReason).toBe("stop");
		expect((t2.content.find((b) => b.type === "text") as any).text).toBe("real:ka-acp-1:Turn 2");
		// Verify AGY_KEEPALIVE_PROMPT constant stays non-empty
		expect(AGY_KEEPALIVE_PROMPT).toContain("ok");
	});

	test("pingSession treats omitted turnUsage as miss and quota/refusal as terminal", async () => {
		kaTmpDir = mkdtempSync(join(tmpdir(), "agy-acp-ka-term-"));
		const fakeAgent = join(kaTmpDir, "fake-ka-term.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pingNo = 0;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.2" },
        agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ka-term-1",
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-helium", options: [{ value: "gemini-helium", name: "Helium" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    if (text.includes("Cache keepalive ping")) {
      pingNo += 1;
      if (pingNo === 1) {
        // Cumulative result.usage WITHOUT turnUsage must return miss, never fake hit
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 200_000, cachedReadTokens: 1_000_000, outputTokens: 10, totalTokens: 200_010 } } });
        return;
      }
      // Refusal / quota error must return terminal
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal", error: { message: "5-hour usage limit reached" } } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: { type: "text", text: "ok" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);
		kaManager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
		});
		await kaManager
			.streamSimple(
				heliumModel,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Turn 1", timestamp: 1 }] }),
				{ sessionId: "pi-ka-term" },
			)
			.result();
		const r1 = await kaManager.pingSession("pi-ka-term", heliumModel);
		expect(r1.kind).toBe("miss");
		const r2 = await kaManager.pingSession("pi-ka-term", heliumModel);
		expect(r2).toEqual({ kind: "terminal" });
	});
});

describe("warm-cache ACP compaction & 1.6.3 unavailable-model guards", () => {
	let cmpTmpDir: string | undefined;
	let cmpManager: AgyAcpManager | undefined;
	const heliumModel: Model<any> = {
		...TEST_MODEL,
		id: "gemini-helium",
		cost: resolveModelCost("gemini-helium"),
	};

	afterEach(async () => {
		if (cmpManager) {
			await cmpManager.shutdown();
			cmpManager = undefined;
		}
		if (cmpTmpDir) {
			rmSync(cmpTmpDir, { recursive: true, force: true });
			cmpTmpDir = undefined;
		}
	});

	test("agyWarmCompactionBlocker validates freshness, model, hard cap, and branch coverage", () => {
		const now = 1_000_000;
		const baseSnap = {
			alive: true,
			attached: true,
			sessionId: "acp-1",
			currentModel: "gemini-helium",
			bridgedTools: 10,
			lastContextUsed: 740_000,
			lastRequestAt: now - 10_000,
			lastWarmAt: now - 10_000,
			lastTurnOk: true,
		};
		const branchEntries = [
			{ id: "e1", type: "message", message: { role: "user" } },
			{ id: "e2", type: "message", message: { role: "assistant" } },
			{ id: "e3", type: "message", message: { role: "user" } },
			{ id: "e4", type: "custom", customType: "agy-acp-binding", data: { acpSessionId: "acp-1" } },
			{ id: "e5", type: "message", message: { role: "assistant" } },
			{ id: "e6", type: "custom_message" },
		];

		expect(
			agyWarmCompactionBlocker({
				snap: baseSnap,
				modelId: "gemini-helium",
				reason: "threshold",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: {},
			}),
		).toBeUndefined();

		// Trailing unsynced message AFTER firstKeptEntryId is kept verbatim, not summarized -> still allowed
		expect(
			agyWarmCompactionBlocker({
				snap: baseSnap,
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e6",
				now,
				env: {},
			}),
		).toBeUndefined();

		expect(
			agyWarmCompactionBlocker({
				snap: baseSnap,
				modelId: "gemini-helium",
				reason: "overflow",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: {},
			}),
		).toBe("overflow recovery");

		expect(
			agyWarmCompactionBlocker({
				snap: { ...baseSnap, currentModel: "gemini-4-neon" },
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: {},
			}),
		).toBe("active model differs from ACP session");

		expect(
			agyWarmCompactionBlocker({
				snap: { ...baseSnap, lastWarmAt: now - 120_000, lastRequestAt: now - 120_000 },
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: {},
			}),
		).toBe("cache entry likely expired");

		// PI_CACHE_COMPACTION_MAX_AGE_SEC overrides default deadline
		expect(
			agyWarmCompactionBlocker({
				snap: { ...baseSnap, lastWarmAt: now - 120_000, lastRequestAt: now - 120_000 },
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: { PI_CACHE_COMPACTION_MAX_AGE_SEC: "300" },
			}),
		).toBeUndefined();

		// Near AGY 75% hard clamp (786,432 - 10,000 = 776,432) must bail out
		expect(
			agyWarmCompactionBlocker({
				snap: { ...baseSnap, lastContextUsed: 778_000 },
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries,
				firstKeptEntryId: "e3",
				now,
				env: {},
			}),
		).toBe("context already near AGY auto-compact ceiling");

		// Unsynced message strictly before firstKeptEntryId must bail out
		const withUnsynced = [
			...branchEntries,
			{ id: "e7", type: "message", message: { role: "user" } },
			{ id: "e8", type: "message", message: { role: "assistant" } },
		];
		expect(
			agyWarmCompactionBlocker({
				snap: baseSnap,
				modelId: "gemini-helium",
				reason: "manual",
				aborted: false,
				branchEntries: withUnsynced,
				firstKeptEntryId: "e8",
				now,
				env: {},
			}),
		).toBe("unsynced messages to summarize");
	});

	test("compactSession runs warm on attached ACP session, rejects tools/invalid replies, forks cleanly after failed compaction, and detects 1.6.3 unavailable-model errors", async () => {
		cmpTmpDir = mkdtempSync(join(tmpdir(), "agy-acp-compact-"));
		const fakeAgent = join(cmpTmpDir, "fake-compact.mjs");
		writeFileSync(
			fakeAgent,
			`
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let nextSess = 1;
let compactAttempt = 0;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.4" },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {}, close: {} },
          _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/fork") {
    const sid = (msg.method === "session/fork" ? "fork-" : "sess-") + nextSess++;
    const mcp = msg.params?.mcpServers?.[0];
    if (mcp) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: mcp.headers[0].value },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).catch(() => {});
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-helium", options: [{ value: "gemini-helium", name: "Helium" }] }],
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    if (text.includes("UNAVAILABLE_TRIGGER")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "This model is unavailable for your account or license." } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { totalTokens: 0 } } });
      return;
    }
    if (text.includes("Cache keepalive ping")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 400_100,
            size: 1_048_576,
            _meta: { antigravity: { turnUsage: { inputTokens: 2300, outputTokens: 8, cachedReadTokens: 397_800, totalTokens: 400_108 } } },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text.includes("CHECKPOINT_SUMMARY")) {
      compactAttempt += 1;
      if (compactAttempt === 1) {
        // Attempt 1: bad summary without ## Goal -> must detach & mark mustFork
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Not a valid checkpoint" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      if (compactAttempt === 2) {
        // Attempt 2: tries to call a tool -> must reject
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", name: "read_file" } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## Goal\\nFoo" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      // Attempt 3: warm 99.5% cached valid summary!
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            used: 735_000,
            size: 1_048_576,
            _meta: { antigravity: { turnUsage: { inputTokens: 2500, outputTokens: 1200, cachedReadTokens: 731_300, thoughtTokens: 400, totalTokens: 735_000 } } },
          },
        },
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## Goal\\nShip warm compaction\\n\\n## Progress\\n### Done\\n- [x] Tested" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "usage_update",
          used: 400_000,
          size: 1_048_576,
          _meta: { antigravity: { turnUsage: { inputTokens: 400_000, outputTokens: 20, cachedReadTokens: 0, totalTokens: 400_020 } } },
        },
      },
    });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "msg-" + sid, content: { type: "text", text: "ok:" + sid } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
		);

		let lastSavedBinding: any;
		cmpManager = new AgyAcpManager({
			clientFactory: (opts) => new AcpClient({ ...opts, binary: process.execPath, args: [fakeAgent] }),
			onBindingSaved: (rec) => {
				lastSavedBinding = rec;
			},
		});

		// Turn 1 establishes sess-1 and sets lastWarmAt
		const t1 = await cmpManager
			.streamSimple(
				heliumModel,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "Turn 1", timestamp: 1 }] }),
				{ sessionId: "pi-cmp" },
			)
			.result();
		expect(t1.stopReason).toBe("stop");
		expect(lastSavedBinding?.mustFork).toBeUndefined();
		const initialWarmAt = cmpManager.getSnapshot("pi-cmp").lastWarmAt ?? 0;
		expect(initialWarmAt).toBeGreaterThan(0);

		// Keep-alive hit refreshes lastWarmAt
		await new Promise((r) => setTimeout(r, 15));
		const pingRes = await cmpManager.pingSession("pi-cmp", heliumModel);
		expect(pingRes.kind).toBe("hit");
		expect((cmpManager.getSnapshot("pi-cmp").lastWarmAt ?? 0)).toBeGreaterThan(initialWarmAt);

		// Attempt 1: validation fails -> detaches sess-1 and persists mustFork for restart safety
		const bad = await cmpManager.compactSession("pi-cmp", heliumModel, "CHECKPOINT_SUMMARY", {
			validate: (txt) => (txt.includes("## Goal") ? undefined : "missing goal"),
		});
		expect(bad).toEqual({ ok: false, reason: "missing goal" });
		expect(cmpManager.getSnapshot("pi-cmp").attached).toBe(false);
		expect(lastSavedBinding?.mustFork).toBe(true);
		expect(lastSavedBinding?.lastMessageId).toBe("msg-sess-1");

		// Next real turn MUST fork cleanly (fork-2) instead of reusing polluted sess-1!
		const t2 = await cmpManager
			.streamSimple(
				heliumModel,
				normalizeContext({
					systemPrompt: "Sys",
					tools: SAMPLE_TOOLS,
					messages: [{ role: "user", content: "Turn 1", timestamp: 1 }, t1, { role: "user", content: "Turn 2", timestamp: 2 }],
				}),
				{ sessionId: "pi-cmp" },
			)
			.result();
		expect((t2.content.find((b) => b.type === "text") as any).text).toBe("ok:fork-2");

		// Attempt 2: model attempts a tool call -> must reject
		const toolReject = await cmpManager.compactSession("pi-cmp", heliumModel, "CHECKPOINT_SUMMARY");
		expect(toolReject).toEqual({ ok: false, reason: "summary request attempted to call a tool" });

		// Turn 3 forks to fork-3, then Attempt 3 succeeds with 99.5% warm cache!
		const t3 = await cmpManager
			.streamSimple(
				heliumModel,
				normalizeContext({
					systemPrompt: "Sys",
					tools: SAMPLE_TOOLS,
					messages: [
						{ role: "user", content: "Turn 1", timestamp: 1 },
						t1,
						{ role: "user", content: "Turn 2", timestamp: 2 },
						t2,
						{ role: "user", content: "Turn 3", timestamp: 3 },
					],
				}),
				{ sessionId: "pi-cmp" },
			)
			.result();
		expect((t3.content.find((b) => b.type === "text") as any).text).toBe("ok:fork-3");

		const good = await cmpManager.compactSession("pi-cmp", heliumModel, "CHECKPOINT_SUMMARY", {
			validate: (txt) => (txt.includes("## Goal") ? undefined : "missing goal"),
		});
		expect(good.ok).toBe(true);
		if (good.ok) {
			expect(good.acpSessionId).toBe("fork-3");
			expect(good.text).toContain("## Goal");
			expect(good.usage.cacheRead).toBe(731_300);
			expect(good.usage.input).toBe(2_500);
			expect(good.usage.cost.total).toBeGreaterThan(0);
		}
		expect(cmpManager.getSnapshot("pi-cmp").attached).toBe(false);

		// AGY 1.6.3 unavailable-model error with totalTokens=0 is classified as non-retryable error
		const unavail = await cmpManager
			.streamSimple(
				heliumModel,
				normalizeContext({ systemPrompt: "Sys", tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "UNAVAILABLE_TRIGGER", timestamp: 4 }] }),
				{ sessionId: "pi-unavail" },
			)
			.result();
		expect(unavail.stopReason).toBe("error");
		expect(unavail.errorMessage).toContain("Antigravity model unavailable:");
	});
});
