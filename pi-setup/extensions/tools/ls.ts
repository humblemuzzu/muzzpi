/**
 * ls tool shadow — redirects to read's directory listing.
 *
 * directory listing is part of Read.
 * pi has a built-in ls tool that models may call by habit. this shadow
 * does the listing (no wasted tool call) but steers the model toward
 * using read for future calls.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { resolveWithVariants, listDirectory, type ReadLimits } from "./read";
import { boxRendererWindowed, COLLAPSED_EXCERPTS, osc8Link, textSection } from "./lib/box-format";
import { compactPath, renderCompactCall, renderCompactResult, TOOL_SHELL, type CompactRowState } from "./lib/tool-view";
import { softPrepareArguments } from "./lib/tool-args";
import { getText } from "./lib/tui";

export function createLsTool(limits: ReadLimits): ToolDefinition {
	return {
		name: "ls",
		label: "List Directory",
		description:
			"List directory contents. Prefer using the read tool instead — it handles both files and directories.",

		parameters: Type.Object({
			path: Type.Optional(
				Type.String({
					description: "Directory to list: absolute, relative to the working directory, or ~/... Defaults to cwd.",
				}),
			),
		}),

		prepareArguments: softPrepareArguments({
			path: { aliases: ["dir", "directory", "folder", "file_path", "filePath"] },
		}),

		renderShell: TOOL_SHELL,

		renderCall(args: any, theme: any, context: any) {
			const dirPath = args.path || ".";
			const shortened = compactPath(dirPath, context?.cwd);
			const linked = typeof dirPath === "string" && dirPath.startsWith("/") ? osc8Link(`file://${dirPath}`, shortened) : shortened;
			return renderCompactCall("Ls", linked, theme, context);
		},

		renderResult(result: any, { expanded }: { expanded: boolean }, theme: any, context: any) {
			const state = context?.state as CompactRowState | undefined;
			const target = state?.headerTarget ?? compactPath(context?.args?.path || ".", context?.cwd);
			const raw = result.content?.[0]?.type === "text" ? String(result.content[0].text) : "";
			const isError = context?.isError === true;
			const entries = raw
				? raw.split("\n").filter((l) => l.trim() && !l.startsWith("(note:"))
				: [];
			return renderCompactResult(
				{
					verb: "Ls",
					target,
					stat: isError ? undefined : `· ${entries.length} ${entries.length === 1 ? "entry" : "entries"}`,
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

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const resolved = resolveWithVariants(params.path ?? ctx.cwd, ctx.cwd);

			if (!fs.existsSync(resolved)) {
				return {
					content: [{ type: "text" as const, text: `directory not found: ${resolved}` }],
					isError: true,
				} as any;
			}

			const stat = fs.statSync(resolved);
			if (!stat.isDirectory()) {
				return {
					content: [{ type: "text" as const, text: `not a directory: ${resolved}. use the read tool for files.` }],
					isError: true,
				} as any;
			}

			try {
				let text = listDirectory(resolved, limits.maxDirEntries);

				text += "\n\n(note: prefer the read tool for directory listing — it handles both files and directories.)";

				return { content: [{ type: "text" as const, text }], details: { header: resolved } } as any;
			} catch (err: any) {
				return {
					content: [{ type: "text" as const, text: err.message }],
					isError: true,
				} as any;
			}
		},
	};
}
