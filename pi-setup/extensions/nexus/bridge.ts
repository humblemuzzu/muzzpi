import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const AUTH_OWNER = "muzzpi-nexus";
export const NEXUS_INSTALL_URL = "https://nexus.fireworks.ai/install.sh";

export interface NexusResult {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
	missing: boolean;
}

export function runNexus(
	args: readonly string[],
	options: { bin?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<NexusResult> {
	return new Promise((resolve) => {
		execFile(
			options.bin ?? "nexus",
			[...args],
			{ timeout: options.timeoutMs ?? 5000, maxBuffer: 4 * 1024 * 1024, env: options.env },
			(error, stdout, stderr) => {
				const err = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
				resolve({
					ok: !err,
					code: err ? (typeof err.code === "number" ? err.code : null) : 0,
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
					missing: err?.code === "ENOENT",
				});
			},
		);
	});
}

export async function exportFireworksKey(
	options: { bin?: string; timeoutMs?: number } = {},
): Promise<string | undefined> {
	const result = await runNexus(["key", "export", "--stored-only"], { timeoutMs: 5000, ...options });
	if (!result.ok) return undefined;
	const key = result.stdout.trim();
	return key.startsWith("fw_") ? key : undefined;
}

function homeDir(): string {
	return process.env.HOME?.trim() || homedir();
}

export function nexusConfigPath(home: string = homeDir()): string {
	return join(home, ".nexus", "config.json");
}

/** pi's agent directory: `--agent-dir` / PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export function agentDir(): string {
	const home = homeDir();
	const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	if (fromEnv) return fromEnv.startsWith("~") ? join(home, fromEnv.slice(1)) : fromEnv;
	return join(home, ".pi", "agent");
}

export const authPath = (dir: string = agentDir()): string => join(dir, "auth.json");

export function readNexusConfig(home: string = homeDir()): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(nexusConfigPath(home), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

export function savedProviderHeaders(config: Record<string, unknown> | undefined): Record<string, string> {
	const headers: Record<string, string> = {};
	const auto = config?.auto && typeof config.auto === "object" && !Array.isArray(config.auto) ? (config.auto as Record<string, unknown>) : undefined;
	const scoped = Array.isArray(auto?.providers) ? auto.providers.filter((entry): entry is string => typeof entry === "string") : null;
	if (scoped) {
		if (scoped.length > 0) headers["x-nexus-providers"] = scoped.join(",");
		return headers;
	}
	const anthropic = config?.anthropicApiKey;
	const openai = config?.openaiApiKey;
	if (typeof anthropic === "string" && /^sk-ant-/.test(anthropic.trim())) headers["x-anthropic-api-key"] = anthropic.trim();
	if (typeof openai === "string" && /^sk-/.test(openai.trim()) && !/^sk-ant-/.test(openai.trim())) headers["x-openai-api-key"] = openai.trim();
	return headers;
}

export interface FireworksCredential {
	key: string;
	managedBy?: string;
}

export function readFireworksCredential(authPath: string): FireworksCredential | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const entry = (parsed as Record<string, unknown>).fireworks;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
		const record = entry as Record<string, unknown>;
		if (record.type !== "api_key" || typeof record.key !== "string") return undefined;
		return { key: record.key, managedBy: typeof record.managedBy === "string" ? record.managedBy : undefined };
	} catch {
		return undefined;
	}
}

export type WriteCredentialResult = { ok: true; changed: boolean } | { ok: false; error: string };

/**
 * Merge `fireworks` into auth.json without touching any other provider, and
 * write it through a temporary file in the same directory with mode 0600.
 */
export function writeFireworksCredential(authPath: string, key: string, options: { managedBy?: string } = {}): WriteCredentialResult {
	const managedBy = options.managedBy ?? AUTH_OWNER;
	let data: Record<string, unknown> = {};
	if (existsSync(authPath)) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "auth.json is not a JSON object" };
			data = parsed as Record<string, unknown>;
		} catch {
			return { ok: false, error: "auth.json is not valid JSON" };
		}
	}
	const previous = data.fireworks as Record<string, unknown> | undefined;
	if (previous?.type === "api_key" && previous.key === key && previous.managedBy === managedBy) {
		return { ok: true, changed: false };
	}
	data.fireworks = { type: "api_key", key, managedBy };
	const tmp = `${authPath}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(authPath), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, authPath);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	return { ok: true, changed: true };
}
