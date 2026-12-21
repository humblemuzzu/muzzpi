import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { completeWords, findWord, splitArgs, unknownWord, type Word } from "./lib/command-args";
import { canShowMenu, menuAsText, showMenu, type MenuItem, type MenuSpec } from "./lib/command-menu";
import {
	getToolGroupExpand,
	getToolViewMode,
	setToolGroupExpand,
	setToolViewMode,
	type ToolGroupExpand,
	type ToolViewMode,
} from "./lib/tool-view";

const WORDS: readonly Word[] = [
	{ name: "grouped", description: "OpenCode style: collapse consecutive tools into one clickable summary line" },
	{ name: "compact", description: "Devin style: one calm borderless line per tool, stacked tightly" },
	{ name: "full", description: "Classic style: inline previews and diffs without green boxes" },
	{ name: "lines", description: "In grouped mode, clicking the summary opens 1-line Devin rows (default)" },
	{ name: "preview", description: "In grouped mode, clicking the summary opens full inline previews (OpenCode)" },
];

const MODE_LABELS: Record<ToolViewMode, string> = {
	grouped: "Grouped (OpenCode)",
	compact: "Compact (Devin 1-line)",
	full: "Full (inline previews)",
};

const EXPAND_LABELS: Record<ToolGroupExpand, string> = {
	lines: "1-line rows (Devin)",
	preview: "Full previews (OpenCode)",
};

export function viewMenu(current: ToolViewMode, expand: ToolGroupExpand, onChange?: (id: string, value: string) => void): MenuSpec {
	const items: MenuItem[] = [
		{
			id: "mode",
			label: "Tool layout",
			description: "grouped = OpenCode (+ N commands) · compact = Devin 1-line · full = inline previews",
			values: ["grouped", "compact", "full"],
			value: current,
		},
		{
			id: "groupExpand",
			label: "Group click",
			description: "lines = open as 1-line Devin rows (default) · preview = open full previews right away",
			values: ["lines", "preview"],
			value: expand,
		},
	];
	return {
		title: "Tool display · /view",
		status: [
			`Layout: ${MODE_LABELS[current]} · Group click: ${EXPAND_LABELS[expand]}`,
			"Use ←→ or Enter to switch live. Click any summary or tool row, or press Ctrl+O, to expand.",
		],
		items,
		onChange,
	};
}

function applyWord(choice: string, ctx: ExtensionCommandContext): void {
	if (choice === "grouped" || choice === "compact" || choice === "full") {
		setToolViewMode(choice);
		ctx.ui.notify(`Tool view: ${MODE_LABELS[choice]}`, "info");
		return;
	}
	if (choice === "lines" || choice === "preview") {
		setToolGroupExpand(choice);
		ctx.ui.notify(`Group click: ${EXPAND_LABELS[choice]}`, "info");
	}
}

export function applyViewSetting(id: string, value: string): void {
	if (id === "mode" && (value === "grouped" || value === "compact" || value === "full")) {
		setToolViewMode(value);
	} else if (id === "groupExpand" && (value === "lines" || value === "preview")) {
		setToolGroupExpand(value);
	}
}

export function registerViewCommand(pi: ExtensionAPI): void {
	pi.registerCommand("view", {
		description: "Switch tool transcript style: grouped, compact, full, and group click (lines or preview)",
		getArgumentCompletions: (prefix) => completeWords(WORDS, prefix),
		handler: async (raw, ctx) => {
			const { word: first, rest } = splitArgs(raw);
			if (!first) {
				const spec = viewMenu(getToolViewMode(), getToolGroupExpand(), applyViewSetting);
				if (!canShowMenu(ctx)) {
					ctx.ui.notify(
						menuAsText(spec, ["/view grouped | compact | full", "/view lines | preview"]),
						"info",
					);
					return;
				}
				const picked = await showMenu(ctx, spec);
				if (picked) {
					for (const [id, value] of Object.entries(picked.values)) applyViewSetting(id, value);
				}
				return;
			}
			const matched = findWord(WORDS, first);
			if (!matched || rest) {
				ctx.ui.notify(unknownWord("view", rest ? `${first} ${rest}` : first, WORDS), "error");
				return;
			}
			applyWord(matched.name, ctx);
		},
	});
}
