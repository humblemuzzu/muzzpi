import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import { isRecord, type AcpMcpHttpServer } from "./protocol";

export const MCP_BRIDGE_NAME = "pi";
export const POLL_TOOL_NAME = "pi_poll_tool";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const SSE_KEEPALIVE_MS = 15_000;
// AGY's MCP client abandons HTTP tools/call around 180s; escalate at 120s and let
// pi_poll_tool wait in 110s slices so long Pi bash/chad/delegate calls survive.
const DEFAULT_ESCALATE_MS = 120_000;
const DEFAULT_POLL_WAIT_MS = 110_000;
const DEFAULT_HARD_TTL_MS = 30 * 60 * 1_000;
const RESOLVED_CALL_RETAIN_MS = 5 * 60_000;

export const ALWAYS_LOAD_PI_TOOLS = new Set([
	"bash",
	"read",
	"codemode",
	"grep",
	"ask",
	"edit",
	"find",
	"skill",
	"write",
	"ls",
	"chad",
	"delegate",
	"agents",
	"review_code",
	"read_web_page",
	"web_search",
	"commit",
]);

const READ_ONLY_PI_TOOLS = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"skill",
	"search_sessions",
	"read_session",
	"read_web_page",
	"web_search",
	"finder",
	"librarian",
	"chad",
	"oracle",
	"review_code",
	"agents",
	"get_goal",
	"ask",
	"screenshot",
	"read_github",
	"search_github",
	"list_directory_github",
	"list_repositories",
	"glob_github",
	"commit_search",
	"diff",
]);

export type McpContentItem =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
	content: McpContentItem[];
	isError?: boolean;
}

export interface IncomingPiToolCall {
	id: string;
	name: string;
	arguments: JsonObject;
}

export type PiToolCallHandler = (call: IncomingPiToolCall) => void;

interface TrackedCall {
	id: string;
	name: string;
	resolved: boolean;
	result?: McpToolResult;
	waiters: Array<(result: McpToolResult) => void>;
	hardTimer: ReturnType<typeof setTimeout>;
	gcTimer?: ReturnType<typeof setTimeout>;
}

export interface McpBridgeRoute {
	readonly id: string;
	readonly tools: readonly Tool[];
	readonly toolsListed: boolean;
	waitForToolsListed(timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
	setTools(tools: readonly Tool[]): void;
	setCallHandler(handler: PiToolCallHandler | undefined): void;
	resolveCall(callId: string, result: McpToolResult): boolean;
	failAllPending(reason: string): void;
	toAcpMcpServer(): AcpMcpHttpServer | undefined;
	dispose(): void;
}

export interface PiMcpBridgeOptions {
	escalateMs?: number;
	pollWaitMs?: number;
	hardTtlMs?: number;
	keepaliveMs?: number;
}

function safeTokenEquals(expected: string, actual: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(actual, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			total += buf.byteLength;
			if (total > MAX_BODY_BYTES) {
				req.destroy();
				reject(new Error("MCP request body exceeded 32 MiB"));
				return;
			}
			chunks.push(buf);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

export function toJsonSchema(parameters: unknown): Record<string, unknown> {
	if (!isRecord(parameters)) {
		return { type: "object", properties: {} };
	}
	const schema: Record<string, unknown> = { ...parameters };
	if (!schema.type) schema.type = "object";
	const hasComposition =
		schema.$ref !== undefined ||
		schema.allOf !== undefined ||
		schema.anyOf !== undefined ||
		schema.oneOf !== undefined;
	const allowsAdditional =
		schema.additionalProperties === true || isRecord(schema.additionalProperties);
	if (!isRecord(schema.properties)) {
		schema.properties = {};
	} else {
		const rawProps = schema.properties;
		let hasNullProp = false;
		for (const val of Object.values(rawProps)) {
			if (val === null || val === undefined) {
				hasNullProp = true;
				break;
			}
		}
		if (hasNullProp) {
			const cleanProps: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(rawProps)) {
				if (v !== null && v !== undefined) cleanProps[k] = v;
			}
			schema.properties = cleanProps;
		}
	}
	// agy 1.6.4 disables uncomposed object tools whose `required` names a missing or null property.
	if (!hasComposition && !allowsAdditional && Array.isArray(schema.required)) {
		const props = schema.properties as Record<string, unknown>;
		const filtered = schema.required.filter(
			(key): key is string =>
				typeof key === "string" && Object.prototype.hasOwnProperty.call(props, key),
		);
		if (filtered.length > 0) schema.required = filtered;
		else delete schema.required;
	}
	return schema;
}

class BridgeRouteImpl implements McpBridgeRoute {
	readonly id: string;
	readonly token: string;
	readonly sessionId: string;
	private toolsList: Tool[] = [];
	private toolByName = new Map<string, Tool>();
	private cachedToolsList: Array<Record<string, unknown>> = [];
	private callHandler?: PiToolCallHandler;
	private readonly calls = new Map<string, TrackedCall>();
	private disposed = false;
	private listed = false;
	private listedWaiters: Array<(ok: boolean) => void> = [];

	constructor(
		private readonly bridge: PiMcpBridge,
		tools: readonly Tool[],
		routeId?: string,
	) {
		this.id = routeId ?? randomBytes(12).toString("hex");
		this.token = randomBytes(24).toString("hex");
		this.sessionId = randomBytes(16).toString("hex");
		this.setTools(tools);
	}

	get tools(): readonly Tool[] {
		return this.toolsList;
	}

	get toolsListed(): boolean {
		return this.listed;
	}

	markToolsListed(): void {
		if (this.listed) return;
		this.listed = true;
		for (const wake of this.listedWaiters.splice(0)) wake(true);
	}

	waitForToolsListed(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
		if (this.listed) return Promise.resolve(true);
		if (this.disposed || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
		return new Promise((resolve) => {
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			const wake = (ok: boolean) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(ok);
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const idx = this.listedWaiters.indexOf(wake);
				if (idx >= 0) this.listedWaiters.splice(idx, 1);
				resolve(false);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener("abort", onAbort);
				const idx = this.listedWaiters.indexOf(wake);
				if (idx >= 0) this.listedWaiters.splice(idx, 1);
				resolve(this.listed);
			}, timeoutMs);
			timer.unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			this.listedWaiters.push(wake);
		});
	}

	setTools(tools: readonly Tool[]): void {
		const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
		this.toolsList = sorted;
		this.toolByName = new Map(sorted.map((t) => [t.name, t]));
		this.cachedToolsList = this.computeToolsList();
	}

	setCallHandler(handler: PiToolCallHandler | undefined): void {
		this.callHandler = handler;
	}

	toAcpMcpServer(): AcpMcpHttpServer | undefined {
		const baseUrl = this.bridge.baseUrl;
		if (!baseUrl || this.disposed) return undefined;
		return {
			type: "http",
			name: MCP_BRIDGE_NAME,
			url: `${baseUrl}/mcp/${this.id}`,
			headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
		};
	}

	resolveCall(callId: string, result: McpToolResult): boolean {
		const entry = this.calls.get(callId);
		if (!entry || entry.resolved) return false;
		entry.resolved = true;
		entry.result = result;
		clearTimeout(entry.hardTimer);
		const waiters = entry.waiters.splice(0);
		for (const wake of waiters) wake(result);
		if (waiters.length > 0) {
			this.calls.delete(callId);
		} else {
			entry.gcTimer = setTimeout(() => {
				this.calls.delete(callId);
			}, RESOLVED_CALL_RETAIN_MS);
			entry.gcTimer.unref?.();
		}
		return true;
	}

	failAllPending(reason: string): void {
		const result: McpToolResult = {
			content: [{ type: "text", text: reason }],
			isError: true,
		};
		for (const [id, entry] of this.calls) {
			clearTimeout(entry.hardTimer);
			if (entry.gcTimer) clearTimeout(entry.gcTimer);
			if (!entry.resolved) {
				entry.resolved = true;
				entry.result = result;
				const waiters = entry.waiters.splice(0);
				for (const wake of waiters) wake(result);
			}
			this.calls.delete(id);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.callHandler = undefined;
		for (const wake of this.listedWaiters.splice(0)) wake(false);
		this.failAllPending("Pi MCP route closed");
		this.bridge.unregisterRoute(this.id);
	}

	buildToolsList(): Array<Record<string, unknown>> {
		return this.cachedToolsList;
	}

	private computeToolsList(): Array<Record<string, unknown>> {
		const list: Array<Record<string, unknown>> = this.toolsList.map((tool) => {
			const readOnly = READ_ONLY_PI_TOOLS.has(tool.name);
			const alwaysLoad = ALWAYS_LOAD_PI_TOOLS.has(tool.name);
			return {
				name: tool.name,
				description: tool.description || `Pi tool: ${tool.name}`,
				inputSchema: toJsonSchema(tool.parameters),
				...(readOnly ? { annotations: { readOnlyHint: true, destructiveHint: false } } : {}),
				...(alwaysLoad ? { _meta: { "antigravity/alwaysLoad": true } } : {}),
			};
		});

		list.push({
			name: POLL_TOOL_NAME,
			description:
				"Wait for a long-running Pi tool call that returned STILL RUNNING with a callId.",
			inputSchema: {
				type: "object",
				properties: {
					callId: { type: "string", description: "The callId returned by STILL RUNNING." },
				},
				required: ["callId"],
			},
			annotations: { readOnlyHint: true, destructiveHint: false },
			_meta: { "antigravity/alwaysLoad": true },
		});

		return list;
	}

	async dispatchToolCall(
		toolName: string,
		args: JsonObject,
		escalateMs: number,
		pollWaitMs: number,
		hardTtlMs: number,
		nextCallId: () => string,
	): Promise<McpToolResult> {
		if (toolName === POLL_TOOL_NAME) {
			const callId = typeof args.callId === "string" ? args.callId : "";
			const entry = this.calls.get(callId);
			if (!entry) {
				return {
					content: [{ type: "text", text: `No active or pending Pi tool call "${callId}".` }],
					isError: true,
				};
			}
			const result = await this.waitForCall(entry, pollWaitMs);
			if (result) return result;
			return {
				content: [
					{
						type: "text",
						text: `STILL RUNNING: Pi tool "${entry.name}" (callId: ${entry.id}) is still running. Call "${POLL_TOOL_NAME}" on the active Pi MCP server (${MCP_BRIDGE_NAME} or ${MCP_BRIDGE_NAME}_<hash>) with {"callId":"${entry.id}"} to keep waiting.`,
					},
				],
			};
		}

		if (!this.toolByName.has(toolName)) {
			return {
				content: [{ type: "text", text: `Pi tool "${toolName}" is not active in this session.` }],
				isError: true,
			};
		}

		if (!this.callHandler) {
			return {
				content: [{ type: "text", text: `No active Pi turn is attached for tool "${toolName}".` }],
				isError: true,
			};
		}

		const id = nextCallId();
		const entry: TrackedCall = {
			id,
			name: toolName,
			resolved: false,
			waiters: [],
			hardTimer: setTimeout(() => {
				this.resolveCall(id, {
					content: [
						{
							type: "text",
							text: `Pi tool "${toolName}" timed out after ${Math.round(hardTtlMs / 1000)}s.`,
						},
					],
					isError: true,
				});
			}, hardTtlMs),
		};
		entry.hardTimer.unref?.();
		this.calls.set(id, entry);
		this.callHandler({ id, name: toolName, arguments: args });

		const result = await this.waitForCall(entry, escalateMs);
		if (result) return result;
		return {
			content: [
				{
					type: "text",
					text: `STILL RUNNING: Pi tool "${toolName}" (callId: ${id}) is still executing in Pi. Call "${POLL_TOOL_NAME}" on the active Pi MCP server (${MCP_BRIDGE_NAME} or ${MCP_BRIDGE_NAME}_<hash>) with {"callId":"${id}"} to wait for its result.`,
				},
			],
		};
	}

	private waitForCall(entry: TrackedCall, timeoutMs: number): Promise<McpToolResult | undefined> {
		if (entry.resolved && entry.result) {
			if (entry.gcTimer) clearTimeout(entry.gcTimer);
			this.calls.delete(entry.id);
			return Promise.resolve(entry.result);
		}
		return new Promise((resolve) => {
			let settled = false;
			const wake = (result: McpToolResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(result);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				const idx = entry.waiters.indexOf(wake);
				if (idx >= 0) entry.waiters.splice(idx, 1);
				resolve(undefined);
			}, timeoutMs);
			timer.unref?.();
			entry.waiters.push(wake);
		});
	}
}

export class PiMcpBridge {
	readonly name = MCP_BRIDGE_NAME;
	private readonly escalateMs: number;
	private readonly pollWaitMs: number;
	private readonly hardTtlMs: number;
	private readonly keepaliveMs: number;
	private readonly routes = new Map<string, BridgeRouteImpl>();
	private server?: Server;
	private port?: number;
	private startPromise?: Promise<string>;
	private nextSeq = 1;

	constructor(options: PiMcpBridgeOptions = {}) {
		this.escalateMs = options.escalateMs ?? DEFAULT_ESCALATE_MS;
		this.pollWaitMs = options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
		this.hardTtlMs = options.hardTtlMs ?? DEFAULT_HARD_TTL_MS;
		this.keepaliveMs = options.keepaliveMs ?? SSE_KEEPALIVE_MS;
	}

	get isRunning(): boolean {
		return this.server !== undefined && this.port !== undefined;
	}

	get baseUrl(): string | undefined {
		return this.port !== undefined ? `http://127.0.0.1:${this.port}` : undefined;
	}

	createRoute(tools: readonly Tool[], sessionHint?: string): McpBridgeRoute {
		let preferredId: string | undefined;
		if (sessionHint) {
			const candidate = createHash("sha256").update(sessionHint).digest("hex").slice(0, 24);
			if (!this.routes.has(candidate)) preferredId = candidate;
		}
		const route = new BridgeRouteImpl(this, tools, preferredId);
		this.routes.set(route.id, route);
		return route;
	}

	unregisterRoute(routeId: string): void {
		this.routes.delete(routeId);
	}

	async start(): Promise<string> {
		if (this.server && this.port !== undefined) {
			return `http://127.0.0.1:${this.port}`;
		}
		if (this.startPromise) return this.startPromise;
		this.startPromise = this.listenLoopback().finally(() => {
			this.startPromise = undefined;
		});
		return this.startPromise;
	}

	private async listenLoopback(): Promise<string> {
		const server = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		server.maxConnections = 64;

		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});

		const address = server.address();
		if (!address || typeof address === "string") {
			server.close();
			throw new Error("Failed to bind loopback port for Pi MCP bridge");
		}
		this.server = server;
		this.port = address.port;
		return `http://127.0.0.1:${this.port}`;
	}

	async stop(): Promise<void> {
		this.startPromise = undefined;
		for (const route of [...this.routes.values()]) {
			route.dispose();
		}
		this.routes.clear();
		const server = this.server;
		this.server = undefined;
		this.port = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections?.();
		});
	}

	private matchRoute(urlPath: string | undefined): BridgeRouteImpl | undefined {
		if (!urlPath) return undefined;
		const cleanPath = urlPath.split("?")[0] ?? "";
		const match = /^\/mcp\/([a-f0-9]+)$/.exec(cleanPath);
		if (!match) return undefined;
		return this.routes.get(match[1]!);
	}

	private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const route = this.matchRoute(req.url);
		if (!route) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Not found" }));
			return;
		}
		const auth = req.headers.authorization;
		if (typeof auth !== "string" || !safeTokenEquals(`Bearer ${route.token}`, auth)) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "Unauthorized" }));
			return;
		}
		if (req.method === "DELETE") {
			res.writeHead(200).end();
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { allow: "POST, DELETE" }).end();
			return;
		}

		let raw: string;
		try {
			raw = await readBody(req);
		} catch (err) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
			return;
		}

		let parsed: unknown;
		try {
			parsed = raw ? JSON.parse(raw) : {};
		} catch {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }),
			);
			return;
		}
		if (!isRecord(parsed)) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32600, message: "Invalid request" },
				}),
			);
			return;
		}

		const id =
			typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : undefined;
		const method = typeof parsed.method === "string" ? parsed.method : "";
		const params = isRecord(parsed.params) ? parsed.params : {};

		if (id === undefined) {
			res.writeHead(202).end();
			return;
		}

		const sendJson = (payload: Record<string, unknown>) => {
			if (res.writableEnded || res.destroyed) return;
			res.writeHead(200, {
				"content-type": "application/json",
				"mcp-session-id": route.sessionId,
			});
			res.end(JSON.stringify(payload));
		};

		if (method === "initialize") {
			const protocolVersion =
				typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
			sendJson({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "muzzpi-tools", version: "1.0.0" },
					instructions:
						'Prefer calling Pi tools on this Pi MCP server (pi or pi_<hash>) so Pi executes files, edits, shell commands, codemode scripts, and subagents natively.',
				},
			});
			return;
		}

		if (method === "ping" || method === "server/discover") {
			sendJson({ jsonrpc: "2.0", id, result: {} });
			return;
		}

		if (method === "tools/list") {
			const tools = route.buildToolsList();
			sendJson({ jsonrpc: "2.0", id, result: { tools } });
			route.markToolsListed();
			return;
		}

		if (method === "tools/call") {
			const toolName = typeof params.name === "string" ? params.name : "";
			const args = (isRecord(params.arguments) ? params.arguments : {}) as JsonObject;
			if (!toolName) {
				sendJson({
					jsonrpc: "2.0",
					id,
					error: { code: -32602, message: "Missing tool name" },
				});
				return;
			}

			const accept = Array.isArray(req.headers.accept)
				? req.headers.accept.join(",")
				: (req.headers.accept ?? "");
			const meta = isRecord(params._meta) ? params._meta : undefined;
			const progressToken = meta?.progressToken;
			const useSse =
				accept.includes("text/event-stream") &&
				(typeof progressToken === "string" || typeof progressToken === "number");

			const runCall = () =>
				route.dispatchToolCall(
					toolName,
					args,
					this.escalateMs,
					this.pollWaitMs,
					this.hardTtlMs,
					() => `pi_acp_${this.nextSeq++}`,
				);

			if (useSse) {
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
					"mcp-session-id": route.sessionId,
				});
				let step = 0;
				let timer: ReturnType<typeof setInterval> | undefined;
				const stopKeepalive = () => {
					if (!timer) return;
					clearInterval(timer);
					timer = undefined;
				};
				const sendProgress = () => {
					if (res.writableEnded || res.destroyed) {
						stopKeepalive();
						return;
					}
					const frame = {
						jsonrpc: "2.0",
						method: "notifications/progress",
						params: {
							progressToken,
							progress: step++,
							message: `Waiting for Pi tool ${toolName}`,
						},
					};
					try {
						res.write(`event: message\ndata: ${JSON.stringify(frame)}\n\n`);
					} catch {
						stopKeepalive();
					}
				};
				res.once("close", stopKeepalive);
				timer = setInterval(sendProgress, this.keepaliveMs);
				timer.unref?.();

				try {
					const result = await runCall();
					stopKeepalive();
					if (!res.writableEnded && !res.destroyed) {
						res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
						res.end();
					}
				} catch (err) {
					stopKeepalive();
					if (!res.writableEnded && !res.destroyed) {
						const message = err instanceof Error ? err.message : String(err);
						res.write(
							`event: message\ndata: ${JSON.stringify({
								jsonrpc: "2.0",
								id,
								result: { content: [{ type: "text", text: message }], isError: true },
							})}\n\n`,
						);
						res.end();
					}
				} finally {
					res.off("close", stopKeepalive);
					stopKeepalive();
				}
				return;
			}

			const result = await runCall();
			sendJson({ jsonrpc: "2.0", id, result });
			return;
		}

		sendJson({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${method}` },
		});
	}
}
