/** the `pi --mode json -p` runner and event readers shared by the PI_E2E=1 suites. */

import { expect } from "bun:test";
import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_RESULT_TYPE } from "./agent-channel";
import type { RunReport } from "./agent-notice";
import { getFinalOutput } from "./sub-agent-render";

export const E2E_ENABLED = process.env.PI_E2E === "1";
/** where pi runs: PI_E2E_CWD, else this repo's root */
export const E2E_CWD = process.env.PI_E2E_CWD ?? resolve(import.meta.dir, "../../../..");

export interface PiEvent {
	type: string;
	[key: string]: any;
}

export interface PiResult {
	events: PiEvent[];
	exitCode: number;
	stderr: string;
}

export interface RunPiOptions {
	cwd?: string;
	timeout?: number;
	/** flags before the prompt, e.g. `["--model", "anthropic/claude-haiku-5-5"]` */
	args?: string[];
	env?: Record<string, string>;
}

export function runPi(prompt: string, opts: RunPiOptions = {}): Promise<PiResult> {
	const timeout = opts.timeout ?? 120_000;
	return new Promise((resolve, reject) => {
		const events: PiEvent[] = [];
		let stderr = "";
		let buffer = "";
		const proc = nodeSpawn("pi", ["--mode", "json", "-p", "--no-session", ...(opts.args ?? []), prompt], {
			cwd: opts.cwd ?? E2E_CWD,
			env: { ...process.env, ...opts.env },
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const timer = setTimeout(() => {
			proc.kill("SIGTERM");
			setTimeout(() => { if (!proc.killed) proc.kill("SIGKILL"); }, 5000);
			reject(new Error(`pi timed out after ${timeout}ms`));
		}, timeout);
		proc.stdout!.on("data", (data: Buffer) => {
			buffer += data.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() || "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try { events.push(JSON.parse(line)); } catch {}
			}
		});
		proc.stderr!.on("data", (data: Buffer) => { stderr += data.toString(); });
		proc.on("close", (code) => {
			clearTimeout(timer);
			if (buffer.trim()) { try { events.push(JSON.parse(buffer)); } catch {} }
			resolve({ events, exitCode: code ?? 1, stderr });
		});
		proc.on("error", (err) => { clearTimeout(timer); reject(err); });
	});
}

export interface ToolCall {
	id: string;
	name: string;
	args: Record<string, any>;
}

export function getToolCalls(events: PiEvent[]): ToolCall[] {
	const calls: ToolCall[] = [];
	for (const e of events) {
		if (e.type === "message_end" && e.message?.role === "assistant") {
			for (const part of e.message.content ?? []) {
				if (part.type === "toolCall") calls.push({ id: part.id, name: part.name, args: part.arguments ?? {} });
			}
		}
	}
	return calls;
}

export interface ToolResult {
	toolName: string;
	content: string;
	isError: boolean;
	details: Record<string, any>;
}

export function getToolResults(events: PiEvent[]): ToolResult[] {
	const results: ToolResult[] = [];
	for (const e of events) {
		if (e.type === "tool_execution_end") {
			const r = e.result ?? {};
			const text = (r.content ?? []).find((c: any) => c.type === "text")?.text ?? "";
			results.push({ toolName: e.toolName, content: text, isError: r.isError === true, details: r.details ?? {} });
		}
	}
	return results;
}

export function getFinalText(events: PiEvent[]): string {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].type !== "agent_end") continue;
		const messages = events[i].messages ?? [];
		for (let j = messages.length - 1; j >= 0; j--) {
			if (messages[j].role !== "assistant") continue;
			for (const part of messages[j].content ?? []) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

/** one agent tool call: the background launch it returned, and the run its agent-result reported. */
export interface AgentOutcome {
	launch: ToolResult;
	continueId: string;
	run?: RunReport;
	/** the answer the parent was handed, as the notification builds it; empty unless the run is done */
	answer: string;
}

/**
 * An agent tool returns a launch line at once; its answer arrives later as an agent-result message, which a
 * `-p` run waits for before it settles. Each call of `tool`, paired with the run that reported it by continueId.
 */
export function getAgentOutcomes(events: PiEvent[], tool: string): AgentOutcome[] {
	const runs = new Map<string, RunReport>();
	for (const e of events) {
		if (e.type !== "message_end" || e.message?.customType !== AGENT_RESULT_TYPE) continue;
		for (const run of (e.message.details?.runs ?? []) as RunReport[]) runs.set(run.continueId, run);
	}
	return getToolResults(events)
		.filter((r) => r.toolName === tool)
		.map((launch) => {
			const continueId: string = launch.details.continueId ?? "";
			const run = runs.get(continueId);
			return { launch, continueId, run, answer: run?.status === "done" ? getFinalOutput(run.messages).trim() : "" };
		});
}

/** the first call of `tool`, which must have launched in the background and finished on the model it asked for. */
export function finishedAgentRun(events: PiEvent[], tool: string): AgentOutcome & { run: RunReport } {
	const [first] = getAgentOutcomes(events, tool);
	if (!first) throw new Error(`the model never called ${tool}`);
	expect(first.launch.isError).toBe(false);
	expect(first.launch.details.background).toBe(true);
	expect(first.continueId).toStartWith(`${tool}-`);
	const { run } = first;
	if (!run) throw new Error(`${tool} ${first.continueId} never reported: no agent-result reached the session`);
	if (run.status !== "done") throw new Error(`${tool} ended ${run.status}: ${run.errorMessage ?? "(no error message)"}`);
	const requested: string | undefined = first.launch.details.model;
	if (requested) expect(run.model).toBe(requested);
	else expect(run.model).toBeTruthy();
	expect(run.usage.turns).toBeGreaterThanOrEqual(1);
	return { ...first, run };
}

/** the tool names of each request `anthropic-sub` logged to a PI_ANTHROPIC_PAYLOAD_LOG file, as the model saw them. */
export function payloadToolNames(logFile: string): string[][] {
	return readFileSync(logFile, "utf-8")
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => (JSON.parse(line).payload?.tools ?? []).map((tool: { name: string }) => tool.name));
}
