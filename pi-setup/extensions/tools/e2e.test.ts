/**
 * e2e tests for the sub-agent tools: one `pi --mode json -p --no-session` per test, real models (~$2.30 a run, mostly the default parent).
 * An agent tool returns a background launch at once; its answer arrives later as an agent-result message,
 * which a `-p` run waits for. Each test checks the launch, the finished run and its answer.
 *
 *   PI_E2E=1 bun test pi-setup/extensions/tools/e2e.test.ts      (PI_E2E_CWD overrides where pi runs)
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, afterAll } from "bun:test";
import { parseReviewMarkdown } from "./code-review";
import { AGENT_RESULT_TYPE } from "./lib/agent-channel";
import {
	E2E_CWD as CWD,
	E2E_ENABLED as ENABLED,
	finishedAgentRun,
	getToolCalls,
	getToolResults,
	payloadToolNames,
	runPi,
	type PiEvent,
} from "./lib/e2e-pi";

let tmuxAvailable = false;
try {
	const r = Bun.spawnSync(["tmux", "list-sessions"]);
	tmuxAvailable = r.exitCode === 0;
} catch {}

interface CostEntry {
	test: string;
	parent: number;
	subAgent: number;
	total: number;
	durationMs: number;
}

/** parent = the outer model's replies; subAgent = blocking tool results plus every background run reported. */
function getCosts(events: PiEvent[]): { parent: number; subAgent: number } {
	let parent = 0;
	let subAgent = 0;
	for (const e of events) {
		if (e.type === "message_end" && e.message?.role === "assistant") {
			parent += e.message.usage?.cost?.total ?? 0;
		}
		if (e.type === "message_end" && e.message?.customType === AGENT_RESULT_TYPE) {
			for (const run of e.message.details?.runs ?? []) subAgent += run.usage?.cost ?? 0;
		}
		if (e.type === "tool_execution_end") {
			subAgent += e.result?.details?.usage?.cost ?? 0;
		}
	}
	return { parent, subAgent };
}

// --- tmux helpers ---

function tmuxSpawn(name: string, cmd: string) {
	Bun.spawnSync(["tmux", "new-window", "-d", "-n", name, cmd]);
}

function tmuxSend(target: string, text: string) {
	// send text then Enter — tmux send-keys treats each arg as a key/string
	Bun.spawnSync(["tmux", "send-keys", "-t", target, text, "Enter"]);
}

function tmuxCapture(target: string): string {
	const r = Bun.spawnSync(["tmux", "capture-pane", "-p", "-S", "-", "-t", target]);
	return new TextDecoder().decode(r.stdout);
}

function tmuxKill(target: string) {
	Bun.spawnSync(["tmux", "kill-window", "-t", target]);
}

async function waitForPane(
	target: string,
	pattern: RegExp,
	timeoutMs: number,
	pollMs = 3000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let last = "";
	while (Date.now() < deadline) {
		try {
			last = tmuxCapture(target);
			if (pattern.test(last)) return last;
		} catch {}
		await Bun.sleep(pollMs);
	}
	return last;
}

/** poll until the bottom of the pane has no spinner/working indicator. */
async function waitForIdle(
	target: string,
	timeoutMs: number,
	pollMs = 2000,
): Promise<string> {
	const spinners = /Working|thinking\.\.\.|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await Bun.sleep(pollMs);
		const capture = tmuxCapture(target);
		const tail = capture.split("\n").slice(-5).join("\n");
		if (!spinners.test(tail)) return capture;
	}
	return tmuxCapture(target);
}

/** a repo whose last commit turns `i <= n` into `i < n`: sumTo(3) returns 3, and its own test says 6. */
function repoWithOffByOne(): string {
	const repo = mkdtempSync(join(tmpdir(), "pi-e2e-review-"));
	const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
	const sum = (cmp: string) =>
		`/** 1 + 2 + … + n */\nexport function sumTo(n) {\n\tlet total = 0;\n\tfor (let i = 1; i ${cmp} n; i++) total += i;\n\treturn total;\n}\n`;
	git("init", "-q");
	git("config", "user.email", "e2e@example.com");
	git("config", "user.name", "e2e");
	writeFileSync(join(repo, "sum.js"), sum("<="));
	writeFileSync(
		join(repo, "sum.test.js"),
		`import assert from "node:assert/strict";\nimport { sumTo } from "./sum.js";\n\nassert.equal(sumTo(3), 6);\n`,
	);
	writeFileSync(join(repo, "package.json"), `{ "type": "module" }\n`);
	git("add", ".");
	git("commit", "-qm", "add sumTo");
	writeFileSync(join(repo, "sum.js"), sum("<"));
	git("commit", "-qam", "sumTo: tidy the loop bound");
	return repo;
}

// --- tests ---

it.skipIf(Boolean(process.env.PI_E2E_CWD))("pi runs in this repo's root by default", () => {
	expect(existsSync(join(CWD, "pi-setup", "extensions", "tools", "e2e.test.ts"))).toBe(true);
	expect(existsSync(join(CWD, "AGENTS.md"))).toBe(true);
});

describe.skipIf(!ENABLED)("sub-agent tools e2e", () => {
	const costs: CostEntry[] = [];

	afterAll(() => {
		if (costs.length === 0) return;
		const col = { name: 30, cost: 10 };
		const hdr = [
			"test".padEnd(col.name),
			"parent".padStart(col.cost),
			"sub-agent".padStart(col.cost),
			"total".padStart(col.cost),
			"time",
		].join("  ");
		const sep = "─".repeat(hdr.length);

		console.log(`\n${sep}`);
		console.log(hdr);
		console.log(sep);

		let grandTotal = 0;
		for (const c of costs) {
			const line = [
				c.test.padEnd(col.name),
				`$${c.parent.toFixed(4)}`.padStart(col.cost),
				`$${c.subAgent.toFixed(4)}`.padStart(col.cost),
				`$${c.total.toFixed(4)}`.padStart(col.cost),
				`${(c.durationMs / 1000).toFixed(1)}s`,
			].join("  ");
			console.log(line);
			grandTotal += c.total;
		}

		console.log(sep);
		console.log(`${"TOTAL".padEnd(col.name)}  ${"".padStart(col.cost)}  ${"".padStart(col.cost)}  ${`$${grandTotal.toFixed(4)}`.padStart(col.cost)}`);
		console.log(sep);
	});

	it("registration: the agent tools, edit and write are in the request the model receives", async () => {
		const t0 = Date.now();
		const dir = mkdtempSync(join(tmpdir(), "pi-e2e-payload-"));
		const log = join(dir, "payload.log");
		try {
			// the request itself, not the model's own list: pi's built-ins go out under Claude Code's names (Edit, Write).
			const { events, exitCode } = await runPi("Reply with exactly OK.", {
				args: ["--model", "anthropic/claude-haiku-5-5"],
				env: { PI_ANTHROPIC_PAYLOAD_LOG: log },
			});
			expect(exitCode).toBe(0);
			expect(existsSync(log)).toBe(true);
			const [first] = payloadToolNames(log);
			const sent = new Set((first ?? []).map((name) => name.toLowerCase()));
			const wanted = ["finder", "oracle", "delegate", "chad", "librarian", "review_code", "read_web_page", "web_search", "edit", "write"];
			expect(wanted.filter((name) => !sent.has(name))).toEqual([]);

			const c = getCosts(events);
			costs.push({ test: "registration", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("finder: sub-agent searches codebase", async () => {
		const t0 = Date.now();
		const { events, exitCode } = await runPi(
			"Use the finder tool to search for where createBashTool is defined. Just call finder, nothing else.",
		);
		expect(exitCode).toBe(0);

		const finderCalls = getToolCalls(events).filter(c => c.name === "finder");
		expect(finderCalls.length).toBeGreaterThanOrEqual(1);
		expect(finderCalls[0].args.query).toBeTruthy();

		// createBashTool is defined in pi-setup/extensions/tools/bash.ts
		const { answer } = finishedAgentRun(events, "finder");
		expect(answer).toContain("bash.ts");

		const c = getCosts(events);
		costs.push({ test: "finder", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
	}, 180_000);

	it("delegate: sub-agent creates file on disk", async () => {
		const t0 = Date.now();
		const dir = mkdtempSync(join(tmpdir(), "pi-e2e-delegate-"));
		const testFile = join(dir, "out.txt");
		const testContent = "e2e test from delegate sub-agent";
		try {
			const { events, exitCode } = await runPi(
				`Use the delegate tool to create a file at ${testFile} with the content "${testContent}". Use description "e2e write test".`,
			);
			expect(exitCode).toBe(0);

			const { run } = finishedAgentRun(events, "delegate");
			expect(readFileSync(testFile, "utf8").trim()).toBe(testContent);
			expect(run.files.filter(existsSync).map((f) => realpathSync(f))).toContain(realpathSync(testFile));

			const c = getCosts(events);
			costs.push({ test: "delegate", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 240_000);

	it("oracle: sub-agent provides advice", async () => {
		const t0 = Date.now();
		const { events, exitCode } = await runPi(
			'Use the oracle tool with task "What is the single biggest risk of spawning sub-agents as child processes?" and context "We use piSpawn() to fork pi processes for isolated sub-agent execution."',
		);
		expect(exitCode).toBe(0);

		const { answer } = finishedAgentRun(events, "oracle");
		expect(answer.length).toBeGreaterThan(100);

		const c = getCosts(events);
		costs.push({ test: "oracle", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
	}, 240_000);

	it("read_web_page: fetches a URL and returns content", async () => {
		const t0 = Date.now();
		const { events, exitCode } = await runPi(
			'Use the read_web_page tool to read "https://example.com". Just call the tool, nothing else.',
		);
		expect(exitCode).toBe(0);

		const calls = getToolCalls(events);
		const rwpCalls = calls.filter(c => c.name === "read_web_page");
		expect(rwpCalls.length).toBeGreaterThanOrEqual(1);

		const results = getToolResults(events);
		const rwpResults = results.filter(r => r.toolName === "read_web_page");
		expect(rwpResults.length).toBeGreaterThanOrEqual(1);

		const result = rwpResults[0];
		expect(result.isError).toBe(false);
		// example.com always contains "Example Domain"
		expect(result.content).toContain("Example Domain");

		const c = getCosts(events);
		costs.push({ test: "read_web_page", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
	}, 60_000);

	it("web_search: searches through the provider chain and returns results", async () => {
		const t0 = Date.now();
		const { events, exitCode } = await runPi(
			'Use the web_search tool with objective "What is Nix package manager?" and search_queries ["nix", "package manager"]. Just call the tool, nothing else.',
		);
		expect(exitCode).toBe(0);

		const calls = getToolCalls(events);
		const wsCalls = calls.filter(c => c.name === "web_search");
		expect(wsCalls.length).toBeGreaterThanOrEqual(1);
		expect(wsCalls[0].args.objective).toBeTruthy();

		const results = getToolResults(events);
		const wsResults = results.filter(r => r.toolName === "web_search");
		expect(wsResults.length).toBeGreaterThanOrEqual(1);

		const result = wsResults[0];
		expect(result.isError).toBe(false);
		// should contain URLs and content about nix
		expect(result.content).toContain("http");
		expect(result.content.length).toBeGreaterThan(100);

		const c = getCosts(events);
		costs.push({ test: "web_search", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
	}, 60_000);

	it("review_code: sub-agent finds a planted off-by-one and reports it as a Markdown finding", async () => {
		const t0 = Date.now();
		const repo = repoWithOffByOne();
		try {
			const { events, exitCode } = await runPi(
				'Use the review_code tool with diff_description "the last commit (git diff HEAD~1 HEAD)". Just call the tool, nothing else.',
				{ cwd: repo, timeout: 300_000 },
			);
			expect(exitCode).toBe(0);

			const crCalls = getToolCalls(events).filter(c => c.name === "review_code");
			expect(crCalls.length).toBeGreaterThanOrEqual(1);
			expect(crCalls[0].args.diff_description).toBeTruthy();

			const { answer } = finishedAgentRun(events, "review_code");
			expect(answer).toContain("# Code review");
			const findings = parseReviewMarkdown(answer);
			expect(findings.every((f) => f.severity !== "")).toBe(true);
			// the loop bound is line 4 of sum.js
			const loop = findings.filter((f) => f.filename.endsWith("sum.js") && f.startLine <= 4 && Math.max(f.startLine, f.endLine) >= 4);
			expect(loop.length).toBeGreaterThanOrEqual(1);

			const c = getCosts(events);
			costs.push({ test: "review_code", parent: c.parent, subAgent: c.subAgent, total: c.parent + c.subAgent, durationMs: Date.now() - t0 });
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}, 320_000);

	describe.skipIf(!tmuxAvailable)("TUI rendering", () => {
		const windowName = `pi-e2e-tui-${Date.now()}`;

		afterAll(async () => {
			try {
				Bun.spawnSync(["tmux", "send-keys", "-t", windowName, "C-c", "C-c"]);
				await Bun.sleep(1000);
			} catch {}
			try { tmuxKill(windowName); } catch {}
		});

		it("finder: tree renders with icons, connectors, and usage stats", async () => {
			const t0 = Date.now();
			tmuxSpawn(windowName, `cd ${CWD} && pi --no-session`);
			await Bun.sleep(4000);

			tmuxSend(windowName, "use the finder tool to search for where createGrepTool is defined");

			// wait for finder sub-agent usage stats to appear
			await waitForPane(windowName, /claude/i, 90_000);

			// then wait for the parent model to finish responding
			const capture = await waitForIdle(windowName, 30_000);

			// tree connectors
			expect(capture).toContain("├──");
			expect(capture).toContain("╰──");

			// success icon (on any completed tool call)
			expect(capture).toContain("✓");

			// finder label in output
			expect(capture).toMatch(/finder/);

			// summary section
			expect(capture).toContain("Summary:");

			// usage stats: "N turn(s)" and model name
			expect(capture).toMatch(/\d+ turns?\b/i);
			expect(capture).toMatch(/claude/i);

			// TUI test runs interactive (no JSON events) — extract total from status bar
			const costMatch = capture.match(/\$ ?\$(\d+\.\d+)/)?.[1]
				?? capture.match(/·\s*\$(\d+\.\d+)\s*·/)?.[1]
				?? capture.match(/\$(\d+\.\d+)/)?.[1];
			const tuiCost = costMatch ? parseFloat(costMatch) : 0;
			costs.push({ test: "TUI (finder)", parent: tuiCost, subAgent: 0, total: tuiCost, durationMs: Date.now() - t0 });
		}, 150_000);
	});
});
