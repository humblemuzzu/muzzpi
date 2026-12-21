import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@mariozechner/pi-tui";
import { applyViewSetting, registerViewCommand } from "../view-command";
import { createGrepTool } from "../grep";
import {
	CompactCallLine,
	formatToolRow,
	getToolGroupExpand,
	getToolViewMode,
	renderCompactCall,
	renderCompactResult,
	setToolGroupExpand,
	setToolViewMode,
	type ToolGroupExpand,
	type ToolViewMode,
} from "./tool-view";

const theme = { fg: (_k: string, t: string) => t, bold: (t: string) => t };
const originalMode: ToolViewMode = getToolViewMode();
const originalExpand: ToolGroupExpand = getToolGroupExpand();

afterEach(() => {
	setToolViewMode(originalMode);
	setToolGroupExpand(originalExpand);
});

describe("tool-view mode store & compact rows", () => {
	test("switches between grouped, compact, and full modes", () => {
		setToolViewMode("compact");
		expect(getToolViewMode()).toBe("compact");
		setToolViewMode("full");
		expect(getToolViewMode()).toBe("full");
		setToolViewMode("grouped");
		expect(getToolViewMode()).toBe("grouped");
	});

	test("CompactCallLine caches per width and collapses to empty once completed", () => {
		const state: any = {};
		const line = renderCompactCall("Read", "pi-setup/agents/prompt.amp.system.md", theme, { state, outputPad: 1 });
		expect(line).toBeInstanceOf(CompactCallLine);
		const first = line.render(80);
		expect(line.render(80)).toBe(first);
		expect(first[0]).toContain("Read");
		expect(visibleWidth(first[0]!)).toBeLessThanOrEqual(80);

		state.completed = true;
		expect(line.render(80)).toEqual([]);
	});

	test("renderCompactResult emits 1 cached line on success, error excerpt on failure, and full body on expand", () => {
		setToolViewMode("compact");
		const state: any = {};
		const ok = renderCompactResult(
			{
				verb: "Read",
				target: "src/app.ts:1-50",
				stat: "· 50 lines",
				expanded: false,
				fullBody: () => ({ render: () => ["line 1", "line 2"], invalidate() {} }),
			},
			theme,
			{ state, outputPad: 1 },
		);
		expect(state.completed).toBe(true);
		const okLines = ok.render(100);
		expect(okLines).toHaveLength(1);
		expect(okLines[0]).toContain("✓ Read src/app.ts:1-50 · 50 lines");
		expect((ok.children[0] as any).render(100)).toBe((ok.children[0] as any).render(100));

		const failed = renderCompactResult(
			{
				verb: "$",
				target: "bun test",
				stat: "· took 0.4s",
				isError: true,
				errorText: "line1\nline2\nline3\nline4\nline5\nFAIL boom",
				expanded: false,
			},
			theme,
			{ state: {}, outputPad: 1 },
		);
		const failLines = failed.render(100);
		expect(failLines[0]).toContain("✕ $ bun test");
		expect(failLines.join("\n")).toContain("FAIL boom");
		expect(failLines.join("\n")).toContain("more lines");

		const expanded = renderCompactResult(
			{
				verb: "Read",
				target: "src/app.ts",
				stat: "· 2 lines",
				expanded: true,
				fullBody: () => ({ render: () => ["line 1", "line 2"], invalidate() {} }),
			},
			theme,
			{ state: {}, outputPad: 1 },
		);
		const expLines = expanded.render(100);
		expect(expLines.length).toBe(3);
		expect(expLines[1]).toContain("line 1");
	});

	test("formatToolRow clamps long targets without exceeding width", () => {
		const row = formatToolRow("ok", "Bash", "x".repeat(300), "· took 1.2s", theme, 1);
		expect(row.length).toBeLessThan(260);
	});
});

describe("ToolGroupComponent (OpenCode grouped, Devin compact, full)", () => {
	test("folds consecutive tools into one clickable summary line, surfaces errors, and tight-stacks in compact mode", async () => {
		const { initTheme } = await import("@mariozechner/pi-coding-agent");
		initTheme("dark");
		const piPkg = realpathSync(join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent"));
		const mod = await import(pathToFileURL(join(piPkg, "dist/modes/interactive/components/tool-execution.js")).href);
		const { ToolGroupComponent, formatToolGroupSummary } = mod;

		const makeTool = (name: string, rowText: string, isError = false, isPartial = false) => {
			let clicked = 0;
			let expanded = false;
			return {
				toolName: name,
				isPartial,
				result: isPartial ? undefined : { content: [{ type: "text", text: "ok" }], isError },
				suppressLeadingSpacer: false,
				imageComponents: [],
				setExpanded(v: boolean) { expanded = v; },
				setShowImages() {},
				setImageWidthCells() {},
				setOutputPad() {},
				invalidate() {},
				render() { return this.suppressLeadingSpacer ? [rowText] : ["", rowText]; },
				handleMouse(ev: any) {
					if (ev.type === "click") { clicked++; return { handled: true }; }
					return undefined;
				},
				get clicked() { return clicked; },
				get expanded() { return expanded; },
			};
		};

		let renderRequests = 0;
		const ui = { requestRender() { renderRequests++; } };
		const t1 = makeTool("bash", " ✓ $ git status");
		const t2 = makeTool("read", " ✓ Read app.ts · 20 lines");
		const t3 = makeTool("edit", " ✓ Edit app.ts (+2 -1)");

		expect(formatToolGroupSummary([t1, t2, t3])).toEqual({ text: "1 command, 1 edit, 1 read", failed: 0 });

		setToolViewMode("grouped");
		const group = new ToolGroupComponent(t1, ui, 1);
		group.addTool(t2);
		group.addTool(t3);

		const collapsed = group.render(100);
		expect(collapsed).toHaveLength(2);
		expect(collapsed[0]).toBe("");
		expect(collapsed[1]).toContain("+ 1 command, 1 edit, 1 read");

		// Left-clicking the summary row in default `lines` mode expands the group as 1-line Devin rows (children stay unexpanded).
		setToolGroupExpand("lines");
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100 })).toEqual({ handled: true });
		expect(t1.expanded).toBe(false);
		expect(t2.expanded).toBe(false);
		expect(t3.expanded).toBe(false);
		const expandedLines = group.render(100);
		expect(expandedLines).toHaveLength(5);
		expect(expandedLines[1]).toContain("- 1 command, 1 edit, 1 read");
		expect(expandedLines[2]).toContain("git status");
		expect(expandedLines[3]).toContain("Read app.ts");
		expect(expandedLines[4]).toContain("Edit app.ts");

		// Clicking a child row routes straight to that tool.
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 3, width: 100 })).toEqual({ handled: true });
		expect(t2.clicked).toBe(1);

		// Switching groupExpand to `preview` and clicking open expands every child tool too.
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100 })).toEqual({ handled: true });
		setToolGroupExpand("preview");
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100 })).toEqual({ handled: true });
		expect(t1.expanded).toBe(true);
		expect(t2.expanded).toBe(true);
		expect(t3.expanded).toBe(true);
		// Clicking closed resets children back to collapsed.
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100 })).toEqual({ handled: true });
		expect(t1.expanded).toBe(false);

		// Compact mode tight-stacks all tools with zero blank lines between them.
		setToolViewMode("compact");
		expect(renderRequests).toBeGreaterThan(0);
		const compactLines = group.render(100);
		expect(compactLines).toEqual(["", " ✓ $ git status", " ✓ Read app.ts · 20 lines", " ✓ Edit app.ts (+2 -1)"]);

		// Collapsed grouped mode still surfaces failed tools immediately.
		setToolViewMode("grouped");
		group.expanded = false;
		const failed = makeTool("bash", " ✕ $ bun test · exit 1", true);
		group.addTool(failed);
		const withFail = group.render(100);
		expect(withFail[1]).toContain("1 failed");
		expect(withFail.some((l: string) => l.includes("✕ $ bun test"))).toBe(true);
	});
});

describe("/view command", () => {
	test("completes arguments and switches mode and groupExpand via handler", async () => {
		let cmd: any;
		const pi: any = { registerCommand: (_name: string, def: any) => (cmd = def) };
		registerViewCommand(pi);

		const suggestions = cmd.getArgumentCompletions("com");
		expect(suggestions).toEqual([{ value: "compact", label: "compact", description: expect.any(String) }]);
		expect(cmd.getArgumentCompletions("compact")).toBeNull();

		const notices: Array<{ text: string; level: string }> = [];
		const ctx: any = { hasUI: false, ui: { notify: (text: string, level: string) => notices.push({ text, level }) } };

		await cmd.handler("compact", ctx);
		expect(getToolViewMode()).toBe("compact");
		await cmd.handler("preview", ctx);
		expect(getToolGroupExpand()).toBe("preview");
		await cmd.handler("lines", ctx);
		expect(getToolGroupExpand()).toBe("lines");
		await cmd.handler("bogus", ctx);
		expect(notices.at(-1)?.level).toBe("error");
		await cmd.handler("", ctx);
		expect(notices.at(-1)?.text).toContain("Tool display · /view");

		applyViewSetting("mode", "full");
		expect(getToolViewMode()).toBe("full");
		applyViewSetting("groupExpand", "preview");
		expect(getToolGroupExpand()).toBe("preview");
	});

	test("grep compact row counts real matches (!isContext), never 0", () => {
		setToolViewMode("compact");
		const grep = createGrepTool() as any;
		const res = grep.renderResult(
			{
				content: [{ type: "text", text: "a.ts:1:foo" }],
				details: {
					fileGroups: [
						{
							path: "a.ts",
							hitLimit: false,
							matches: [
								{ lineNum: 1, text: "ctx", isContext: true },
								{ lineNum: 2, text: "hit1", isContext: false },
								{ lineNum: 3, text: "hit2", isContext: false },
							],
						},
					],
				},
			},
			{ expanded: false },
			theme,
			{ state: { headerTarget: "/foo/ in ." }, outputPad: 1 },
		);
		const line = res.render(100)[0] ?? "";
		expect(line).toContain("2 matches in 1 file");
	});
});
