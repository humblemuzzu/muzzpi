import * as os from "node:os";
import * as path from "node:path";
import { Container, truncateToWidth, type Component } from "@mariozechner/pi-tui";
import { normalizeForDisplay } from "./box-format";
import { prefsFile, readPrefs, writePrefs } from "./prefs";

export type ToolViewMode = "grouped" | "compact" | "full";
export type ToolGroupExpand = "lines" | "preview";

export const TOOL_VIEW_MODES: readonly ToolViewMode[] = ["grouped", "compact", "full"];
export const DEFAULT_TOOL_VIEW_MODE: ToolViewMode = "grouped";
export const DEFAULT_GROUP_EXPAND: ToolGroupExpand = "lines";
export const TOOL_SHELL = "self" as const;

interface ToolViewBridge {
	mode: ToolViewMode;
	groupExpand: ToolGroupExpand;
	getMode: () => ToolViewMode;
	setMode: (mode: ToolViewMode) => void;
	getGroupExpand: () => ToolGroupExpand;
	setGroupExpand: (expand: ToolGroupExpand) => void;
	subscribe: (fn: (mode: ToolViewMode, groupExpand: ToolGroupExpand) => void) => () => void;
}

const GLOBAL_KEY = "__muzzpiToolView";

function isToolViewMode(value: unknown): value is ToolViewMode {
	return value === "grouped" || value === "compact" || value === "full";
}

function isGroupExpand(value: unknown): value is ToolGroupExpand {
	return value === "lines" || value === "preview";
}

function loadSavedPrefs(): { mode: ToolViewMode; groupExpand: ToolGroupExpand } {
	try {
		const saved = readPrefs(prefsFile("tool-view"));
		return {
			mode: isToolViewMode(saved.mode) ? saved.mode : DEFAULT_TOOL_VIEW_MODE,
			groupExpand: isGroupExpand(saved.groupExpand) ? saved.groupExpand : DEFAULT_GROUP_EXPAND,
		};
	} catch {}
	return { mode: DEFAULT_TOOL_VIEW_MODE, groupExpand: DEFAULT_GROUP_EXPAND };
}

function getBridge(): ToolViewBridge {
	const g = globalThis as Record<string, unknown>;
	const existing = g[GLOBAL_KEY] as ToolViewBridge | undefined;
	if (existing && typeof existing.getMode === "function" && typeof existing.getGroupExpand === "function") return existing;

	const initial = loadSavedPrefs();
	const listeners = new Set<(mode: ToolViewMode, groupExpand: ToolGroupExpand) => void>();
	const saveAndNotify = () => {
		try {
			writePrefs(prefsFile("tool-view"), { mode: bridge.mode, groupExpand: bridge.groupExpand });
		} catch {}
		for (const fn of listeners) {
			try {
				fn(bridge.mode, bridge.groupExpand);
			} catch {}
		}
	};
	const bridge: ToolViewBridge = {
		mode: initial.mode,
		groupExpand: initial.groupExpand,
		getMode() {
			return bridge.mode;
		},
		setMode(next: ToolViewMode) {
			if (!isToolViewMode(next)) return;
			bridge.mode = next;
			saveAndNotify();
		},
		getGroupExpand() {
			return bridge.groupExpand;
		},
		setGroupExpand(next: ToolGroupExpand) {
			if (!isGroupExpand(next)) return;
			bridge.groupExpand = next;
			saveAndNotify();
		},
		subscribe(fn: (mode: ToolViewMode, groupExpand: ToolGroupExpand) => void) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
	};
	g[GLOBAL_KEY] = bridge;
	return bridge;
}

export function getToolViewMode(): ToolViewMode {
	return getBridge().getMode();
}

export function setToolViewMode(mode: ToolViewMode): void {
	getBridge().setMode(mode);
}

export function getToolGroupExpand(): ToolGroupExpand {
	return getBridge().getGroupExpand();
}

export function setToolGroupExpand(expand: ToolGroupExpand): void {
	getBridge().setGroupExpand(expand);
}

export function subscribeToolViewMode(fn: (mode: ToolViewMode, groupExpand: ToolGroupExpand) => void): () => void {
	return getBridge().subscribe(fn);
}

export function isCompactToolView(): boolean {
	return getToolViewMode() !== "full";
}

export function compactPath(raw: string | undefined, cwd?: string): string {
	if (!raw) return "...";
	const trimmed = raw.trim();
	if (!trimmed) return "...";
	if (cwd && path.isAbsolute(trimmed)) {
		const rel = path.relative(cwd, trimmed);
		if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
	}
	const home = os.homedir();
	if (trimmed.startsWith(home)) return `~${trimmed.slice(home.length)}`;
	return trimmed;
}

export function singleLine(text: string, maxLen = 140): string {
	const clean = normalizeForDisplay(text).replace(/[\r\n\t\v\f]+/g, " ").replace(/\s+/g, " ").trim();
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function formatToolRow(
	status: "pending" | "ok" | "error" | "running",
	verb: string,
	target: string,
	stat: string | undefined,
	theme: any,
	pad = 1,
): string {
	const prefix = " ".repeat(Math.max(0, pad));
	const glyph =
		status === "ok"
			? theme.fg("success", "✓")
			: status === "error"
				? theme.fg("error", "✕")
				: status === "running"
					? theme.fg("warning", "◐")
					: theme.fg("muted", "⋯");
	const v = theme.fg("toolTitle", theme.bold(normalizeForDisplay(verb)));
	const t = target ? ` ${theme.fg("dim", singleLine(target, 160))}` : "";
	const s = stat ? ` ${theme.fg("muted", singleLine(stat, 80))}` : "";
	return `${prefix}${glyph} ${v}${t}${s}`;
}

export interface CompactRowState {
	completed?: boolean;
	headerVerb?: string;
	headerTarget?: string;
}

export class CompactCallLine implements Component {
	private text = "";
	private state?: CompactRowState;
	private cache?: { width: number; hidden: boolean; text: string; lines: string[] };

	update(text: string, state: CompactRowState | undefined): void {
		this.text = text;
		this.state = state;
	}

	render(width: number): string[] {
		const hidden = this.state?.completed === true;
		if (this.cache && this.cache.width === width && this.cache.hidden === hidden && this.cache.text === this.text) {
			return this.cache.lines;
		}
		const lines = hidden
			? []
			: this.text
					.split("\n")
					.map((line) => (Number.isFinite(width) && width > 0 ? truncateToWidth(line, width, "…") : line));
		this.cache = { width, hidden, text: this.text, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

export class CachedLines implements Component {
	private cache?: { width: number; lines: string[] };

	constructor(private readonly rawLines: readonly string[]) {}

	render(width: number): string[] {
		if (this.cache && this.cache.width === width) return this.cache.lines;
		const lines =
			Number.isFinite(width) && width > 0
				? this.rawLines.map((line) => truncateToWidth(line, width, "…"))
				: [...this.rawLines];
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

export function errorExcerptLines(text: string, theme: any, pad = 1, maxLines = 4): string[] {
	const raw = normalizeForDisplay(text)
		.split(/\r\n?|\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (raw.length === 0) return [];
	const indent = `${" ".repeat(Math.max(0, pad))}  `;
	const shown = raw.slice(-maxLines);
	const out = shown.map((l) => `${indent}${theme.fg("error", l)}`);
	const hidden = raw.length - shown.length;
	if (hidden > 0) {
		out.push(`${indent}${theme.fg("muted", `… ${hidden} more line${hidden === 1 ? "" : "s"} (ctrl+o to expand)`)}`);
	}
	return out;
}

export function liveTailLines(text: string, theme: any, pad = 1, maxLines = 5): string[] {
	const raw = normalizeForDisplay(text)
		.split(/\r\n?|\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (raw.length === 0) return [];
	const indent = `${" ".repeat(Math.max(0, pad))}  `;
	const shown = raw.slice(-maxLines);
	return shown.map((l) => `${indent}${theme.fg("dim", l)}`);
}

export function renderCompactCall(
	verb: string,
	target: string,
	theme: any,
	context: any,
	stat?: string,
): CompactCallLine {
	const state = (context?.state ?? {}) as CompactRowState;
	state.headerVerb = verb;
	state.headerTarget = target;
	const pad: number = context?.outputPad ?? 1;
	const line = context?.lastComponent instanceof CompactCallLine ? context.lastComponent : new CompactCallLine();
	line.update(formatToolRow("pending", verb, target, stat, theme, pad), state);
	return line;
}

function containsComponent(root: unknown, target: unknown, seen = new Set<unknown>()): boolean {
	if (!root || typeof root !== "object") return false;
	if (root === target) return true;
	if (seen.has(root)) return false;
	seen.add(root);
	const children = (root as { children?: unknown[] }).children;
	if (Array.isArray(children)) {
		for (const child of children) {
			if (containsComponent(child, target, seen)) return true;
		}
	}
	const inner = (root as { inner?: unknown }).inner;
	if (inner && containsComponent(inner, target, seen)) return true;
	return false;
}

export function renderCompactResult(
	opts: {
		verb: string;
		target: string;
		stat?: string;
		isPartial?: boolean;
		isError?: boolean;
		errorText?: string;
		expanded: boolean;
		fullBody?: () => Component;
	},
	theme: any,
	context: any,
): Container {
	const state = context?.state as CompactRowState | undefined;
	if (state) state.completed = true;
	const pad: number = context?.outputPad ?? 1;
	const container = context?.lastComponent instanceof Container ? context.lastComponent : new Container();
	container.clear();

	const status = opts.isPartial ? "pending" : opts.isError ? "error" : "ok";
	const header = formatToolRow(status, opts.verb, opts.target, opts.stat, theme, pad);
	const compact = !opts.expanded && isCompactToolView();

	if (compact) {
		container.addChild(new CachedLines([header]));
		return container;
	}

	container.addChild(new CachedLines([header]));
	if (opts.fullBody) {
		const body = opts.fullBody();
		if (body && !containsComponent(body, container)) {
			container.addChild(new IndentedComponent(body, pad));
		}
	}
	return container;
}

export class IndentedComponent implements Component {
	private cache?: { width: number; lines: string[] };
	private rendering = false;
	private invalidating = false;

	constructor(
		private readonly inner: Component,
		private readonly pad: number,
	) {}

	render(width: number): string[] {
		if (this.rendering) return [];
		if (this.cache && this.cache.width === width) return this.cache.lines;
		this.rendering = true;
		try {
			const p = Math.max(0, this.pad);
			const innerWidth = Math.max(1, width - p);
			const prefix = " ".repeat(p);
			const raw = this.inner.render(innerWidth);
			const lines = raw.map((line) => (Number.isFinite(width) && width > 0 ? truncateToWidth(prefix + line, width, "…") : prefix + line));
			this.cache = { width, lines };
			return lines;
		} finally {
			this.rendering = false;
		}
	}

	invalidate(): void {
		if (this.invalidating) return;
		this.invalidating = true;
		try {
			this.cache = undefined;
			this.inner.invalidate?.();
		} finally {
			this.invalidating = false;
		}
	}
}

export function formatBytesCompact(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function countLines(text: string): number {
	if (!text) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
	return count;
}
