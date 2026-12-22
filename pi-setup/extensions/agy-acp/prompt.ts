import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Message, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { ANSWER_PLACEMENT_RULE, REPLY_FORMAT_RULE } from "./harness-rules";
import type { AcpPromptBlock } from "./protocol";

const MAX_HANDOFF_CHARS = 120_000;
const MAX_MESSAGE_CHARS = 6_000;
const MAX_TOOL_RESULT_CHARS = 24_000;

export interface AgyLoadedRules {
	replyFormat: boolean;
	answerPlacement: boolean;
}

// Memoized once per process (and per cwd for project files) so the prompt prefix stays byte-stable across turns.
let cachedAgyHeadings: Set<string> | undefined;
let cachedAgySkills: Set<string> | undefined;
let cachedAgyRules: AgyLoadedRules | undefined;
const cachedProjectContextFiles = new Map<string, { agents: boolean; claude: boolean }>();

function getProjectContextFiles(cwd: string): { agents: boolean; claude: boolean } {
	let entry = cachedProjectContextFiles.get(cwd);
	if (!entry) {
		entry = {
			agents: existsSync(join(cwd, "AGENTS.md")),
			claude: existsSync(join(cwd, "CLAUDE.md")),
		};
		cachedProjectContextFiles.set(cwd, entry);
	}
	return entry;
}

function getAgyGlobalHeadings(): Set<string> {
	if (cachedAgyHeadings) return cachedAgyHeadings;
	const headings = new Set<string>();
	try {
		const content = readFileSync(join(homedir(), ".gemini", "GEMINI.md"), "utf8");
		for (const match of content.matchAll(/^#{1,3}\s+(.+?)\s*$/gm)) {
			headings.add(match[1]!.toLowerCase());
		}
	} catch {}
	cachedAgyHeadings = headings;
	return headings;
}

function getAgyLoadedSkills(): Set<string> {
	if (cachedAgySkills) return cachedAgySkills;
	const names = new Set<string>();
	const dirs = [
		join(homedir(), ".gemini", "skills"),
		join(homedir(), ".gemini", "config", "skills"),
		join(homedir(), ".agents", "skills"),
	];
	for (const dir of dirs) {
		try {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory() || entry.isSymbolicLink()) names.add(entry.name.toLowerCase());
			}
		} catch {}
	}
	cachedAgySkills = names;
	return names;
}

export function getAgyLoadedRules(): AgyLoadedRules {
	if (cachedAgyRules) return cachedAgyRules;
	const rulesDir = join(homedir(), ".gemini", "config", "rules");
	cachedAgyRules = {
		replyFormat: existsSync(join(rulesDir, "response-format.md")),
		answerPlacement: existsSync(join(rulesDir, "where-answers-go.md")),
	};
	return cachedAgyRules;
}

export function stripDuplicatePreambleSections(
	preamble: string,
	agyHeadings: ReadonlySet<string>,
	hasAgyReplyFormat = false,
): string {
	let result = preamble;
	if (hasAgyReplyFormat) {
		result = result.replace(/\n*## Terminal formatting\n[\s\S]*?(?=\nWhen a turn changed something|\n# |\n*$)/, "\n");
	}
	if (agyHeadings.size === 0) return result;
	const matches = [...result.matchAll(/^#\s+(.+?)\s*$/gm)];
	if (matches.length === 0) return result;
	const kept: string[] = [];
	const prefix = result.slice(0, matches[0]!.index).trim();
	if (prefix) kept.push(prefix);
	for (let i = 0; i < matches.length; i++) {
		const title = matches[i]![1]!.toLowerCase();
		const start = matches[i]!.index!;
		const end = i + 1 < matches.length ? matches[i + 1]!.index! : result.length;
		// Keep Tool use even if GEMINI.md also has a "Tool use" heading: Pi's carries subagent models and codemode.
		if (title !== "tool use" && title !== "agents.md" && agyHeadings.has(title)) continue;
		const slice = result.slice(start, end).trim();
		if (slice) kept.push(slice);
	}
	return kept.join("\n\n");
}

export function filterDuplicateSkills(
	skillsSection: string,
	agySkills: ReadonlySet<string>,
): string {
	if (agySkills.size === 0) return skillsSection;
	const filtered = skillsSection
		.replace(/\s*<skill>\s*<name>([^<]+)<\/name>[\s\S]*?<\/skill>/g, (full, name: string) =>
			agySkills.has(name.trim().toLowerCase()) ? "" : full,
		)
		.trim();
	return filtered.includes("<skill>") ? filtered : "";
}

function stripModelTag(text: string | undefined): string | undefined {
	if (!text) return text;
	const stripped = text.replace(/\n*<model>[\s\S]*?<\/model>\n*/g, "\n\n").trim();
	return stripped || undefined;
}

export function extractDeduplicatedPiPrompt(
	allMessages: readonly Message[],
	fallbackPrompt: string | undefined,
	cwd: string,
	overrides?: {
		agyHeadings?: ReadonlySet<string>;
		agySkills?: ReadonlySet<string>;
		hasProjectAgentsMd?: boolean;
		hasAgyReplyFormat?: boolean;
	},
): string | undefined {
	const first = allMessages[0] as { role?: string; sections?: Record<string, unknown> } | undefined;
	if (!first || first.role !== "system" || !first.sections || typeof first.sections !== "object") {
		return stripModelTag(fallbackPrompt);
	}

	const agyHeadings = overrides?.agyHeadings ?? getAgyGlobalHeadings();
	const agySkills = overrides?.agySkills ?? getAgyLoadedSkills();
	const hasAgyReplyFormat = overrides?.hasAgyReplyFormat ?? getAgyLoadedRules().replyFormat;
	const projectFiles = getProjectContextFiles(cwd);
	const hasAgentsMd = overrides?.hasProjectAgentsMd ?? projectFiles.agents;
	const hasClaudeMd = projectFiles.claude;

	const parts: string[] = [];
	for (const [key, raw] of Object.entries(first.sections)) {
		if (typeof raw !== "string" || !raw.trim()) continue;
		// AGY owns model identity and switches models natively via session/set_config_option.
		if (key === "model") continue;
		if (key === "project_context") {
			if (hasAgentsMd && !hasClaudeMd) {
				parts.push(
					"Project AGENTS.md is already loaded by AGY. If it was truncated, read AGENTS.md with pi/read when needed.",
				);
				continue;
			}
			parts.push(raw.trim());
			continue;
		}
		if (key === "preamble") {
			const trimmed = stripDuplicatePreambleSections(raw, agyHeadings, hasAgyReplyFormat);
			if (trimmed) parts.push(trimmed);
			continue;
		}
		if (key === "rules") {
			if (agyHeadings.has("the rules")) continue;
			parts.push(raw.trim());
			continue;
		}
		if (key === "skills") {
			const filtered = filterDuplicateSkills(raw, agySkills);
			if (filtered) parts.push(filtered);
			continue;
		}
		parts.push(raw.trim());
	}
	return parts.length > 0 ? parts.join("\n\n") : stripModelTag(fallbackPrompt);
}

export const AGY_BRAIN_OVERRIDES = `# Pi harness overrides for AGY

These Pi harness rules override AGY's built-in prompt, its GEMINI.md, its config rules and its skills wherever they conflict.

- Never call AGY's built-in tools (read_file, write_file, edit_file, run_command, grep_search, find_by_name, list_dir, search_web, ask_question, invoke_subagent, define_subagent, manage_subagents, manage_task, send_message, update_steps, schedule, run_workflow, swarm) for file, shell, search, web or planning work — and never fall back to them when a Pi tool refuses a secret or blocked action. Pi's bridged tools on MCP server "pi" do that work. If AGY offloads a long tool output into \`.system_generated/steps/*/output.txt\`, read it with Pi's \`read\` tool (\`read_range\`). The only exception for AGY's \`read_file\` is an image AGY offloaded as \`media_*\` in \`.system_generated/steps/\` after a Pi tool returned it.
- If AGY prefixes Pi tools with a hash after reconnect or fork (e.g. \`mcp_pi_<hash>_bash\` vs \`mcp_pi_bash\`), always call whichever \`mcp_pi_*\` tool names are declared in the current turn and use that same \`pi_<hash>\` server name in \`call_mcp_tool\`.
- Use Pi's native web and sub-agent tools (\`read_web_page\`, \`web_search\`, \`chad\`, \`delegate\`, \`oracle\`, \`finder\`, \`librarian\`, \`review_code\`) instead of standalone AGY workflows such as the \`crawl\` CLI or \`pi-worker\`.
- Load any skill via Pi's \`skill\` tool (or \`pi/read\` for skills listed in AGY's \`<skills>\` block); ignore AGY-only built-in skills (\`run-workflow\`, \`swarm_*\`, \`conversations\`, \`agy-customizations\`).
- For temporary scripts and test files use the project's \`.scratch/\` directory (create it if needed). Never write files into AGY's brain or artifact directory (\`~/.gemini/antigravity-cli/brain\`), including its scratch and \`.system_generated\` folders.
- Ignore AGY's built-in slash command suggestions, artifact workflow, and clickable \`file://\` link instructions; follow Pi's commands and the rules "How your replies look" and "Where your answers go".`;

// Two exact strings in Pi's prompt trigger Google's policy_guardian fake-429 when sent
// inside system instructions. Rewording the first and dropping the Pi-docs index line
// preserves all user rules, AGENTS.md, and tool routing.
const PI_OPENING_TRIGGER = "running inside pi, a coding agent harness";
const PI_OPENING_SAFE = "running inside the pi coding agent harness";
const PI_DOCS_INDEX_PREFIX = "- When asked about: extensions (docs/";

export function scrubPolicyTriggers(systemPrompt: string): string {
	return systemPrompt
		.split("\n")
		.filter((line) => !line.startsWith(PI_DOCS_INDEX_PREFIX))
		.join("\n")
		.replaceAll(PI_OPENING_TRIGGER, PI_OPENING_SAFE)
		.trim();
}

export function buildEphemeralSystemAppend(piSystemPrompt: string | undefined): string {
	const base = "Do not call any tools. Reply with plain text only.";
	const scrubbed = piSystemPrompt ? scrubPolicyTriggers(piSystemPrompt) : "";
	return scrubbed ? `${base}\n\n${scrubbed}` : base;
}

const AGY_TO_PI_TOOL_PAIRS: ReadonlyArray<readonly [agyTool: string, piTool: string]> = [
	["read_file", "read"],
	["edit_file", "edit"],
	["write_file", "write"],
	["run_command", "bash"],
	["ask_question", "ask"],
	["search_web", "web_search"],
];

export function buildOptionBSystemAppend(
	piSystemPrompt: string | undefined,
	tools: readonly Tool[],
	agyRules: AgyLoadedRules = getAgyLoadedRules(),
): string {
	const toolNames = tools.map((t) => t.name).sort();
	const toolSet = new Set(toolNames);
	const hasCodemode = toolSet.has("codemode");

	const routing: string[] = [
		'You are running inside Pi Coding Agent with Pi\'s native harness tools bridged on MCP server "pi".',
	];
	if (toolNames.length > 0) {
		routing.push(`Bridged Pi tools on MCP server "pi": ${toolNames.join(", ")}.`);
		const overrides = AGY_TO_PI_TOOL_PAIRS.filter(([, piTool]) => toolSet.has(piTool)).map(
			([agyTool, piTool]) => `${agyTool} -> pi/${piTool}`,
		);
		const subagents = ["chad", "delegate", "oracle", "finder", "librarian", "review_code"].filter(
			(t) => toolSet.has(t),
		);
		if (subagents.length > 0) {
			overrides.push(`invoke_subagent -> pi/${subagents.join("|")}`);
		}
		const mappingLine = overrides.length > 0 ? ` Tool mapping: ${overrides.join(", ")}.` : "";
		routing.push(
			`Always use Pi's bridged tools on MCP server "pi" (or "pi_<hash>" if hashed on reconnect/fork — mcp_pi_* or call_mcp_tool with that ServerName) instead of AGY's built-in file, search, shell, question, or subagent tools.${mappingLine} Pi's tools enforce file locks, undo tracking, comment guardrails, secret scrubbing, and Pi's searchd index.`,
		);
		routing.push(
			'If a long-running Pi tool returns "STILL RUNNING" with a callId, call "pi_poll_tool" on that same Pi MCP server with {"callId":"<id>"} until it completes.',
		);
	}
	if (hasCodemode) {
		routing.push(
			"When a task needs multiple file reads, searches, or shell checks, batch them into one call to Pi's codemode tool and return only the filtered summary instead of running many single-step tool calls.",
		);
	}

	const sections = [routing.join("\n\n")];
	const scrubbed = piSystemPrompt ? scrubPolicyTriggers(piSystemPrompt) : "";
	if (scrubbed) sections.push(scrubbed);
	if (!agyRules.replyFormat) sections.push(REPLY_FORMAT_RULE);
	if (!agyRules.answerPlacement) sections.push(ANSWER_PLACEMENT_RULE);
	sections.push(AGY_BRAIN_OVERRIDES);
	return sections.join("\n\n");
}

export function neutralizeSlashCommand(text: string): string {
	if (!text.startsWith("/")) return text;
	return `\u200B${text}`;
}

export function userMessageToPromptBlocks(
	message: Message,
	allowImages: boolean,
): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	if (typeof message.content === "string") {
		const trimmed = message.content.trim();
		if (trimmed) blocks.push({ type: "text", text: neutralizeSlashCommand(trimmed) });
		return blocks;
	}
	if (!Array.isArray(message.content)) return blocks;

	let firstText = true;
	for (const part of message.content) {
		if (part.type === "text" && part.text) {
			const text = firstText ? neutralizeSlashCommand(part.text) : part.text;
			firstText = false;
			blocks.push({ type: "text", text });
		} else if (part.type === "image" && part.data && part.mimeType) {
			if (allowImages) {
				blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
			} else {
				blocks.push({ type: "text", text: "[image omitted: model does not accept images]" });
			}
		}
	}
	return blocks;
}

function summarizeToolArgs(args: unknown): string {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const entries = Object.entries(args as Record<string, unknown>);
	if (entries.length === 0) return "";
	try {
		const compact = JSON.stringify(args).replace(/\s+/g, " ");
		return compact.length <= 160 ? ` ${compact}` : ` ${compact.slice(0, 157)}...`;
	} catch {
		return "";
	}
}

export function extractPlainText(message: Message): string {
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	const parts: string[] = [];
	let images = 0;
	for (const part of message.content) {
		if (part.type === "text" && part.text) {
			parts.push(part.text);
		} else if (part.type === "image") {
			images += 1;
		} else if (part.type === "toolCall") {
			parts.push(`[tool call: ${part.name}${summarizeToolArgs((part as { arguments?: unknown }).arguments)}]`);
		}
	}
	if (images > 0) parts.push(`[${images} image${images > 1 ? "s" : ""} attached]`);
	return parts.join("\n").trim();
}

function clipMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = maxChars - head - 24;
	return `${text.slice(0, head)}\n...[truncated]...\n${text.slice(text.length - tail)}`;
}

function formatHistorySlice(
	messages: readonly Message[],
	tag: string,
	header: string,
): string | undefined {
	const filtered = messages.filter(
		(m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
	);
	if (filtered.length === 0) return undefined;

	const entries: string[] = [];
	let budget = MAX_HANDOFF_CHARS;
	for (let i = filtered.length - 1; i >= 0; i--) {
		const msg = filtered[i]!;
		const text = extractPlainText(msg);
		if (!text) continue;
		const label =
			msg.role === "user"
				? "User"
				: msg.role === "assistant"
					? "Assistant"
					: `ToolResult(${(msg as { toolName?: string }).toolName ?? "tool"})`;
		const line = `[${label}]: ${clipMiddle(text, MAX_MESSAGE_CHARS)}`;
		if (line.length + 2 > budget && entries.length > 0) break;
		entries.unshift(line);
		budget -= line.length + 2;
	}

	if (entries.length === 0) return undefined;
	return [`<${tag}>`, header, ...entries, `</${tag}>`].join("\n\n");
}

export function buildPriorContextHandoff(
	messages: readonly Message[],
	endExclusive: number,
): string | undefined {
	return formatHistorySlice(
		messages.slice(0, endExclusive),
		"pi_conversation_context",
		"Prior turns from this Pi session (for continuity only; do not re-execute completed tool calls):",
	);
}

export function buildInterveningContextDelta(messages: readonly Message[]): string | undefined {
	return formatHistorySlice(
		messages,
		"pi_context_since_last_turn",
		"Turns that happened in Pi since your last reply (for continuity only; do not re-execute completed tool calls):",
	);
}

export function formatDetachedToolResults(
	results: readonly ToolResultMessage[],
	allowImages: boolean,
): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	const lines: string[] = [
		"<pi_tool_results>",
		"The Pi tool call(s) you started have finished. Continue from these results:",
	];
	for (const msg of results) {
		const textParts: string[] = [];
		for (const item of msg.content ?? []) {
			if (item.type === "text" && item.text) {
				textParts.push(item.text);
			} else if (item.type === "image" && item.data && item.mimeType && allowImages) {
				blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
			}
		}
		const body = clipMiddle(
			textParts.join("\n").trim() || (msg.isError ? "(error)" : "(no output)"),
			MAX_TOOL_RESULT_CHARS,
		);
		const status = msg.isError ? " error" : "";
		lines.push(`[ToolResult ${msg.toolName} id=${msg.toolCallId}${status}]:\n${body}`);
	}
	lines.push("</pi_tool_results>");
	blocks.unshift({ type: "text", text: lines.join("\n\n") });
	return blocks;
}

export function formatSteerAddendum(
	steers: readonly Message[],
): { text: string; images: Array<{ data: string; mimeType: string }> } | undefined {
	const texts: string[] = [];
	const images: Array<{ data: string; mimeType: string }> = [];
	for (const msg of steers) {
		if (typeof msg.content === "string") {
			const trimmed = msg.content.trim();
			if (trimmed) texts.push(trimmed);
		} else if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (part.type === "text" && part.text.trim()) {
					texts.push(part.text.trim());
				} else if (part.type === "image" && part.data && part.mimeType) {
					images.push({ data: part.data, mimeType: part.mimeType });
				}
			}
		}
	}
	if (texts.length === 0 && images.length === 0) return undefined;
	const body = texts.length > 0 ? texts.join("\n\n") : "(attached image(s))";
	return {
		text: `<pi_user_steer>\nMessage(s) delivered in Pi while the tool was running:\n\n${body}\n</pi_user_steer>`,
		images,
	};
}

export function findTrailingUserRunStart(messages: readonly Message[]): number {
	if (messages.length === 0 || messages[messages.length - 1]!.role !== "user") return -1;
	let start = messages.length - 1;
	while (start > 0 && messages[start - 1]!.role === "user") {
		start -= 1;
	}
	return start;
}

export function hashPrefix(messages: readonly Message[], count: number): string {
	const h = createHash("sha256");
	const limit = Math.min(count, messages.length);
	for (let i = 0; i < limit; i++) {
		const m = messages[i]!;
		h.update(`${m.role}:`);
		if (m.role === "toolResult") {
			h.update(`${(m as { toolCallId?: string }).toolCallId ?? ""}:`);
		}
		if (typeof m.content === "string") {
			h.update(m.content.trim());
		} else if (Array.isArray(m.content)) {
			for (const part of m.content) {
				if (part.type === "text" && part.text) {
					h.update(`t:${part.text}\x1f`);
				} else if (part.type === "image") {
					h.update(`i:${part.mimeType ?? ""}:${part.data?.length ?? 0}\x1f`);
				} else if (part.type === "toolCall") {
					h.update(`c:${part.id}:${part.name}\x1f`);
				}
			}
		}
		h.update("\0");
	}
	return h.digest("hex").slice(0, 24);
}

export function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 24);
}
