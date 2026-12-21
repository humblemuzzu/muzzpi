/**
 * skill tool — load a skill by name.
 *
 * serves exactly the skills pi resolved for <available_skills> (index.ts hands
 * them over from before_agent_start). it does no discovery of its own, so it
 * cannot disagree with the prompt about which skills exist or are disabled.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { stripFrontmatter, type Skill, type ToolDefinition } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { boxRendererWindowed, textSection, COLLAPSED_EXCERPTS } from "./lib/box-format";
import { formatBytesCompact, renderCompactCall, renderCompactResult, TOOL_SHELL, type CompactRowState } from "./lib/tool-view";
import { softPrepareArguments } from "./lib/tool-args";
import { extractMarkdownOutline } from "./lib/subdir-rules";

export const DEFAULT_SKILL_INLINE_MAX_CHARS = 10_000;
export const MAX_SKILL_FILES = 10;

const loadedSkillsBySession = new Map<string, Set<string>>();

export function getLoadedSkills(sessionId: string): string[] {
	return [...(loadedSkillsBySession.get(sessionId) ?? [])];
}

export function resetLoadedSkills(sessionId?: string): void {
	if (sessionId) loadedSkillsBySession.delete(sessionId);
	else loadedSkillsBySession.clear();
}

function inlineMaxChars(): number {
	const raw = Number(process.env.PI_SKILL_INLINE_MAX_CHARS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SKILL_INLINE_MAX_CHARS;
}

/** every file in the skill directory except SKILL.md, for the <skill_files> block. */
function collectSkillFiles(baseDir: string): string[] {
	const files: string[] = [];

	function walk(dir: string) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch { return; }

		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			if (entry.name === "node_modules") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name !== "SKILL.md") {
				files.push(full);
			}
		}
	}

	walk(baseDir);
	files.sort();
	return files;
}

function errorResult(text: string) {
	return { content: [{ type: "text" as const, text }], isError: true } as any;
}

export function createSkillTool(getSkills: () => readonly Skill[]): ToolDefinition {
	return {
		name: "skill",
		label: "Load Skill",
		description:
			"Load a specialized skill that provides domain-specific instructions and workflows.\n\n" +
			"When you recognize that a task matches one of the available skills, use this tool " +
			"to load the skill instructions (small skills inline; large skills return a section outline with line numbers to read on demand).\n\n" +
			"The skill provides detailed instructions, workflows, and access to bundled " +
			"resources (scripts, references, templates).",

		parameters: Type.Object({
			name: Type.String({
				description: "The name of the skill to load (must match one of the available skills).",
			}),
		}),

		prepareArguments: softPrepareArguments({
			name: { aliases: ["skill", "skill_name", "skillName"] },
		}),

		renderShell: TOOL_SHELL,

		renderCall(args: any, theme: any, context: any) {
			return renderCompactCall("Skill", String(args.name || "..."), theme, context);
		},

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const loadable = getSkills().filter((s) => !s.disableModelInvocation);
			const skill = loadable.find((s) => s.name === params.name);

			if (!skill) {
				const names = loadable.map((s) => s.name).sort();
				return errorResult(
					names.length > 0
						? `skill "${params.name}" not found.\n\navailable skills: ${names.join(", ")}`
						: `skill "${params.name}" not found: no skills are loaded in this session.`,
				);
			}

			const sessionId = ctx?.sessionManager?.getSessionId?.();
			if (sessionId && loadedSkillsBySession.get(sessionId)?.has(skill.name)) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Skill "${skill.name}" is already loaded earlier in this session (${skill.filePath}). Re-read specific line ranges with read_range only if needed.`,
						},
					],
					details: { header: skill.name, deduplicated: true },
				} as any;
			}

			let rawContent: string;
			try {
				rawContent = fs.readFileSync(skill.filePath, "utf-8");
			} catch (err: any) {
				return errorResult(`failed to read skill file ${skill.filePath}: ${err.message}`);
			}

			if (sessionId) {
				let loaded = loadedSkillsBySession.get(sessionId);
				if (!loaded) {
					loaded = new Set<string>();
					loadedSkillsBySession.set(sessionId, loaded);
				}
				loaded.add(skill.name);
			}

			const body = stripFrontmatter(rawContent).trim();
			const maxInline = inlineMaxChars();
			const parts: string[] = [`<loaded_skill name="${skill.name}">`];

			if (body.length > maxInline) {
				const totalLines = rawContent.split("\n").length;
				const outline = extractMarkdownOutline(rawContent);
				parts.push(
					`This skill is ${body.length.toLocaleString("en-US")} characters (${totalLines} lines) — too large to inline whole.`,
					`Skill file: ${skill.filePath}`,
					skill.description ? `Summary: ${skill.description}` : "",
					"",
					"Sections (use read with read_range on the sections relevant to your task, and follow them as a strict checklist):",
					...(outline.length > 0
						? outline.map((s) => `- L${s.line}-L${s.endLine}: ${s.heading}`)
						: [`- L1-L${totalLines}: full document`]),
				);
			} else {
				parts.push(body);
			}

			parts.push(
				"",
				`Base directory for this skill: file://${skill.baseDir}`,
				"Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
			);

			const skillFiles = collectSkillFiles(skill.baseDir);
			if (skillFiles.length > 0) {
				const shown = skillFiles.slice(0, MAX_SKILL_FILES);
				const hidden = skillFiles.length - shown.length;
				parts.push(
					"",
					"<skill_files>",
					...shown.map((f) => `<file>${f}</file>`),
					...(hidden > 0 ? [`<!-- ${hidden} more files in ${skill.baseDir}; use find to list all -->`] : []),
					"</skill_files>",
				);
			}

			parts.push("</loaded_skill>");

			return {
				content: [{ type: "text" as const, text: parts.filter((p) => p !== undefined).join("\n") }],
				details: { header: skill.name, stubbed: body.length > maxInline },
			} as any;
		},

		renderResult(result: any, { expanded }: { expanded: boolean }, theme: any, context: any) {
			const state = context?.state as CompactRowState | undefined;
			const content = result.content?.[0];
			const raw = content?.type === "text" ? String(content.text) : "";
			const isError = context?.isError === true;
			const name = result.details?.header ?? state?.headerTarget ?? String(context?.args?.name ?? "...");
			const tag = result.details?.deduplicated ? "· already loaded" : result.details?.stubbed ? "· outline" : !isError && raw ? `· ${formatBytesCompact(Buffer.byteLength(raw, "utf8"))}` : undefined;
			return renderCompactResult(
				{
					verb: "Skill",
					target: name,
					stat: tag,
					isError,
					errorText: isError ? raw : undefined,
					expanded,
					fullBody: () =>
						boxRendererWindowed(
							() => [textSection(undefined, raw || "(no output)")],
							{ collapsed: { excerpts: COLLAPSED_EXCERPTS }, expanded: {} },
							undefined,
							expanded,
						),
				},
				theme,
				context,
			);
		},
	};
}
