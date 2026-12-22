export const ACP_PROTOCOL_VERSION = 1;
export const ACP_AUTH_REQUIRED_CODE = -32000;
export const ACP_SESSION_NOT_FOUND_CODE = -32002;

export interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string;
}

export interface AcpInitializeResult {
	protocolVersion: number;
	agentInfo?: { name?: string; version?: string };
	authMethods?: AcpAuthMethod[];
	agentCapabilities?: {
		loadSession?: boolean;
		promptCapabilities?: {
			image?: boolean;
			audio?: boolean;
			embeddedContext?: boolean;
		};
		sessionCapabilities?: {
			resume?: Record<string, unknown>;
			close?: Record<string, unknown>;
			load?: Record<string, unknown>;
			list?: Record<string, unknown>;
			fork?: Record<string, unknown>;
			additionalDirectories?: Record<string, unknown>;
		};
		mcpCapabilities?: {
			http?: boolean;
		};
		auth?: {
			logout?: Record<string, unknown>;
		};
		_meta?: {
			antigravity?: {
				tier?: boolean;
				systemPrompt?: { append?: boolean };
				autoReview?: boolean;
				turnUsage?: boolean;
			};
		};
	};
}

export interface AcpMcpHttpServer {
	type: "http";
	name: string;
	url: string;
	headers: Array<{ name: string; value: string }>;
}

export interface AcpConfigOptionChoice {
	value: string;
	name: string;
	description?: string;
}

export interface AcpConfigOptionGroup {
	group: string;
	name: string;
	options: AcpConfigOptionChoice[];
}

export interface AcpConfigOption {
	id: string;
	name: string;
	category?: string | null;
	type: string;
	currentValue: string | boolean;
	options?: Array<AcpConfigOptionChoice | AcpConfigOptionGroup>;
}

export interface AcpModelInfo {
	modelId: string;
	name: string;
	description?: string;
}

export interface AcpSessionMeta {
	antigravity?: {
		tier?: { name?: string };
	};
}

export interface AcpSessionState {
	sessionId: string;
	models?: {
		currentModelId?: string;
		availableModels?: AcpModelInfo[];
	};
	modes?: {
		currentModeId?: string;
		availableModes?: Array<{ id: string; name: string; description?: string }>;
	};
	configOptions?: AcpConfigOption[];
	_meta?: AcpSessionMeta;
}

export interface AcpSessionOpenParams {
	cwd: string;
	mcpServers: AcpMcpHttpServer[];
	additionalDirectories?: string[];
	_meta?: {
		antigravity?: {
			systemPrompt?: { append: string };
			eagerMcpServers?: string[];
		};
		jetbrains?: {
			air?: {
				fork?: { messageId: string };
			};
		};
	};
}

export interface AcpSessionResumeParams extends AcpSessionOpenParams {
	sessionId: string;
}

export type AcpSessionForkParams = AcpSessionResumeParams;

export type AcpPromptBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "resource"; resource: { uri: string; mimeType: string; text: string } };

export interface AcpPromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason?: string;
	usage?: AcpPromptUsage;
	error?: { message?: string } | string;
	_meta?: Record<string, unknown>;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpRequestPermissionParams {
	sessionId: string;
	toolCall?: {
		toolCallId?: string;
		name?: string;
		title?: string;
		kind?: string;
		args?: unknown;
		rawInput?: unknown;
		locations?: Array<{ path?: string; line?: number }>;
	};
	options?: AcpPermissionOption[];
}

export type AcpRequestPermissionResult = {
	outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
};

export interface AcpElicitationField {
	type?: string;
	title?: string;
	description?: string;
	oneOf?: Array<{ const?: string; title?: string }>;
	items?: { anyOf?: Array<{ const?: string; title?: string }> };
}

export interface AcpElicitationParams {
	sessionId?: string;
	message?: string;
	requestedSchema?: {
		properties?: Record<string, AcpElicitationField>;
		required?: string[];
	};
}

export type AcpElicitationResult =
	| { action: "accept"; content: Record<string, unknown> }
	| { action: "cancel" }
	| { action: "decline" };

export interface AcpSessionUpdateNotification {
	sessionId: string;
	update: Record<string, unknown> & { sessionUpdate: string };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function flattenConfigChoices(option: AcpConfigOption | undefined): AcpConfigOptionChoice[] {
	if (!option?.options) return [];
	const out: AcpConfigOptionChoice[] = [];
	for (const entry of option.options) {
		if ("options" in entry && Array.isArray(entry.options)) {
			out.push(...entry.options);
		} else if ("value" in entry && typeof entry.value === "string") {
			out.push(entry);
		}
	}
	return out;
}

export function redactSecrets(text: string): string {
	return text
		.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
		.replace(/\bya29\.[A-Za-z0-9._-]+/g, "[REDACTED]")
		.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
		.replace(/([?&](?:code|token|access_token|refresh_token|key)=)[^&\s]+/gi, "$1[REDACTED]");
}
