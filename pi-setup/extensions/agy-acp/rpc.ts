import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { ACP_AUTH_REQUIRED_CODE, ACP_SESSION_NOT_FOUND_CODE, isRecord } from "./protocol";

const MAX_LINE_BYTES = 32 * 1024 * 1024;

export class AcpRpcError extends Error {
	readonly method: string;
	readonly code: number;
	readonly data?: unknown;

	constructor(method: string, code: number, message: string, data?: unknown) {
		const detail = extractErrorDetail(data);
		const full = detail && !message.includes(detail) ? `${message}: ${detail}` : message;
		super(`ACP ${method} (${code}): ${full}`);
		this.name = "AcpRpcError";
		this.method = method;
		this.code = code;
		this.data = data;
	}

	get isAuthRequired(): boolean {
		return (
			this.code === ACP_AUTH_REQUIRED_CODE ||
			/authentication required|not authenticated|login required/i.test(this.message)
		);
	}

	get isSessionNotFound(): boolean {
		return this.code === ACP_SESSION_NOT_FOUND_CODE;
	}
}

function extractErrorDetail(data: unknown): string | undefined {
	if (typeof data === "string" && data.trim()) return data.trim();
	if (!isRecord(data)) return undefined;
	for (const key of ["details", "detail", "message", "reason"]) {
		const value = data[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
	cleanupAbort?: () => void;
}

export type RpcRequestHandler = (params: unknown) => Promise<unknown> | unknown;
export type RpcNotificationHandler = (params: unknown) => void;

export interface AcpRpcOptions {
	onMalformedLine?: (line: string) => void;
	onFrameOverflow?: (bytes: number) => void;
}

export class AcpRpc {
	private readonly input: Readable;
	private readonly output: Writable;
	private readonly options: AcpRpcOptions;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly requestHandlers = new Map<string, RpcRequestHandler>();
	private readonly notificationHandlers = new Map<string, RpcNotificationHandler>();
	private nextId = 1;
	private closed = false;
	private buffer = "";
	private readonly decoder = new StringDecoder("utf8");
	private readonly onData: (chunk: Buffer | string) => void;
	private readonly onOutputError: (err: Error) => void;

	constructor(input: Readable, output: Writable, options: AcpRpcOptions = {}) {
		this.input = input;
		this.output = output;
		this.options = options;

		this.onData = (chunk: Buffer | string) => {
			if (this.closed) return;
			this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
			if (
				this.buffer.length > MAX_LINE_BYTES / 3 &&
				Buffer.byteLength(this.buffer, "utf8") > MAX_LINE_BYTES
			) {
				const size = Buffer.byteLength(this.buffer, "utf8");
				this.buffer = "";
				this.options.onFrameOverflow?.(size);
				this.close(new Error(`ACP stdout frame exceeded ${MAX_LINE_BYTES} bytes`));
				return;
			}
			let pos = 0;
			let nl = this.buffer.indexOf("\n", pos);
			while (nl !== -1) {
				const line = this.buffer.slice(pos, nl).replace(/\r$/, "");
				pos = nl + 1;
				if (line.trim()) this.handleLine(line);
				if (this.closed) return;
				nl = this.buffer.indexOf("\n", pos);
			}
			if (pos > 0) this.buffer = this.buffer.slice(pos);
		};

		this.onOutputError = (err: Error) => {
			this.close(err);
		};

		this.input.on("data", this.onData);
		this.output.on("error", this.onOutputError);
	}

	get isClosed(): boolean {
		return this.closed;
	}

	onRequest(method: string, handler: RpcRequestHandler): void {
		this.requestHandlers.set(method, handler);
	}

	onNotification(method: string, handler: RpcNotificationHandler): void {
		this.notificationHandlers.set(method, handler);
	}

	request<T>(
		method: string,
		params: unknown,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T> {
		if (this.closed) {
			return Promise.reject(new Error(`ACP connection closed before ${method}`));
		}
		if (options?.signal?.aborted) {
			return Promise.reject(new Error(`ACP ${method} aborted`));
		}

		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const entry: PendingRequest = {
				method,
				resolve: resolve as (value: unknown) => void,
				reject,
			};

			if (options?.timeoutMs && options.timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					if (!this.pending.delete(id)) return;
					entry.cleanupAbort?.();
					reject(new Error(`ACP ${method} timed out after ${options.timeoutMs}ms`));
				}, options.timeoutMs);
				entry.timer.unref?.();
			}

			if (options?.signal) {
				const onAbort = () => {
					if (!this.pending.delete(id)) return;
					if (entry.timer) clearTimeout(entry.timer);
					reject(new Error(`ACP ${method} aborted`));
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
				entry.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
			}

			this.pending.set(id, entry);
			try {
				this.writeFrame({ jsonrpc: "2.0", id, method, params });
			} catch (err) {
				this.pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				entry.cleanupAbort?.();
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	notify(method: string, params: unknown): void {
		if (this.closed) return;
		try {
			this.writeFrame({ jsonrpc: "2.0", method, params });
		} catch (err) {
			this.close(err instanceof Error ? err : new Error(String(err)));
		}
	}

	close(reason: Error = new Error("ACP connection closed")): void {
		if (this.closed) return;
		this.closed = true;
		this.decoder.end();
		this.buffer = "";
		this.input.off("data", this.onData);
		this.output.off("error", this.onOutputError);
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();
			entry.reject(reason);
		}
	}

	private writeFrame(frame: Record<string, unknown>): void {
		if (this.closed || this.output.writableEnded || this.output.destroyed) {
			throw new Error("ACP stdin is closed");
		}
		this.output.write(`${JSON.stringify(frame)}\n`);
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.options.onMalformedLine?.(line);
			return;
		}
		if (!isRecord(parsed)) {
			this.options.onMalformedLine?.(line);
			return;
		}

		const hasId = typeof parsed.id === "number" || typeof parsed.id === "string";
		const hasMethod = typeof parsed.method === "string";

		if (hasId && !hasMethod) {
			const id = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
			const entry = this.pending.get(id);
			if (!entry) return;
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();

			if (isRecord(parsed.error)) {
				const code = typeof parsed.error.code === "number" ? parsed.error.code : -32603;
				const message =
					typeof parsed.error.message === "string" ? parsed.error.message : "ACP RPC error";
				entry.reject(new AcpRpcError(entry.method, code, message, parsed.error.data));
			} else {
				entry.resolve(parsed.result);
			}
			return;
		}

		if (hasMethod && hasId) {
			const id = parsed.id as number | string;
			const method = parsed.method as string;
			const handler = this.requestHandlers.get(method);
			if (!handler) {
				this.safeWrite({
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${method}` },
				});
				return;
			}
			void Promise.resolve()
				.then(() => handler(parsed.params))
				.then(
					(result) => {
						this.safeWrite({ jsonrpc: "2.0", id, result });
					},
					(err: unknown) => {
						const message = err instanceof Error ? err.message : String(err);
						this.safeWrite({
							jsonrpc: "2.0",
							id,
							error: { code: -32603, message },
						});
					},
				);
			return;
		}

		if (hasMethod) {
			const handler = this.notificationHandlers.get(parsed.method as string);
			if (handler) {
				try {
					handler(parsed.params);
				} catch {
					// Notification handlers must never break the stdout read loop.
				}
			}
		}
	}

	private safeWrite(frame: Record<string, unknown>): void {
		if (this.closed) return;
		try {
			this.writeFrame(frame);
		} catch {
			// Process exited while answering an inbound request.
		}
	}
}
