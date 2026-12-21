import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { resolveFuzzyEdits } from "./edit-match";
import { changedSinceSeen, markSeen } from "./seen-files";
import { createChadTool } from "../chad";
import { createDelegateTool } from "../delegate";
import { createFinderTool } from "../finder";
import { createOracleTool } from "../oracle";
import { createLibrarianTool } from "../librarian";
import { createCodeReviewTool } from "../code-review";
import { createGrepTool } from "../grep";
import { createReadTool, NORMAL_LIMITS } from "../read";
import { createEditTool } from "../edit-write";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDir() {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "stage1-ergo-"));
	dirs.push(d);
	return d;
}

describe("edit-match safe unique fuzzy matcher", () => {
	test("exact match is untouched", () => {
		const file = "function foo() {\n\treturn 1;\n}\n";
		const res = resolveFuzzyEdits([{ oldText: "\treturn 1;", newText: "\treturn 2;" }], file);
		expect(res.matchedFuzzily).toBe(0);
		expect(res.edits[0]!.oldText).toBe("\treturn 1;");
	});

	test("resolves trailing whitespace mismatch when unique", () => {
		const file = "const a = 1;   \nconst b = 2;\n";
		const res = resolveFuzzyEdits([{ oldText: "const a = 1;\nconst b = 2;", newText: "const a = 10;\nconst b = 2;" }], file);
		expect(res.matchedFuzzily).toBe(1);
		expect(res.edits[0]!.oldText).toBe("const a = 1;   \nconst b = 2;");
	});

	test("resolves spaces-vs-tabs mismatch and preserves real tab indentation in newText", () => {
		const file = "function run() {\n\tif (ok) {\n\t\treturn 1;\n\t}\n}\n";
		const res = resolveFuzzyEdits(
			[
				{
					oldText: "  if (ok) {\n    return 1;\n  }",
					newText: "  if (ok) {\n    return 42;\n  }",
				},
			],
			file,
		);
		expect(res.matchedFuzzily).toBe(1);
		expect(res.edits[0]!.oldText).toBe("\tif (ok) {\n\t\treturn 1;\n\t}");
		expect(res.edits[0]!.newText).toBe("\tif (ok) {\n\t\treturn 42;\n\t}");
	});

	test("refuses ambiguous matches (2+ occurrences) rather than guessing", () => {
		const file = "if (a) {\n\treturn 1;\n}\nif (b) {\n\treturn 1;\n}\n";
		const res = resolveFuzzyEdits([{ oldText: "  return 1;", newText: "  return 2;" }], file);
		expect(res.matchedFuzzily).toBe(0);
		expect(res.edits[0]!.oldText).toBe("  return 1;");
	});

	test("fuzzy deletion with trailing newline produces empty newText instead of a stray blank line", () => {
		const file = "function run() {\n\tfoo();\n\tbar();\n}\n";
		const res = resolveFuzzyEdits([{ oldText: "  foo();\n", newText: "" }], file);
		expect(res.matchedFuzzily).toBe(1);
		expect(res.edits[0]!.oldText).toBe("\tfoo();\n");
		expect(res.edits[0]!.newText).toBe("");
	});

	test("edit tool applies fuzzy tab/space edit end-to-end", async () => {
		const dir = tmpDir();
		const f = path.join(dir, "sample.ts");
		fs.writeFileSync(f, "export function demo() {\n\tif (true) {\n\t\treturn 1;\n\t}\n}\n");
		const edit = createEditTool() as any;
		const ctx = { cwd: dir, sessionManager: { getSessionId: () => "sess-1" } };
		await edit.execute(
			"c1",
			{
				path: f,
				edits: [{ oldText: "  if (true) {\n    return 1;\n  }", newText: "  if (true) {\n    return 99;\n  }" }],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(fs.readFileSync(f, "utf8")).toBe("export function demo() {\n\tif (true) {\n\t\treturn 99;\n\t}\n}\n");
	});
});

describe("seen-files content-hash stale check", () => {
	test("ignores mtime-only touch when file content is byte-identical, refuses when content changes", () => {
		const dir = tmpDir();
		const f = path.join(dir, "a.ts");
		fs.writeFileSync(f, "export const x = 1;\n");
		markSeen("s-hash", f);

		const now = new Date(Date.now() + 5000);
		fs.utimesSync(f, now, now);
		expect(changedSinceSeen("s-hash", f)).toBeUndefined();

		fs.writeFileSync(f, "export const x = 2;\n");
		const later = new Date(Date.now() + 10000);
		fs.utimesSync(f, later, later);
		expect(changedSinceSeen("s-hash", f)).toBeDefined();
	});
});

describe("universal prepareArguments + sub-agent alias/thinking validation", () => {
	test("all 6 sub-agent tools validate alias-only calls and thinking: med through pi-ai validateToolArguments", () => {
		const tools: Array<{ tool: any; args: Record<string, unknown> }> = [
			{ tool: createChadTool(), args: { query: "check auth", thinking: "med" } },
			{ tool: createDelegateTool(), args: { task: "fix bug", thinking: "med" } },
			{ tool: createFinderTool(), args: { prompt: "find router", thinking: "med" } },
			{ tool: createOracleTool(), args: { query: "review design", files: "a.ts", thinking: "med" } },
			{ tool: createLibrarianTool(), args: { prompt: "check repo", repo: "foo/bar", thinking: "med" } },
			{ tool: createCodeReviewTool(), args: { scope: "last commit", level: "fast", thinking: "med" } },
		];
		for (const { tool, args } of tools) {
			const prepared = tool.prepareArguments(args);
			const validated = validateToolArguments(tool, { type: "toolCall", id: "1", name: tool.name, arguments: prepared });
			expect(validated).toBeDefined();
			expect((validated as any).thinking).toBe("medium");
		}
	});

	test("read accepts file_path alias and stringified read_range", () => {
		const read = createReadTool(NORMAL_LIMITS) as any;
		const prepared = read.prepareArguments({ file_path: "a.ts", read_range: "[1, 10]", offset: null });
		const validated = validateToolArguments(read, { type: "toolCall", id: "1", name: "read", arguments: prepared }) as any;
		expect(validated.path).toBe("a.ts");
		expect(validated.read_range).toEqual([1, 10]);
	});

	test("grep searches space-separated multiple existing directories", async () => {
		const dir = tmpDir();
		fs.mkdirSync(path.join(dir, "d1"));
		fs.mkdirSync(path.join(dir, "d2"));
		fs.writeFileSync(path.join(dir, "d1", "a.ts"), "const needle = 1;\n");
		fs.writeFileSync(path.join(dir, "d2", "b.ts"), "const needle = 2;\n");
		const grep = createGrepTool() as any;
		const res = await grep.execute("c1", { pattern: "needle", path: "d1 d2" }, undefined, undefined, { cwd: dir });
		expect(res.isError).toBeUndefined();
		expect(res.content[0].text).toContain("d1/a.ts");
		expect(res.content[0].text).toContain("d2/b.ts");
	});
});
