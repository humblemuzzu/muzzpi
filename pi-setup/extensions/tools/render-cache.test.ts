import { afterEach, describe, expect, test } from "bun:test";
import { initTheme } from "@mariozechner/pi-coding-agent";
import { Container, visibleWidth } from "@mariozechner/pi-tui";
import { renderAgentResult } from "./agents";
import { renderJobResult } from "./bash";
import { renderCallLine } from "./lib/box-format";
import { getToolViewMode, setToolViewMode } from "./lib/tool-view";

const originalMode = getToolViewMode();
afterEach(() => setToolViewMode(originalMode));
import { renderChangeResult } from "./lib/change-render";
import { renderAgentTree, type SingleResult } from "./lib/sub-agent-render";

// In fullscreen mode pi-tui renders every component in the transcript on every
// frame, so a row that rebuilds its lines makes each keystroke cost O(session).
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function rendersFromCache(component: { render(width: number): readonly string[]; invalidate(): void }, width = 120): void {
	const first = component.render(width);
	expect(component.render(width)).toBe(first);
	expect(component.render(width - 10)).not.toBe(first);
	const again = component.render(width);
	component.invalidate();
	expect(component.render(width)).not.toBe(again);
}

describe("transcript rows render once per width", () => {
	test("edit/write diff row (compact and expanded)", () => {
		const diff = "--- a.ts\n+++ a.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n";
		const compact = renderChangeResult(
			{ details: { changes: [{ path: "/tmp/a.ts", kind: "modified", diff }] } },
			{ expanded: false },
			theme,
			{ cwd: "/tmp" },
		);
		rendersFromCache(compact.children[0]);
		expect(compact.render(120)[0]).toContain("a.ts");

		const expanded = renderChangeResult(
			{ details: { changes: [{ path: "/tmp/a.ts", kind: "modified", diff }] } },
			{ expanded: true },
			theme,
			{ cwd: "/tmp" },
		);
		const box = expanded.children.at(-1)!;
		rendersFromCache(box);
		expect(box.render(120).some((line: string) => line.includes("+const b = 3;"))).toBe(true);
	});

	test("tool call header", () => {
		rendersFromCache(renderCallLine("Read", "~/a/very/long/path/to/some/file.ts", theme));
	});

	test("sub-agent tool lines", () => {
		const details: SingleResult = {
			agent: "finder",
			task: "find it",
			exitCode: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } as SingleResult["usage"],
			messages: [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "1", name: "grep", arguments: { pattern: "x", path: "." } }],
				},
			] as SingleResult["messages"],
		};
		const container = new Container();
		renderAgentTree(details, container, false, theme);
		const toolLine = container.children.find((child) => child.render(120).some((line) => line.includes("Grep")));
		expect(toolLine).toBeDefined();
		rendersFromCache(toolLine!);
	});
});

describe("the agent-result message", () => {
	const run = {
		agent: "chad",
		label: "a label\nwith a newline",
		continueId: "chad-1",
		status: "done" as const,
		durationMs: 4_000,
		toolCount: 1,
		files: [],
		usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
		messages: [{ role: "assistant", content: [{ type: "text", text: "the **answer**" }] }] as any[],
	};
	const message = { content: "…", details: { runs: [run] } };

	test("collapsed it is a cached 1-line row in compact view and a card with answer in full view", () => {
		setToolViewMode("grouped");
		const compact = renderAgentResult(message, { expanded: false, outputPad: 1 }, theme);
		const compactLines = compact.render(40);
		expect(compactLines).toHaveLength(1);
		expect(compactLines[0]).toStartWith(" ✓ chad finished  a label");
		expect(compactLines.every((line) => visibleWidth(line) <= 40)).toBe(true);
		rendersFromCache(compact.children[0] as any);

		setToolViewMode("full");
		const container = renderAgentResult(message, { expanded: false, outputPad: 1 }, theme);
		const lines = container.render(40);
		expect(lines[0]).toStartWith(" ✓ chad finished  a label");
		expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
		expect(lines.join("\n")).toContain("the answer");
		rendersFromCache(container.children[0] as any);
	});

	test("expanded it shows the answer", () => {
		initTheme("dark");
		const container = renderAgentResult(message, { expanded: true, outputPad: 1 }, theme);
		expect(container.render(80).join("\n")).toContain("answer");
	});
});

describe("the bash-job message", () => {
	const job = {
		id: "bash-1a2b",
		command: "uv run pytest -q\n--second-line",
		status: "failed" as const,
		kind: "finished" as const,
		durationMs: 432_000,
		exitCode: 1,
		text: "Background job bash-1a2b failed after 7m12s.\n\n$ uv run pytest -q\n\n..F.\nFAILED tests/test_a.py::test_x\n\nexit code 1",
	};

	test("compact default is 1 cached line without output box; full/expanded shows command and output box", () => {
		setToolViewMode("grouped");
		const compact = renderJobResult({ content: "…", details: { jobs: [job] } }, { expanded: false, outputPad: 1 }, theme);
		const compactLines = compact.render(80);
		expect(compactLines).toHaveLength(1);
		expect(compactLines[0]).toContain("✕ bash-1a2b");
		expect(compactLines[0]).toContain("$ uv run pytest -q");
		expect(compactLines[0]).toContain("failed · 7m12s");
		expect(compactLines[0]).not.toContain("FAILED tests/test_a.py::test_x");
		expect(compact.render(50).every((line) => visibleWidth(line) <= 50)).toBe(true);
		rendersFromCache(compact.children[0] as any);

		setToolViewMode("full");
		const container = renderJobResult({ content: "…", details: { jobs: [job] } }, { expanded: false, outputPad: 1 }, theme);
		const lines = container.render(50);
		expect(lines[0]).toContain("✕ bash-1a2b failed · 7m12s");
		expect(lines[1]).toContain("$ uv run pytest -q");
		expect(lines.join("\n")).not.toContain("--second-line");
		expect(lines.join("\n")).toContain("FAILED tests/test_a.py::test_x");
		expect(lines.join("\n")).not.toContain("Background job bash-1a2b failed after");
		expect(lines.every((line) => visibleWidth(line) <= 50)).toBe(true);
		rendersFromCache(container.children[1] as any);
	});

	test("without details it shows the text", () => {
		const container = renderJobResult({ content: "plain news" }, { expanded: false, outputPad: 1 }, theme);
		expect(container.render(40).join("\n")).toContain("plain news");
	});
});
