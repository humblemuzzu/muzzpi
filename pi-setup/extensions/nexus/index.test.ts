import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nexusExtension from "./index";

const ORIGINAL = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	AGENT: process.env.PI_CODING_AGENT_DIR,
};

afterEach(() => {
	for (const [key, value] of [
		["PATH", ORIGINAL.PATH],
		["HOME", ORIGINAL.HOME],
		["PI_CODING_AGENT_DIR", ORIGINAL.AGENT],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const STATUS_JSON = JSON.stringify({
	auth: { signedIn: true, email: "muz@example.com", accountId: "acct-1" },
	activeKeySource: "stored",
	keyExpiresAt: "2027-01-01T00:00:00Z",
	environment: { cliVersion: "0.12.9" },
	backendLabel: "macOS keychain",
	residency: { value: "global", inferenceHost: "api.fireworks.ai" },
});

function fakeNexus(): void {
	const dir = mkdtempSync(join(tmpdir(), "nexus-bin-"));
	const bin = join(dir, "nexus");
	writeFileSync(
		bin,
		`#!/bin/sh
case "$1" in
  status) printf '%s' '${STATUS_JSON}' ;;
  key) [ "$2" = "export" ] && printf 'fw_nexus_test' ;;
  model) printf 'auto\\naccounts/fireworks/routers/glm-latest\\n' ;;
esac
`,
	);
	chmodSync(bin, 0o755);
	process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
}

function scratchAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nexus-agent-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	return dir;
}

function scratchHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "nexus-home-"));
	process.env.HOME = dir;
	return dir;
}

const assistant = (fields: Record<string, unknown> = {}) => ({
	role: "assistant",
	provider: "fireworks",
	model: "auto",
	responseModel: "glm-5p3",
	stopReason: "stop",
	...fields,
});

function load(fields: { branch?: unknown[]; model?: { provider: string; id: string }; hasUI?: boolean; mode?: string; apiKey?: string } = {}) {
	let command: any;
	const commands = new Map<string, any>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const statuses: [string, string | undefined][] = [];
	const notes: [string, string | undefined][] = [];
	let currentModel = fields.model ?? { provider: "fireworks", id: "auto" };
	const branch = fields.branch ?? [{ type: "message", message: assistant() }];
	nexusExtension({
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, options: unknown) => {
			commands.set(name, options);
			if (name === "nexus") command = options;
		},
	} as any);
	const ctx = {
		hasUI: fields.hasUI ?? true,
		mode: fields.mode ?? "tui",
		get model() {
			return currentModel;
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-1" },
		modelRegistry: {
			getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
			find: (provider: string, id: string) => (provider === "fireworks" && id === "auto" ? { provider, id } : undefined),
			refresh: async () => ({ aborted: false, errors: new Map() }),
			...(fields.apiKey
				? { getApiKeyForProvider: async (provider: string) => (provider === "fireworks" ? fields.apiKey : undefined) }
				: {}),
		},
		ui: {
			notify: (text: string, level?: string) => notes.push([text, level]),
			setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
		},
	};
	return {
		run: (args: string) => command.handler(args, ctx),
		runCommand: (name: string, args: string) => commands.get(name)?.handler(args, ctx),
		complete: command.getArgumentCompletions,
		completeCommand: (name: string, prefix: string) => commands.get(name)?.getArgumentCompletions?.(prefix),
		emit: (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx),
		setModel: (model: { provider: string; id: string }) => {
			currentModel = model;
		},
		statuses,
		notes,
	};
}

describe("/nexus", () => {
	test("an unknown word is an error listing the real ones", async () => {
		const ext = load();
		await ext.run("strat");
		expect(ext.notes).toEqual([['/nexus has no "strat". Try: status, models, connect, or /nexus on its own for the menu.', "error"]]);
	});

	test("completions offer the words with what each does", () => {
		const items = load().complete("c");
		expect(items.map((item: any) => item.value)).toEqual(["connect"]);
		expect(items[0].description).toContain("auth.json");
	});

	test("on its own without a screen it prints the menu as text", async () => {
		process.env.PI_CODING_AGENT_DIR = scratchAgentDir();
		const ext = load({ hasUI: false, mode: "rpc" });
		await ext.run("");
		const menu = ext.notes.at(-1)![0];
		expect(menu).toContain("Nexus · Fireworks");
		expect(menu).toContain("/nexus connect");
	});

	test("status shows sign-in, expiry, and the pi side", async () => {
		fakeNexus();
		const ext = load();
		await ext.run("status");
		const report = ext.notes.at(-1)![0];
		expect(report).toContain("Nexus CLI v0.12.9 · Nexus: signed in as muz@example.com (acct-1)");
		expect(report).toContain("expires");
		expect(report).toContain("fireworks/auto present");
		expect(report).toContain("configured (stored)");
	});

	test("models prints the Nexus coding list", async () => {
		fakeNexus();
		const ext = load();
		await ext.run("models");
		expect(ext.notes.at(-1)![0]).toContain("accounts/fireworks/routers/glm-latest");
	});

	test("connect saves the key from Nexus CLI into pi's auth.json", async () => {
		fakeNexus();
		const dir = scratchAgentDir();
		const ext = load();
		await ext.run("connect");
		const saved = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
		expect(saved.fireworks).toEqual({ type: "api_key", key: "fw_nexus_test", managedBy: "muzzpi-nexus" });
		expect(statSync(join(dir, "auth.json")).mode & 0o777).toBe(0o600);
		expect(ext.notes.at(-1)![0]).toContain("saved from Nexus CLI");
	});
});

describe("/rate", () => {
	test("completions suggest good and bad, and missing words print the usage line", async () => {
		const ext = load();
		expect(ext.completeCommand("rate", "").map((item: any) => item.value)).toEqual(["good", "bad"]);
		await ext.runCommand("rate", "");
		expect(ext.notes.at(-1)).toEqual([
			"Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).",
			"warning",
		]);
		expect(ext.completeCommand("rate", "good because")).toBeNull();
	});
});

describe("Nexus footer and headers", () => {
	test("session_start paints the served model, and leaving Fireworks clears it", async () => {
		const ext = load();
		const served = () => ext.statuses.filter(([key]) => key === "nexus-auto").at(-1);
		await ext.emit("session_start");
		expect(served()).toEqual(["nexus-auto", "Nexus Auto → glm-5p3"]);
		ext.setModel({ provider: "deepseek", id: "deepseek-flash" });
		ext.emit("model_select", { model: { provider: "deepseek", id: "deepseek-flash" } });
		expect(served()).toEqual(["nexus-auto", undefined]);
	});

	test("a streamed answer names the served model before it ends", () => {
		const ext = load();
		ext.emit("message_update", { message: assistant({ responseModel: "claude-opus-5-5" }) });
		expect(ext.statuses.filter(([key]) => key === "nexus-auto").at(-1)).toEqual(["nexus-auto", "Nexus Auto → claude-opus-5-5"]);
	});

	test("a direct Fireworks model shows itself with the turn's generated tokens per second", async () => {
		const id = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
		const ext = load({ branch: [], model: { provider: "fireworks", id, name: "deepseek-flash-UF✨" } });
		ext.emit("before_provider_request");
		await Bun.sleep(120);
		ext.emit("message_end", { message: { role: "assistant", provider: "fireworks", model: id, stopReason: "stop", usage: { output: 600 } } });
		const line = ext.statuses.filter(([key]) => key === "nexus-auto").at(-1)![1]!;
		expect(line).toMatch(/^deepseek-flash-UF✨ · [0-9,]+ t\/s$/);
		const tps = Number(line.match(/· ([0-9,]+) t\/s/)![1].replace(/,/g, ""));
		expect(tps).toBeGreaterThan(500);
		expect(tps).toBeLessThan(20000);
	});

	test("a turn from another provider clears the Nexus line", async () => {
		const ext = load();
		ext.emit("message_update", { message: assistant({ responseModel: "glm-5p3" }) });
		ext.setModel({ provider: "deepseek", id: "deepseek-flash" });
		ext.emit("model_select", { model: { provider: "deepseek", id: "deepseek-flash" } });
		await ext.emit("message_end", { message: { role: "assistant", provider: "deepseek", model: "deepseek-flash", stopReason: "stop" } });
		expect(ext.statuses.filter(([key]) => key === "nexus-auto").at(-1)).toEqual(["nexus-auto", undefined]);
	});

	test("the Ultra-fast badge shows only while the Fireworks provider is in use", async () => {
		const realFetch = globalThis.fetch;
		const now = Date.now();
		globalThis.fetch = (async (url: string | URL | Request) => {
			if (String(url).endsWith("/verifyApiKey")) {
				return new Response("", { status: 200, headers: { "x-fireworks-account-id": "accounts/acct-1" } });
			}
			return new Response(
				JSON.stringify({
					featureAvailable: true,
					readTime: new Date(now).toISOString(),
					activeWindow: {
						startTime: new Date(now - 1_000).toISOString(),
						endTime: new Date(now + 3_600_000).toISOString(),
					},
				}),
				{ status: 200 },
			);
		}) as typeof fetch;
		const ext = load({ apiKey: "fw_test_key" });
		const badge = () => ext.statuses.filter(([key]) => key === "nexus-ultrafast").at(-1);
		try {
			await ext.emit("session_start");
			for (let i = 0; i < 50 && !badge()?.[1]; i++) await Bun.sleep(10);
			expect(badge()?.[1]).toBe("ϟ Ultra-fast 100%, 1h 00m left");

			ext.setModel({ provider: "deepseek", id: "deepseek-flash" });
			ext.emit("model_select", { model: { provider: "deepseek", id: "deepseek-flash" } });
			expect(badge()).toEqual(["nexus-ultrafast", undefined]);

			ext.setModel({ provider: "fireworks", id: "auto" });
			ext.emit("model_select", { model: { provider: "fireworks", id: "auto" } });
			expect(badge()?.[1]).toBe("ϟ Ultra-fast 100%, 1h 00m left");
		} finally {
			ext.emit("session_shutdown");
			globalThis.fetch = realFetch;
		}
	});

	test("saved provider keys become headers for Fireworks requests, never overriding set ones", () => {
		const home = scratchHome();
		mkdirSync(join(home, ".nexus"), { recursive: true });
		writeFileSync(join(home, ".nexus", "config.json"), JSON.stringify({ anthropicApiKey: "sk-ant-1", openaiApiKey: "sk-2" }));
		const ext = load();
		const headers: Record<string, string | null> = { authorization: "Bearer fw_x", "x-anthropic-api-key": "mine" };
		ext.emit("before_provider_headers", { headers });
		expect(headers["x-anthropic-api-key"]).toBe("mine");
		expect(headers["x-openai-api-key"]).toBe("sk-2");
		expect(headers.authorization).toBe("Bearer fw_x");

		ext.setModel({ provider: "deepseek", id: "deepseek-flash" });
		const other: Record<string, string | null> = {};
		ext.emit("before_provider_headers", { headers: other });
		expect(other).toEqual({});
	});
});
