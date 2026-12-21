import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Container, visibleWidth } from "@mariozechner/pi-tui";
import toolsExtension from "../index";
import { applyViewSetting, registerViewCommand } from "../view-command";
import { createGrepTool } from "../grep";
import {
	CompactCallLine,
	IndentedComponent,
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

	test("renderCompactResult emits 1 cached line on success and failure, and full body on expand", () => {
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
				fullBody: () => ({ render: () => ["FAIL boom"], invalidate() {} }),
			},
			theme,
			{ state: {}, outputPad: 1 },
		);
		const failLines = failed.render(100);
		expect(failLines).toHaveLength(1);
		expect(failLines[0]).toContain("✕ $ bun test");
		expect(failLines.join("\n")).not.toContain("FAIL boom");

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

		// Collapsed grouped mode keeps failed tools folded inside the single summary line until clicked,
		// and settled collapsed renders reuse their cached line array per width.
		setToolViewMode("grouped");
		group.expanded = false;
		const failed = makeTool("bash", " ✕ $ bun test · exit 1", true);
		group.addTool(failed);
		const withFail = group.render(100);
		expect(withFail).toHaveLength(2);
		expect(withFail[1]).toContain("1 failed");
		expect(withFail.some((l: string) => l.includes("✕ $ bun test"))).toBe(false);
		expect(group.render(100)).toBe(withFail);
		expect(group.render(80)).not.toBe(withFail);
		const at100Again = group.render(100);
		expect(group.render(100)).toBe(at100Again);

		// Clicking the summary opens the group so the user can see and click the failed row.
		setToolGroupExpand("lines");
		expect(group.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100 })).toEqual({ handled: true });
		const openedWithFail = group.render(100);
		expect(openedWithFail.some((l: string) => l.includes("✕ $ bun test"))).toBe(true);
	});

	test("hidden thinking renders 0 lines in grouped/compact (so turns merge) and CustomMessageComponent click-expands bash-job", async () => {
		const { initTheme } = await import("@mariozechner/pi-coding-agent");
		initTheme("dark");
		const piPkg = realpathSync(join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent"));
		const { AssistantMessageComponent } = await import(
			pathToFileURL(join(piPkg, "dist/modes/interactive/components/assistant-message.js")).href
		);
		const { CustomMessageComponent } = await import(
			pathToFileURL(join(piPkg, "dist/modes/interactive/components/custom-message.js")).href
		);
		const { renderJobResult } = await import("../bash");

		const thinkingOnlyMsg = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "let me read a file first" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
			],
		};

		setToolViewMode("grouped");
		const am = new AssistantMessageComponent(thinkingOnlyMsg, true);
		expect(am.render(100)).toEqual([]);

		setToolViewMode("compact");
		am.invalidate();
		expect(am.render(100)).toEqual([]);

		setToolViewMode("full");
		am.invalidate();
		expect(am.render(100).join("\n")).toContain("Thinking...");

		setToolViewMode("grouped");
		const jobMsg = {
			role: "custom",
			customType: "bash-job",
			display: true,
			content: "Background job bash-1ca0 failed",
			details: {
				jobs: [
					{
						id: "bash-1ca0",
						command: "bun test",
						status: "failed",
						kind: "finished",
						durationMs: 120_000,
						exitCode: 1,
						text: "Background job bash-1ca0 failed after 2m00s.\n\n$ bun test\n\nFAIL boom\nexit code 1",
					},
				],
			},
		};
		const cm = new CustomMessageComponent(jobMsg, renderJobResult);
		const collapsed = cm.render(100);
		expect(collapsed).toHaveLength(2);
		expect(collapsed[1]).toContain("bash-1ca0");
		expect(collapsed[1]).toContain("$ bun test");
		expect(collapsed.join("\n")).not.toContain("FAIL boom");

		const clickRes = cm.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100, height: collapsed.length });
		expect(clickRes).toMatchObject({ handled: true });
		const expanded = cm.render(100);
		expect(expanded.join("\n")).toContain("FAIL boom");

		const clickBack = cm.handleMouse({ type: "click", button: "left", x: 3, y: 1, width: 100, height: expanded.length });
		expect(clickBack).toMatchObject({ handled: true });
		expect(cm.render(100)).toHaveLength(2);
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

describe("all tools click-expand & lifecycle torture test", () => {
	test("renderCompactResult and IndentedComponent cannot stack-overflow even if fullBody returns the reused container", () => {
		setToolViewMode("compact");
		const ctx: any = { state: {}, outputPad: 1 };
		const first = renderCompactResult(
			{ verb: "Test", target: "x", expanded: false, fullBody: () => first },
			theme,
			ctx,
		);
		ctx.lastComponent = first;
		const second = renderCompactResult(
			{ verb: "Test", target: "x", expanded: true, fullBody: () => first },
			theme,
			ctx,
		);
		expect(() => second.render(100)).not.toThrow();

		const cyclic = new Container();
		const wrapped = new IndentedComponent(cyclic, 1);
		cyclic.addChild(wrapped);
		expect(() => cyclic.render(80)).not.toThrow();
		expect(() => cyclic.invalidate()).not.toThrow();
	});

	test("every registered tool + codemode survives pending, partial, ok, error/aborted, click-expand/collapse, and live /view switching", async () => {
		const { initTheme } = await import("@mariozechner/pi-coding-agent");
		initTheme("dark");
		const piPkg = realpathSync(join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent"));
		const { ToolExecutionComponent, ToolGroupComponent } = await import(
			pathToFileURL(join(piPkg, "dist/modes/interactive/components/tool-execution.js")).href
		);
		const { codemodeRenderers } = await import(
			pathToFileURL(join(piPkg, "dist/extensions/codemode/renderer.js")).href
		);

		const tools: any[] = [];
		const mockPi: any = {
			registerTool: (def: any) => tools.push(def),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			on: () => {},
			events: { emit: () => {}, on: () => () => {} },
			sendMessage: () => {},
			appendEntry: () => {},
		};
		toolsExtension(mockPi);
		tools.push({ name: "codemode", ...codemodeRenderers });
		expect(tools.length).toBeGreaterThanOrEqual(25);

		const ui = { requestRender() {} };
		const realisticArgs: Record<string, any> = {
			read: { path: "pi-setup/extensions/tools/read.ts", read_range: [1, 20] },
			ls: { path: "pi-setup" },
			edit: { path: "src/app.ts", edits: [{ oldText: "a", newText: "b" }] },
			write: { path: "src/new.ts", content: "export const x = 1;\n" },
			grep: { pattern: "renderCompactResult", path: "pi-setup" },
			find: { pattern: "**/*.ts", path: "pi-setup" },
			bash: { cmd: "echo hello", timeout: 10 },
			commit: { message: "feat: test", files: ["a.ts"] },
			undo_edit: { path: "src/app.ts" },
			redo_edit: { path: "src/app.ts" },
			skill: { name: "tmux" },
			screenshot: { target: "screen" },
			ask: { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }] }] },
			agents: { action: "list" },
			web_search: { objective: "pi tui", search_queries: ["pi tui"] },
			read_web_page: { url: "https://example.com/docs", prompt: "summarize" },
			x_search: { query: "ghostty" },
			search_sessions: { keyword: "view" },
			read_session: { session_id: "01a296aa-0c95-7157-ad12-676fd6b502e2", goal: "Extract the full roadmap" },
			chad: { prompt: "check files", description: "audit" },
			delegate: { prompt: "fix bug", description: "fix" },
			oracle: { task: "design review", description: "design" },
			finder: { query: "where is tool-view" },
			librarian: { query: "how does pi render" },
			review_code: { scope: "diff" },
			codemode: { code: "return 42;" },
		};

		const subAgentDetails = {
			agent: "read_session",
			task: "Extract roadmap",
			exitCode: 0,
			messages: [],
			usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 },
			model: "deepseek/deepseek-flash",
			thinkingLevel: "high",
		};

		const okResults: Record<string, any> = {
			edit: { content: [{ type: "text", text: "ok" }], details: { changes: [{ path: "/tmp/a.ts", kind: "modified", diff: "--- a.ts\n+++ a.ts\n@@ -1,2 +1,2 @@\n-a\n+b\n" }] } },
			write: { content: [{ type: "text", text: "ok" }], details: { changes: [{ path: "/tmp/b.ts", kind: "added", diff: "--- /dev/null\n+++ b.ts\n@@ -0,0 +1,1 @@\n+x\n" }] } },
			read: { content: [{ type: "text", text: "1: const a = 1;\n2: const b = 2;" }], details: { filePath: "/tmp/a.ts" } },
			grep: { content: [{ type: "text", text: "a.ts:1:foo" }], details: { fileGroups: [{ path: "a.ts", hitLimit: false, matches: [{ lineNum: 1, text: "foo", isContext: false }] }] } },
			ask: { content: [{ type: "text", text: "A" }], details: { questions: [{ question: "Which?", header: "Pick" }], answers: [{ picked: ["A"] }], outcome: "answered" } },
			read_session: { content: [{ type: "text", text: "Roadmap answer\nLine 2" }], details: subAgentDetails },
			read_web_page: { content: [{ type: "text", text: "# Example\nPage body" }], details: { ...subAgentDetails, agent: "read_web_page" } },
			finder: { content: [{ type: "text", text: "launched" }], details: { background: true, agent: "finder", task: "where is tool-view", id: "sub-1", model: "deepseek/deepseek-flash" } },
			chad: { content: [{ type: "text", text: "audit done" }], details: { ...subAgentDetails, agent: "chad" } },
			delegate: { content: [{ type: "text", text: "launched" }], details: { background: true, agent: "delegate", task: "fix bug", id: "sub-2", model: "deepseek/deepseek-flash" } },
			oracle: { content: [{ type: "text", text: "design done" }], details: { ...subAgentDetails, agent: "oracle" } },
			librarian: { content: [{ type: "text", text: "docs done" }], details: { ...subAgentDetails, agent: "librarian" } },
			review_code: { content: [{ type: "text", text: "review done" }], details: { ...subAgentDetails, agent: "review_code" } },
			codemode: { content: [{ type: "text", text: "42" }], details: { calls: [{ name: "read", args: "a.ts", status: "ok", durationMs: 5 }] } },
		};

		const errorResults: Record<string, any> = {
			read_session: {
				content: [{ type: "text", text: "Stopped before the reader finished.\n\n---\nmodel: deepseek/deepseek-flash · high" }],
				details: { ...subAgentDetails, exitCode: 1, stopReason: "aborted", errorMessage: "Stopped before the reader finished." },
				isError: true,
			},
			read_web_page: {
				content: [{ type: "text", text: "read_web_page aborted" }],
				details: { ...subAgentDetails, agent: "read_web_page", exitCode: 1, stopReason: "aborted", errorMessage: "read_web_page aborted" },
				isError: true,
			},
		};

		const checkLines = (toolName: string, phase: string, lines: string[], width: number) => {
			for (const line of lines) {
				expect(line.includes("\n"), `${toolName} (${phase}) leaked newline`).toBe(false);
				expect(line.includes("\r"), `${toolName} (${phase}) leaked CR`).toBe(false);
				expect(visibleWidth(line), `${toolName} (${phase}) width ${visibleWidth(line)} > ${width}`).toBeLessThanOrEqual(width);
			}
		};

		for (const def of tools) {
			const args = realisticArgs[def.name] ?? { query: "test", path: "a.ts", owner: "o", repo: "r" };
			for (const [mode, expand] of [
				["grouped", "lines"],
				["grouped", "preview"],
				["compact", "lines"],
				["full", "lines"],
			] as const) {
				setToolViewMode(mode);
				setToolGroupExpand(expand);

				const comp = new ToolExecutionComponent(def.name, `call-${def.name}`, {}, {}, def, ui, "/tmp");
				const group = new ToolGroupComponent(comp, ui, 1);

				const clickAt = (y: number, linesLen: number) =>
					group.handleMouse({ type: "click", button: "left", y, x: 2, width: 100, height: linesLen });
				const assertNoFallback = (phase: string) => {
					if (def.renderCall) {
						expect(comp.callRendererComponent, `${def.name} (${phase}) callRenderer threw`).toBeDefined();
					}
					if (def.renderResult && comp.result) {
						expect(comp.resultRendererComponent, `${def.name} (${phase}) resultRenderer threw`).toBeDefined();
					}
				};

				checkLines(def.name, `${mode}/${expand} empty-args`, group.render(100), 100);
				assertNoFallback(`${mode}/${expand} empty-args`);
				comp.updateArgs(args);
				comp.markExecutionStarted();
				comp.setArgsComplete();
				checkLines(def.name, `${mode}/${expand} running`, group.render(100), 100);
				assertNoFallback(`${mode}/${expand} running`);

				comp.updateResult({ content: [{ type: "text", text: "streaming..." }], details: undefined }, true);
				checkLines(def.name, `${mode}/${expand} partial`, group.render(100), 100);
				assertNoFallback(`${mode}/${expand} partial`);

				const ok = okResults[def.name] ?? { content: [{ type: "text", text: "line 1\nline 2\nline 3" }], details: {} };
				comp.updateResult(ok, false);
				const collapsed = group.render(100);
				checkLines(def.name, `${mode}/${expand} ok-collapsed`, collapsed, 100);
				assertNoFallback(`${mode}/${expand} ok-collapsed`);

				if (group.headerRow >= 0) {
					clickAt(group.headerRow, collapsed.length);
					const openLines = group.render(100);
					checkLines(def.name, `${mode}/${expand} ok-group-open`, openLines, 100);
					assertNoFallback(`${mode}/${expand} ok-group-open`);
				}
				const hasCustomRenderer = Boolean(def.renderCall || def.renderResult);
				if (group.layout[0]) {
					const beforeClick = group.render(100);
					const wasExpanded = comp.expanded;
					const clickY = group.layout[0].startY + (comp.suppressLeadingSpacer ? 0 : 1);
					const res1 = clickAt(clickY, beforeClick.length);
					if (hasCustomRenderer) {
						expect(res1?.handled, `${def.name} (${mode}/${expand}) ok click ignored`).toBe(true);
						expect(comp.expanded, `${def.name} (${mode}/${expand}) ok click did not toggle`).toBe(!wasExpanded);
					}
					const expandedLines = group.render(100);
					checkLines(def.name, `${mode}/${expand} ok-row-toggled`, expandedLines, 100);
					assertNoFallback(`${mode}/${expand} ok-row-toggled`);
					checkLines(def.name, `${mode}/${expand} ok-row-narrow`, group.render(30), 30);
					const beforeBack = group.render(100);
					const clickY2 = group.layout[0].startY + (comp.suppressLeadingSpacer ? 0 : 1);
					clickAt(clickY2, beforeBack.length);
					if (hasCustomRenderer) {
						expect(comp.expanded).toBe(wasExpanded);
					}
					checkLines(def.name, `${mode}/${expand} ok-row-restored`, group.render(100), 100);
					assertNoFallback(`${mode}/${expand} ok-row-restored`);
				}

				const err = errorResults[def.name] ?? {
					content: [{ type: "text", text: "Error: boom\nline 2\nline 3\nline 4\nline 5" }],
					details: undefined,
					isError: true,
				};
				comp.updateResult(err, false);
				let errLines = group.render(100);
				if (mode === "grouped" && group.expanded) {
					clickAt(group.headerRow, errLines.length);
					errLines = group.render(100);
				}
				checkLines(def.name, `${mode}/${expand} err-collapsed`, errLines, 100);
				assertNoFallback(`${mode}/${expand} err-collapsed`);
				if (group.layout[0]) {
					const wasExpanded = comp.expanded;
					const clickY = group.layout[0].startY + (comp.suppressLeadingSpacer ? 0 : 1);
					const resErr = clickAt(clickY, errLines.length);
					if (hasCustomRenderer) {
						expect(resErr?.handled, `${def.name} (${mode}/${expand}) err click ignored`).toBe(true);
						expect(comp.expanded, `${def.name} (${mode}/${expand}) err click did not toggle`).toBe(!wasExpanded);
					}
					const errExpanded = group.render(100);
					checkLines(def.name, `${mode}/${expand} err-clicked-expanded`, errExpanded, 100);
					assertNoFallback(`${mode}/${expand} err-clicked-expanded`);
					if (def.name === "read_session") {
						expect(errExpanded.join("\n")).toContain("Stopped before the reader finished.");
					}
					const clickY2 = group.layout[0].startY + (comp.suppressLeadingSpacer ? 0 : 1);
					clickAt(clickY2, errExpanded.length);
					if (hasCustomRenderer) {
						expect(comp.expanded).toBe(wasExpanded);
					}
					checkLines(def.name, `${mode}/${expand} err-clicked-collapsed`, group.render(100), 100);
					assertNoFallback(`${mode}/${expand} err-clicked-collapsed`);
				}

				// Live mode switch while component is mounted
				setToolViewMode("full");
				checkLines(def.name, "live->full", group.render(100), 100);
				setToolViewMode("compact");
				checkLines(def.name, "live->compact", group.render(100), 100);
				setToolViewMode("grouped");
				checkLines(def.name, "live->grouped", group.render(100), 100);
			}
		}
	});
});
