import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	ACP_PROTOCOL_VERSION,
	isRecord,
	redactSecrets,
	type AcpConfigOption,
	type AcpElicitationParams,
	type AcpElicitationResult,
	type AcpInitializeResult,
	type AcpPromptBlock,
	type AcpPromptResult,
	type AcpRequestPermissionParams,
	type AcpRequestPermissionResult,
	type AcpSessionOpenParams,
	type AcpSessionForkParams,
	type AcpSessionResumeParams,
	type AcpSessionState,
	type AcpSessionUpdateNotification,
} from "./protocol";
import { AcpRpc } from "./rpc";

const CLIENT_NAME = "muzzpi-agy-acp";
const CLIENT_VERSION = "1.0.0";
const INIT_TIMEOUT_MS = 30_000;
const CONTROL_TIMEOUT_MS = 30_000;
const CLOSE_SESSION_TIMEOUT_MS = 3_000;
const STOP_GRACE_MS = 1_500;
const MAX_STDERR_LINES = 40;
const MAX_STDERR_BUF_CHARS = 64 * 1024;
const MAX_SUBCOMMAND_OUTPUT_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;

export const AGY_AUTO_COMPACT_OVERRIDE = "983040";

const liveChildGroups = new Set<number>();
let exitHookRegistered = false;

function trackChildGroup(pid: number): void {
	liveChildGroups.add(pid);
	if (exitHookRegistered) return;
	exitHookRegistered = true;
	process.once("exit", () => {
		for (const groupPid of liveChildGroups) {
			try {
				if (process.platform !== "win32") process.kill(-groupPid, "SIGTERM");
				else process.kill(groupPid, "SIGTERM");
			} catch {}
		}
	});
}

function isExecutable(filePath: string): boolean {
	try {
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.AGY_BIN?.trim();
	if (explicit) return explicit;
	const candidates = [
		join(homedir(), ".local", "bin", "agy"),
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
	];
	for (const candidate of candidates) {
		if (isExecutable(candidate)) return candidate;
	}
	return "agy";
}

function mergeNoProxy(existing: string | undefined): string {
	const entries = (existing ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const lower = new Set(entries.map((s) => s.toLowerCase()));
	for (const host of LOOPBACK_HOSTS) {
		if (!lower.has(host)) {
			entries.push(host);
			lower.add(host);
		}
	}
	return entries.join(",");
}

export function buildAgyChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	if (!env.ANTIGRAVITY_SENTRY_SAMPLE_RATE?.trim()) {
		env.ANTIGRAVITY_SENTRY_SAMPLE_RATE = "0";
	}
	if (!env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS?.trim()) {
		env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS = "1";
	}
	if (!env.AGY_CLI_DISABLE_LATEX?.trim()) {
		env.AGY_CLI_DISABLE_LATEX = "1";
	}
	if (!env.AGY_CLI_GRAPHICS?.trim()) {
		env.AGY_CLI_GRAPHICS = "off";
	}
	if (!env.AGY_CLI_OSC94?.trim()) {
		env.AGY_CLI_OSC94 = "off";
	}
	if (!env.AGY_CLI_AUTO_COMPACT_OVERRIDE?.trim()) {
		env.AGY_CLI_AUTO_COMPACT_OVERRIDE = AGY_AUTO_COMPACT_OVERRIDE;
	}
	const noProxy = mergeNoProxy(env.NO_PROXY ?? env.no_proxy);
	env.NO_PROXY = noProxy;
	env.no_proxy = noProxy;
	return env;
}

export function runAgyCommand(
	args: readonly string[],
	options?: { binary?: string; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; error?: Error }> {
	const binary = options?.binary ?? resolveAgyBinary();
	const timeoutMs = options?.timeoutMs ?? 30_000;
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		let hardKillTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (value: { ok: boolean; stdout: string; error?: Error }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (hardKillTimer) clearTimeout(hardKillTimer);
			resolve(value);
		};

		let child: ChildProcess;
		try {
			// Own process group so timeout tears down any MCP servers the CLI spawned.
			child = spawn(binary, [...args], {
				env: buildAgyChildEnv(),
				stdio: ["ignore", "pipe", "ignore"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} catch (err) {
			finish({ ok: false, stdout: "", error: err instanceof Error ? err : new Error(String(err)) });
			return;
		}

		const killGroup = (sig: NodeJS.Signals) => {
			try {
				if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
				else child.kill(sig);
			} catch {}
		};

		const timer = setTimeout(() => {
			killGroup("SIGTERM");
			hardKillTimer = setTimeout(() => killGroup("SIGKILL"), 1_000);
			hardKillTimer.unref?.();
			finish({ ok: false, stdout, error: new Error(`agy ${args[0] ?? ""} timed out after ${timeoutMs}ms`) });
		}, timeoutMs);
		timer.unref?.();

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length < MAX_SUBCOMMAND_OUTPUT_BYTES) stdout += chunk;
		});
		child.once("error", (err) => finish({ ok: false, stdout, error: err }));
		child.once("close", (code) => {
			if (hardKillTimer) clearTimeout(hardKillTimer);
			if (code !== 0) {
				finish({ ok: false, stdout, error: new Error(`agy ${args[0] ?? ""} exited with code ${code ?? "null"}`) });
				return;
			}
			finish({ ok: true, stdout });
		});
	});
}

export type PermissionHandler = (
	params: AcpRequestPermissionParams,
) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult;

export type ElicitationHandler = (
	params: AcpElicitationParams,
) => Promise<AcpElicitationResult> | AcpElicitationResult;

export type SessionUpdateHandler = (notification: AcpSessionUpdateNotification) => void;

export interface AcpClientOptions {
	binary?: string;
	args?: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;
}

export class AcpClient {
	private readonly options: AcpClientOptions;
	private child?: ChildProcess;
	private rpc?: AcpRpc;
	private initResult?: AcpInitializeResult;
	private startPromise?: Promise<AcpInitializeResult>;
	private readonly stderrLines: string[] = [];
	private readonly updateListeners = new Set<SessionUpdateHandler>();
	private permissionHandler?: PermissionHandler;
	private elicitationHandler?: ElicitationHandler;
	private resolvedBinary?: string;

	constructor(options: AcpClientOptions = {}) {
		this.options = options;
	}

	get isAlive(): boolean {
		return (
			this.child !== undefined &&
			this.child.exitCode === null &&
			this.child.signalCode === null &&
			this.rpc !== undefined &&
			!this.rpc.isClosed
		);
	}

	get binaryPath(): string | undefined {
		return this.resolvedBinary;
	}

	get agentInfo(): AcpInitializeResult["agentInfo"] {
		return this.initResult?.agentInfo;
	}

	get capabilities(): AcpInitializeResult["agentCapabilities"] {
		return this.initResult?.agentCapabilities;
	}

	get supportsSystemPromptAppend(): boolean {
		return this.initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
	}

	get supportsHttpMcp(): boolean {
		return this.initResult?.agentCapabilities?.mcpCapabilities?.http === true;
	}

	get supportsResume(): boolean {
		return this.initResult?.agentCapabilities?.sessionCapabilities?.resume !== undefined;
	}

	get supportsFork(): boolean {
		return this.initResult?.agentCapabilities?.sessionCapabilities?.fork !== undefined;
	}

	get supportsImagePrompt(): boolean {
		return this.initResult?.agentCapabilities?.promptCapabilities?.image !== false;
	}

	get stderrTail(): string {
		return this.stderrLines.join("\n");
	}

	setPermissionHandler(handler: PermissionHandler | undefined): void {
		this.permissionHandler = handler;
	}

	setElicitationHandler(handler: ElicitationHandler | undefined): void {
		this.elicitationHandler = handler;
	}

	onSessionUpdate(handler: SessionUpdateHandler): () => void {
		this.updateListeners.add(handler);
		return () => {
			this.updateListeners.delete(handler);
		};
	}

	async start(signal?: AbortSignal): Promise<AcpInitializeResult> {
		if (this.isAlive && this.initResult) return this.initResult;
		if (signal?.aborted) throw new Error("Antigravity ACP start aborted");
		if (!this.startPromise) {
			this.startPromise = this.spawnAndInitialize().finally(() => {
				this.startPromise = undefined;
			});
		}
		if (!signal) return this.startPromise;
		return new Promise<AcpInitializeResult>((resolve, reject) => {
			const onAbort = () => reject(new Error("Antigravity ACP start aborted"));
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			this.startPromise!.then(
				(res) => {
					signal.removeEventListener("abort", onAbort);
					resolve(res);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	newSession(params: AcpSessionOpenParams, signal?: AbortSignal): Promise<AcpSessionState> {
		return this.requireRpc().request<AcpSessionState>("session/new", params, {
			timeoutMs: CONTROL_TIMEOUT_MS,
			signal,
		});
	}

	resumeSession(params: AcpSessionResumeParams, signal?: AbortSignal): Promise<AcpSessionState> {
		return this.requireRpc().request<AcpSessionState>("session/resume", params, {
			timeoutMs: CONTROL_TIMEOUT_MS,
			signal,
		});
	}

	forkSession(params: AcpSessionForkParams, signal?: AbortSignal): Promise<AcpSessionState> {
		return this.requireRpc().request<AcpSessionState>("session/fork", params, {
			timeoutMs: CONTROL_TIMEOUT_MS,
			signal,
		});
	}

	loadSession(params: AcpSessionResumeParams, signal?: AbortSignal): Promise<AcpSessionState> {
		return this.requireRpc().request<AcpSessionState>("session/load", params, {
			timeoutMs: CONTROL_TIMEOUT_MS,
			signal,
		});
	}

	setConfigOption(
		sessionId: string,
		configId: string,
		value: string,
		signal?: AbortSignal,
	): Promise<{ configOptions?: AcpConfigOption[] }> {
		return this.requireRpc().request<{ configOptions?: AcpConfigOption[] }>(
			"session/set_config_option",
			{ sessionId, configId, value },
			{ timeoutMs: CONTROL_TIMEOUT_MS, signal },
		);
	}

	setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
		return this.requireRpc().request<void>(
			"session/set_model",
			{ sessionId, modelId },
			{ timeoutMs: CONTROL_TIMEOUT_MS, signal },
		);
	}

	prompt(
		sessionId: string,
		prompt: AcpPromptBlock[],
		signal?: AbortSignal,
	): Promise<AcpPromptResult> {
		return this.requireRpc().request<AcpPromptResult>(
			"session/prompt",
			{ sessionId, prompt },
			{ signal },
		);
	}

	cancel(sessionId: string): void {
		if (!this.rpc || this.rpc.isClosed) return;
		this.rpc.notify("session/cancel", { sessionId });
	}

	async closeSession(sessionId: string): Promise<void> {
		if (!this.rpc || this.rpc.isClosed) return;
		try {
			await this.rpc.request("session/close", { sessionId }, { timeoutMs: CLOSE_SESSION_TIMEOUT_MS });
		} catch {}
	}

	async stop(): Promise<void> {
		const child = this.child;
		const rpc = this.rpc;
		this.child = undefined;
		this.rpc = undefined;
		this.initResult = undefined;
		rpc?.close(new Error("Antigravity ACP client stopped"));

		if (!child) return;
		const pid = child.pid;
		if (child.exitCode !== null || child.signalCode !== null) {
			if (pid) liveChildGroups.delete(pid);
			return;
		}

		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(killTimer);
				if (pid) liveChildGroups.delete(pid);
				resolve();
			};
			child.once("exit", finish);
			child.once("close", finish);
			try {
				child.stdin?.end();
				this.signalChild(child, "SIGTERM");
			} catch {
				finish();
				return;
			}
			const killTimer = setTimeout(() => {
				try {
					this.signalChild(child, "SIGKILL");
				} catch {}
				finish();
			}, STOP_GRACE_MS);
			killTimer.unref?.();
		});
	}

	private signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
		if (child.pid && process.platform !== "win32") {
			try {
				process.kill(-child.pid, signal);
				return;
			} catch {}
		}
		child.kill(signal);
	}

	private requireRpc(): AcpRpc {
		if (!this.rpc || !this.isAlive) {
			throw new Error("Antigravity ACP server is not running");
		}
		return this.rpc;
	}

	private pushStderr(line: string): void {
		const clean = redactSecrets(line);
		if (!clean.trim()) return;
		this.stderrLines.push(clean);
		if (this.stderrLines.length > MAX_STDERR_LINES) {
			this.stderrLines.shift();
		}
	}

	private async spawnAndInitialize(): Promise<AcpInitializeResult> {
		const binary = this.options.binary ?? resolveAgyBinary();
		this.resolvedBinary = binary;
		// Safe mode only: unmodified `agy acp`, never `--agent` stripping or `--gemini-dir` isolation.
		const args = this.options.args ? [...this.options.args] : ["acp", "--disable-telemetry"];
		const env = this.options.env ?? buildAgyChildEnv();

		const child = spawn(binary, args, {
			cwd: this.options.cwd || process.cwd(),
			env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});

		if (!child.stdin || !child.stdout || !child.stderr) {
			try {
				child.kill("SIGKILL");
			} catch {}
			throw new Error("Failed to attach stdio pipes to `agy acp`");
		}

		if (child.pid) trackChildGroup(child.pid);
		this.child = child;
		this.stderrLines.length = 0;

		const stderrDecoder = new StringDecoder("utf8");
		let stderrBuf = "";
		child.stderr.on("data", (chunk: Buffer | string) => {
			stderrBuf += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
			let nl = stderrBuf.indexOf("\n");
			while (nl !== -1) {
				this.pushStderr(stderrBuf.slice(0, nl).replace(/\r$/, ""));
				stderrBuf = stderrBuf.slice(nl + 1);
				nl = stderrBuf.indexOf("\n");
			}
			if (stderrBuf.length > MAX_STDERR_BUF_CHARS) {
				this.pushStderr(stderrBuf.slice(0, 1024));
				stderrBuf = "";
			}
		});

		const rpc = new AcpRpc(child.stdout, child.stdin, {
			onMalformedLine: (line) => this.pushStderr(`[stdout] ${line}`),
			onFrameOverflow: () => {
				try {
					this.signalChild(child, "SIGKILL");
				} catch {}
			},
		});
		this.rpc = rpc;

		rpc.onNotification("session/update", (params) => {
			if (!isRecord(params) || typeof params.sessionId !== "string" || !isRecord(params.update)) {
				return;
			}
			const update = params.update;
			if (typeof update.sessionUpdate !== "string") return;
			const notification: AcpSessionUpdateNotification = {
				sessionId: params.sessionId,
				update: update as AcpSessionUpdateNotification["update"],
			};
			for (const listener of this.updateListeners) {
				listener(notification);
			}
		});

		rpc.onRequest("session/request_permission", async (params) => {
			if (!isRecord(params) || typeof params.sessionId !== "string" || !this.permissionHandler) {
				return { outcome: { outcome: "cancelled" } } satisfies AcpRequestPermissionResult;
			}
			return this.permissionHandler(params as unknown as AcpRequestPermissionParams);
		});

		rpc.onRequest("elicitation/create", async (params) => {
			if (!isRecord(params) || !this.elicitationHandler) {
				return { action: "cancel" } satisfies AcpElicitationResult;
			}
			return this.elicitationHandler(params as unknown as AcpElicitationParams);
		});

		let onSpawnError: ((err: Error) => void) | undefined;
		const spawnFailure = new Promise<never>((_resolve, reject) => {
			onSpawnError = (err) => {
				const hint =
					(err as NodeJS.ErrnoException).code === "ENOENT"
						? "Official `agy` CLI not found on PATH. Install Antigravity CLI and run `agy login`."
						: `Failed to start \`agy acp\`: ${err.message}`;
				const error = new Error(hint);
				rpc.close(error);
				reject(error);
			};
			child.once("error", onSpawnError);
		});

		child.once("exit", (code, sig) => {
			if (child.pid) liveChildGroups.delete(child.pid);
			stderrBuf += stderrDecoder.end();
			if (stderrBuf.trim()) {
				this.pushStderr(stderrBuf);
				stderrBuf = "";
			}
			const tail = this.stderrTail;
			const suffix = tail ? `: ${tail.split("\n").slice(-3).join(" | ")}` : "";
			const exitErr = new Error(
				`Antigravity ACP exited (code=${code ?? "null"}, signal=${sig ?? "null"})${suffix}`,
			);
			if (this.child === child) {
				this.child = undefined;
				this.initResult = undefined;
			}
			rpc.close(exitErr);
			this.options.onExit?.({ code, signal: sig, stderrTail: tail });
		});

		try {
			const init = await Promise.race([
				rpc.request<AcpInitializeResult>(
					"initialize",
					{
						protocolVersion: ACP_PROTOCOL_VERSION,
						clientCapabilities: {
							fs: { readTextFile: false, writeTextFile: false },
							terminal: false,
							elicitation: { form: {} },
						},
						clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
					},
					{ timeoutMs: INIT_TIMEOUT_MS },
				),
				spawnFailure,
			]);
			if (onSpawnError) child.off("error", onSpawnError);
			child.on("error", (err) => rpc.close(err));
			this.initResult = init;
			return init;
		} catch (err) {
			if (onSpawnError) child.off("error", onSpawnError);
			await this.stop();
			throw err;
		}
	}
}
