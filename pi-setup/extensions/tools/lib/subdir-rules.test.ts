import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverSubdirRules, resetSubdirRules } from "./subdir-rules";
import { createSkillTool, getLoadedSkills, resetLoadedSkills } from "../skill";

const dirs: string[] = [];
afterEach(() => {
	resetSubdirRules();
	resetLoadedSkills();
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir() {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "subdir-rules-"));
	dirs.push(d);
	return d;
}

describe("on-demand subdirectory rules (root AGENTS.md untouched)", () => {
	test("never injects root AGENTS.md, injects subdirectory AGENTS.md once on first file touch", () => {
		const root = tmpDir();
		fs.writeFileSync(path.join(root, "AGENTS.md"), "# Root rules\nKeep me whole.\n");
		fs.mkdirSync(path.join(root, "apps", "web", "src"), { recursive: true });
		fs.writeFileSync(path.join(root, "apps", "web", "AGENTS.md"), "# Web rules\nUse Tailwind.\n");
		fs.writeFileSync(path.join(root, "apps", "web", "src", "App.tsx"), "export const App = () => null;\n");

		// Touching root file triggers nothing (root AGENTS.md is Pi core's job)
		expect(discoverSubdirRules("s1", root, "read", { path: "AGENTS.md" })).toBeUndefined();

		// First touch inside apps/web/src injects apps/web/AGENTS.md once
		const first = discoverSubdirRules("s1", root, "read", { path: "apps/web/src/App.tsx" });
		expect(first).toContain("<subdirectory_instructions");
		expect(first).toContain("Use Tailwind.");
		expect(first).not.toContain("Keep me whole.");

		// Second touch in same dir returns nothing (already claimed)
		expect(discoverSubdirRules("s1", root, "edit", { path: "apps/web/src/App.tsx" })).toBeUndefined();

		// After compaction reset, touching again injects fresh
		resetSubdirRules("s1");
		const afterCompact = discoverSubdirRules("s1", root, "read", { path: "apps/web/src/App.tsx" });
		expect(afterCompact).toContain("Use Tailwind.");

		// Directly reading the subdirectory AGENTS.md itself never appends a duplicate copy
		resetSubdirRules("s1");
		expect(discoverSubdirRules("s1", root, "read", { path: "apps/web/AGENTS.md" })).toBeUndefined();
	});

	test("caps oversized subdirectory AGENTS.md at 16 KB with heading index", () => {
		const root = tmpDir();
		fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
		const big = [
			"# Big Subdir Rules",
			"## Section One",
			"a".repeat(12_000),
			"## Section Two",
			"b".repeat(8_000),
			"## Section Three",
			"final details here",
		].join("\n");
		fs.writeFileSync(path.join(root, "pkg", "AGENTS.md"), big);
		fs.writeFileSync(path.join(root, "pkg", "index.ts"), "export {};\n");

		const block = discoverSubdirRules("s2", root, "read", { path: "pkg/index.ts" });
		expect(block).toBeDefined();
		expect(block!).toContain("Subdirectory rule truncated to 16384 bytes");
		expect(block!).toContain("## Section Three");
	});

	test("matches path-scoped .agents/rules/*.md globs once per session", () => {
		const root = tmpDir();
		fs.mkdirSync(path.join(root, ".agents", "rules"), { recursive: true });
		fs.mkdirSync(path.join(root, "backend", "migrations"), { recursive: true });
		fs.writeFileSync(
			path.join(root, ".agents", "rules", "sql.md"),
			"---\npaths:\n  - backend/migrations/*.sql\n---\nAlways use goose up/down.\n",
		);
		fs.writeFileSync(path.join(root, "backend", "migrations", "001.sql"), "SELECT 1;\n");
		fs.writeFileSync(path.join(root, "backend", "main.go"), "package main\n");

		expect(discoverSubdirRules("s3", root, "read", { path: "backend/main.go" })).toBeUndefined();
		const hit = discoverSubdirRules("s3", root, "edit", { path: "backend/migrations/001.sql" });
		expect(hit).toContain("Always use goose up/down.");
		expect(discoverSubdirRules("s3", root, "read", { path: "backend/migrations/001.sql" })).toBeUndefined();
	});
});

describe("lazy skill stubs, 10-file cap, and same-session deduplication", () => {
	test("stubs >10 KB skills with exact line-numbered outline, caps skill_files at 10, and deduplicates repeats", async () => {
		const root = tmpDir();
		const baseDir = path.join(root, "big-skill");
		fs.mkdirSync(baseDir, { recursive: true });
		for (let i = 1; i <= 14; i++) fs.writeFileSync(path.join(baseDir, `ref-${String(i).padStart(2, "0")}.md`), "x");
		const skillPath = path.join(baseDir, "SKILL.md");
		const bigSkill = [
			"---",
			"# yaml comment should never become a heading",
			"name: big-skill",
			"description: Huge design checklist",
			"---",
			"# Big Skill",
			"## Colors",
			"x".repeat(6000),
			"## Layout",
			"y".repeat(6000),
		].join("\n");
		fs.writeFileSync(skillPath, bigSkill);

		const tool = createSkillTool(() => [
			{ name: "big-skill", description: "Huge design checklist", filePath: skillPath, baseDir, source: "test", disableModelInvocation: false },
		]);
		const ctx: any = { cwd: root, sessionManager: { getSessionId: () => "sess-skill" } };

		const first: any = await tool.execute("c1", { name: "big-skill" }, undefined, undefined, ctx);
		expect(first.isError).toBeUndefined();
		expect(first.details.stubbed).toBe(true);
		const text1 = first.content[0].text;
		expect(text1).toContain("too large to inline whole");
		expect(text1).not.toContain("yaml comment");
		expect(text1).toContain("L7-L8: ## Colors");
		expect(text1).toContain("L9-L10: ## Layout");
		expect(text1).toContain("4 more files");
		expect(getLoadedSkills("sess-skill")).toEqual(["big-skill"]);

		// Second invocation in same session deduplicates
		const second: any = await tool.execute("c2", { name: "big-skill" }, undefined, undefined, ctx);
		expect(second.details.deduplicated).toBe(true);
		expect(second.content[0].text).toContain("already loaded earlier in this session");

		// Reset after compaction allows fresh load
		resetLoadedSkills("sess-skill");
		const third: any = await tool.execute("c3", { name: "big-skill" }, undefined, undefined, ctx);
		expect(third.details.stubbed).toBe(true);
	});
});
