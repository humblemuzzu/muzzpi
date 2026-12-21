/**
 * TUI rendering for edit and write: a call header, then a boxed, colored diff
 * of `details.changes`, rendered once per width.
 */

import * as os from "node:os";
import * as path from "node:path";
import { boxRendererWindowed, osc8Link, type BoxBlock, type BoxLine, type BoxSection, type BoxWindowedOpts, type Excerpt } from "./box-format";
import { computeDiffStats, formatStats, sumStats } from "./diff-stats";
import { compactPath, isCompactToolView, renderCompactCall, renderCompactResult, type CompactRowState } from "./tool-view";
import { getContainer, getText } from "./tui";

export interface FileChangeSummary {
	path: string;
	kind: "added" | "modified";
	diff: string;
}

function shortenPath(file: string): string {
	const home = os.homedir();
	return file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

function displayName(file: string, cwd: string): string {
	const relative = path.relative(cwd, file);
	if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative;
	return shortenPath(file);
}

function parseDiffToSections(filename: string, diffText: string): BoxSection[] {
	const blocks: BoxBlock[] = [];
	let current: BoxLine[] = [];
	let oldLine = 0;
	let newLine = 0;

	for (const line of diffText.split("\n")) {
		if (line.startsWith("--- ") || line.startsWith("+++ ")) continue;
		const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			if (current.length > 0) blocks.push({ lines: current });
			current = [];
			oldLine = parseInt(hunk[1]!, 10);
			newLine = parseInt(hunk[2]!, 10);
			continue;
		}
		if (line.startsWith("-")) {
			current.push({ gutter: String(oldLine++), text: line, highlight: true });
		} else if (line.startsWith("+")) {
			current.push({ gutter: String(newLine++), text: line, highlight: true });
		} else {
			current.push({ gutter: String(oldLine), text: line, highlight: false });
			oldLine++;
			newLine++;
		}
	}
	if (current.length > 0) blocks.push({ lines: current });
	return [{ header: filename, blocks }];
}

const HUNK_EXCERPTS: Excerpt[] = [
	{ focus: "head", context: 12 },
	{ focus: "tail", context: 13 },
];
const DIFF_BOX: BoxWindowedOpts = { maxSections: 1, excerpts: HUNK_EXCERPTS };

function colorLine(line: BoxLine, theme: any): BoxLine {
	if (!line.highlight) return line;
	return { ...line, text: theme.fg(line.text.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", line.text) };
}

export function renderChangeCall(verb: string, streamField?: string) {
	return (args: any, theme: any, context: any) => {
		const filePath = typeof args?.path === "string" && args.path ? args.path : typeof args?.file_path === "string" ? args.file_path : "...";
		const target = compactPath(filePath, context?.cwd);
		const streamed = streamField ? args?.[streamField] : undefined;
		const stat = context?.isPartial && typeof streamed === "string" && streamed
			? `· ${streamed.split("\n").length} lines`
			: undefined;
		return renderCompactCall(verb, target, theme, context, stat);
	};
}

export function renderChangeResult(result: any, { expanded }: { expanded: boolean }, theme: any, context: any) {
	const Container = getContainer();
	const Text = getText();
	const state = context?.state as CompactRowState | undefined;
	const verb = state?.headerVerb ?? "Edit";
	const isError = context?.isError === true;
	const changes: FileChangeSummary[] = result.details?.changes ?? [];

	if (changes.length === 0) {
		const text = (result.content ?? [])
			.filter((part: any) => part.type === "text")
			.map((part: any) => part.text)
			.join("\n");
		return renderCompactResult(
			{
				verb,
				target: state?.headerTarget ?? compactPath(context?.args?.path, context?.cwd),
				stat: isError ? undefined : "· (no changes)",
				isError,
				errorText: isError ? text : undefined,
				expanded,
			},
			theme,
			context,
		);
	}

	const cwd: string = context?.cwd ?? process.cwd();
	const parsed = changes.map((change) => {
		const display = displayName(change.path, cwd);
		const sections = parseDiffToSections(display, change.diff);
		const stats = computeDiffStats(sections);
		const linked = change.path.startsWith("/") ? osc8Link(`file://${change.path}`, display) : display;
		return { change, display, linked, sections, stats };
	});
	const total = sumStats(parsed.map((p) => p.stats));
	const statParts: string[] = [];
	if (total.added > 0) statParts.push(`+${total.added}`);
	if (total.removed > 0) statParts.push(`-${total.removed}`);
	if (total.modified > 0) statParts.push(`~${total.modified}`);
	const statText = statParts.length > 0 ? `(${statParts.join(" ")})` : undefined;
	const primary = parsed[0]!;
	const target = parsed.length === 1 ? primary.linked : `${primary.linked} +${parsed.length - 1} more`;

	if (!expanded && isCompactToolView()) {
		return renderCompactResult(
			{ verb, target, stat: statText, isError, expanded: false },
			theme,
			context,
		);
	}

	return renderCompactResult(
		{
			verb,
			target,
			stat: statText,
			isError,
			expanded: true,
			fullBody: () => {
				const box = new Container();
				for (const item of parsed) {
					box.addChild(new Text(formatStats(item.stats, theme), 0, 0));
					const build = (): BoxSection[] =>
						item.sections.map((s) => ({
							header: item.linked,
							blocks: (!expanded && s.blocks.length > 1 ? s.blocks.slice(-1) : s.blocks).map((b) => ({
								lines: b.lines.map((line) => colorLine(line, theme)),
							})),
						}));
					box.addChild(boxRendererWindowed(build, { collapsed: DIFF_BOX, expanded: {} }, undefined, expanded));
				}
				return box;
			},
		},
		theme,
		context,
	);
}
