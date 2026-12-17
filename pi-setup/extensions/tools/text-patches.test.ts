/**
 * pi-core-patches/text-patches.mjs edits a pi file only when it is the stock copy the edit was made on, and the
 * installed pi carries every edit. The tool-row patch drops what a finished tool row never draws: pinned here by
 * reading what pi's ToolExecutionComponent takes from its result.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "pi-core-patches", "text-patches.mjs");
const { PATCHES, inspect, patched } = await import(SCRIPT);
const PI_PKG = realpathSync(join(import.meta.dir, "node_modules", "@earendil-works", "pi-coding-agent"));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** a pi package holding one stock file for `patch` */
function fakePi(text: string) {
	const pkg = realpathSync(mkdtempSync(join(tmpdir(), "text-patches-")));
	dirs.push(pkg);
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.0.0" }));
	mkdirSync(join(pkg, "dist"), { recursive: true });
	writeFileSync(join(pkg, "dist", "x.js"), text);
	return pkg;
}

const STOCK = "const a = 1;\nconst b = 2;\n";
const PATCH = {
	id: "t",
	package: "@earendil-works/pi-coding-agent",
	file: "dist/x.js",
	stock: sha256(STOCK),
	edits: [["const b = 2;", "const b = 3; // LOCAL PATCH (muzzpi)"]],
};

describe("text patches", () => {
	test("every patch is applied to the installed pi, and each edit matches its stock file exactly once", () => {
		for (const patch of PATCHES) {
			const found = inspect(patch, PI_PKG);
			expect(`${patch.id} ${patch.file}: ${found.state}`).toBe(`${patch.id} ${patch.file}: applied`);
			const stock = readFileSync(`${found.file}.stock`, "utf8");
			expect(sha256(stock)).toBe(patch.stock);
			expect(patched(patch, stock)).toBe(readFileSync(found.file, "utf8"));
		}
	});

	test("a stock file is patched once, a patched one is left alone, a changed one is refused", () => {
		const pkg = fakePi(STOCK);
		expect(inspect(PATCH, pkg).state).toBe("stock");
		expect(patched(PATCH, STOCK)).toBe("const a = 1;\nconst b = 3; // LOCAL PATCH (muzzpi)\n");
		writeFileSync(join(pkg, "dist", "x.js"), patched(PATCH, STOCK));
		writeFileSync(join(pkg, "dist", "x.js.stock"), STOCK);
		expect(inspect(PATCH, pkg).state).toBe("applied");
		writeFileSync(join(pkg, "dist", "x.js"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
		expect(inspect(PATCH, pkg)).toMatchObject({ state: "drift", detail: "neither the stock file nor this patch's result" });
		const updated = fakePi("const a = 1;\nconst b = 2;\nconst c = 3;\n");
		expect(inspect(PATCH, updated).state).toBe("drift");
		expect(inspect(PATCH, updated).detail).toContain("not the stock file");
	});

	test("a file holding an earlier version of our edit is patched again from its stock copy", () => {
		const pkg = fakePi("const a = 1;\nconst b = 5; // LOCAL PATCH (muzzpi)\n");
		writeFileSync(join(pkg, "dist", "x.js.stock"), STOCK);
		expect(inspect(PATCH, pkg)).toMatchObject({ state: "stale", result: patched(PATCH, STOCK) });
		writeFileSync(join(pkg, "dist", "x.js"), "const a = 1;\nconst b = 5;\n");
		expect(inspect(PATCH, pkg).state).toBe("drift");
	});

	test("an edit whose text appears twice is refused rather than guessed", () => {
		const twice = "const b = 2;\nconst b = 2;\n";
		expect(patched({ ...PATCH, stock: sha256(twice) }, twice)).toBeUndefined();
		expect(inspect({ ...PATCH, stock: sha256(twice) }, fakePi(twice)).state).toBe("drift");
	});

	test("a dependency at another version than the patch was made on is refused", () => {
		const pkg = fakePi(STOCK);
		mkdirSync(join(pkg, "node_modules", "marked"), { recursive: true });
		writeFileSync(join(pkg, "node_modules", "marked", "package.json"), JSON.stringify({ version: "99.0.0" }));
		const found = inspect({ ...PATCH, requires: { marked: "18.0.11" } }, pkg);
		expect(found.state).toBe("drift");
		expect(found.detail).toContain("marked 18.0.11");
	});

	test("the CLI applies, checks and reverts the real patches on a copy of pi's stock files", () => {
		const pkg = realpathSync(mkdtempSync(join(tmpdir(), "text-patches-cli-")));
		dirs.push(pkg);
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.0" }));
		for (const patch of PATCHES) {
			const found = inspect(patch, PI_PKG);
			const rel = patch.package === "@earendil-works/pi-coding-agent" ? patch.file : join("node_modules", patch.package, patch.file);
			mkdirSync(join(pkg, rel, ".."), { recursive: true });
			writeFileSync(join(pkg, rel), readFileSync(`${found.file}.stock`));
			if (patch.package !== "@earendil-works/pi-coding-agent") {
				writeFileSync(join(pkg, "node_modules", patch.package, "package.json"), "{}");
			}
			for (const [dep, version] of Object.entries(patch.requires ?? {})) {
				mkdirSync(join(pkg, "node_modules", dep), { recursive: true });
				writeFileSync(join(pkg, "node_modules", dep, "package.json"), JSON.stringify({ version }));
			}
		}
		const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, "--pkg", pkg, ...args], { encoding: "utf8" });
		expect(run("--check").status).toBe(1);
		expect(run().status).toBe(0);
		expect(run("--check").status).toBe(0);
		expect(run().stdout).not.toContain("patched ");
		expect(run("--revert").status).toBe(0);
		for (const patch of PATCHES) {
			const rel = patch.package === "@earendil-works/pi-coding-agent" ? patch.file : join("node_modules", patch.package, patch.file);
			expect(sha256(readFileSync(join(pkg, rel), "utf8"))).toBe(patch.stock);
			expect(existsSync(join(pkg, `${rel}.stock`))).toBe(true);
		}
	});
});

describe("tool-row-result: a finished tool row draws only content, details, isError and durationMs", () => {
	const source = readFileSync(join(PI_PKG, "dist", "modes", "interactive", "components", "tool-execution.js"), "utf8");

	test("renderers are handed content and details only", () => {
		expect(source).toContain("resultRenderer({ content: this.result.content, details: this.result.details }");
	});

	test("the component reads no other field of its result", () => {
		const fields = new Set([...source.matchAll(/this\.result\??\.(\w+)/g)].map((m) => m[1]));
		expect([...fields].sort()).toEqual(["content", "details", "durationMs", "isError"]);
		expect(source).toMatch(/getRenderedTextOutput\(this\.result, this\.showImages\)/);
		const renderUtils = readFileSync(join(PI_PKG, "dist", "core", "tools", "render-utils.js"), "utf8");
		const getTextOutput = renderUtils.slice(renderUtils.indexOf("export function getTextOutput"), renderUtils.indexOf("\n}\n", renderUtils.indexOf("export function getTextOutput")));
		expect([...new Set([...getTextOutput.matchAll(/result\.(\w+)/g)].map((m) => m[1]))]).toEqual(["content"]);
	});
});

describe("first-line-migrations: top-level .jsonl files are judged by their first line without reading the rest", () => {
	const migrate = (agentDir: string) => {
		const script = `import { migrateSessionsFromAgentRoot } from ${JSON.stringify(join(PI_PKG, "dist", "migrations.js"))}; migrateSessionsFromAgentRoot();`;
		const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			encoding: "utf8",
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		});
		expect(run.status).toBe(0);
	};

	test("a session header moves, a non-session log stays, and a header over 64 KiB still moves", () => {
		const agent = realpathSync(mkdtempSync(join(tmpdir(), "migrate-agent-")));
		dirs.push(agent);
		const cwd = "/tmp/some-project";
		writeFileSync(join(agent, "session.jsonl"), JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "2026-01-01T00:00:00.000Z", cwd }) + "\n{}\n");
		const huge = JSON.stringify({ type: "session", version: 3, id: "b", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/other", pad: "x".repeat(70_000) });
		writeFileSync(join(agent, "huge-header.jsonl"), huge + "\n");
		writeFileSync(join(agent, "audit.jsonl"), '{"event":"approval"}\n' + "x".repeat(2_000_000) + "\n");
		migrate(agent);
		expect(existsSync(join(agent, "session.jsonl"))).toBe(false);
		expect(existsSync(join(agent, "huge-header.jsonl"))).toBe(false);
		expect(existsSync(join(agent, "audit.jsonl"))).toBe(true);
		const movedDir = join(agent, "sessions", "--tmp-some-project--");
		expect(readdirSync(movedDir)).toEqual(["session.jsonl"]);
		expect(readFileSync(join(movedDir, "session.jsonl"), "utf8")).toContain(JSON.stringify(cwd));
		expect(readdirSync(join(agent, "sessions", "--tmp-other--"))).toEqual(["huge-header.jsonl"]);
	});
});

describe("skill-frontmatter-cache: a parsed SKILL.md is reused until the file changes, and matches a cold parse", () => {
	const SKILLS = join(PI_PKG, "dist", "core", "skills.js");
	const run = (agentDir: string, skillDir: string) => {
		const script = `import { loadSkills } from ${JSON.stringify(pathToFileURL(SKILLS).href)}; const r = loadSkills({ cwd: ${JSON.stringify(agentDir)}, agentDir: ${JSON.stringify(agentDir)}, skillPaths: [${JSON.stringify(skillDir)}], includeDefaults: false }); process.stdout.write(JSON.stringify({ skills: r.skills.map((s) => ({ name: s.name, description: s.description, file: s.filePath, disable: s.disableModelInvocation })), diagnostics: r.diagnostics }));`;
		const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } });
		expect(out.status).toBe(0);
		return out.stdout.trim();
	};
	const cold = (skillDir: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "skill-cold-")));
		dirs.push(dir);
		return run(dir, skillDir);
	};
	test("hit, edit and broken frontmatter all read exactly as a cold process reads", () => {
		const warm = realpathSync(mkdtempSync(join(tmpdir(), "skill-warm-")));
		const skillDir = realpathSync(mkdtempSync(join(tmpdir(), "skill-dir-")));
		dirs.push(warm, skillDir);
		const file = join(skillDir, "SKILL.md");
		writeFileSync(file, "---\nname: alpha\ndescription: first description\n---\nbody one\n");
		const first = run(warm, skillDir);
		expect(first).toBe(cold(skillDir));
		expect(first).toContain("first description");
		const cacheFile = join(warm, "cache", "skills-frontmatter.json");
		expect(existsSync(cacheFile)).toBe(true);
		const wroteAt = statSync(cacheFile).mtimeMs;
		expect(run(warm, skillDir)).toBe(first);
		expect(statSync(cacheFile).mtimeMs).toBe(wroteAt);
		writeFileSync(file, "---\nname: alpha\ndescription: second description\n---\nbody two\n");
		const edited = run(warm, skillDir);
		expect(edited).toBe(cold(skillDir));
		expect(edited).toContain("second description");
		writeFileSync(file, "---\nname: alpha\ndescription: [unclosed\n---\nbody\n");
		expect(run(warm, skillDir)).toBe(cold(skillDir));
	});
});

describe("prompt-frontmatter-cache: a parsed /prompt template is reused until the file changes, and matches a cold parse", () => {
	const PROMPTS = join(PI_PKG, "dist", "core", "prompt-templates.js");
	const run = (agentDir: string) => {
		const script = `import { loadPromptTemplates } from ${JSON.stringify(pathToFileURL(PROMPTS).href)}; const r = loadPromptTemplates({ cwd: ${JSON.stringify(agentDir)}, agentDir: ${JSON.stringify(agentDir)}, promptPaths: [], includeDefaults: true }); process.stdout.write(JSON.stringify(r));`;
		const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } });
		expect(out.status).toBe(0);
		return out.stdout.trim().split(agentDir).join("<AGENT>");
	};
	const cold = (content: string) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "prompt-cold-")));
		dirs.push(dir);
		mkdirSync(join(dir, "prompts"), { recursive: true });
		writeFileSync(join(dir, "prompts", "ship.md"), content);
		return run(dir);
	};
	test("hit, edit and broken frontmatter all read exactly as a cold process reads", () => {
		const warm = realpathSync(mkdtempSync(join(tmpdir(), "prompt-warm-")));
		dirs.push(warm);
		mkdirSync(join(warm, "prompts"), { recursive: true });
		const file = join(warm, "prompts", "ship.md");
		const v1 = "---\ndescription: ship it\nargument-hint: \"<plan>\"\n---\nShip $@ now\n";
		writeFileSync(file, v1);
		const first = run(warm);
		expect(first).toBe(cold(v1));
		expect(first).toContain("Ship $@ now");
		const cacheFile = join(warm, "cache", "prompt-frontmatter.json");
		expect(existsSync(cacheFile)).toBe(true);
		const wroteAt = statSync(cacheFile).mtimeMs;
		expect(run(warm)).toBe(first);
		expect(statSync(cacheFile).mtimeMs).toBe(wroteAt);
		const v2 = "---\ndescription: ship it twice\n---\nShip $@ twice\n";
		writeFileSync(file, v2);
		const edited = run(warm);
		expect(edited).toBe(cold(v2));
		expect(edited).toContain("twice");
		const broken = "---\ndescription: [unclosed\n---\nbody\n";
		writeFileSync(file, broken);
		expect(run(warm)).toBe(cold(broken));
	});
});

describe("frozen-model-store-read: FileModelsStore.read shares the frozen stored entry", () => {
	test("reads are frozen, identical across calls, and writes still replace them", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "models-store-")));
		dirs.push(dir);
		const store = join(dir, "models-store.json");
		const entry = { models: [{ id: "m1", provider: "p", api: "openai-completions", name: "One" }], checkedAt: 42 };
		writeFileSync(store, JSON.stringify({ p: entry }, null, 2));
		const { FileModelsStore } = await import(pathToFileURL(join(PI_PKG, "dist", "core", "models-store.js")).href);
		const fsStore = new FileModelsStore(store);
		const first = await fsStore.read("p");
		expect(first).toEqual(entry);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(first.models[0])).toBe(true);
		expect(() => { (first as { checkedAt: number }).checkedAt = 1; }).toThrow();
		expect(await fsStore.read("p")).toBe(first);
		expect(await fsStore.read("missing")).toBeUndefined();
		await fsStore.write("p", { models: [], checkedAt: 43 });
		const rewritten = await fsStore.read("p");
		expect(rewritten).toEqual({ models: [], checkedAt: 43 });
		expect(Object.isFrozen(rewritten)).toBe(true);
	});
});

describe("frozen-model-store-read: the model refresh path reads the frozen catalog without throwing", () => {
	test("the stored models reach refreshModels frozen and are restored as chat models", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "models-refresh-")));
		dirs.push(dir);
		const store = join(dir, "models-store.json");
		const model = { id: "m1", provider: "p", api: "openai-completions", name: "One" };
		writeFileSync(store, JSON.stringify({ p: { models: [model], checkedAt: 42 } }));
		const { FileModelsStore } = await import(pathToFileURL(join(PI_PKG, "dist", "core", "models-store.js")).href);
		const modelsFile = realpathSync(join(PI_PKG, "node_modules", "@earendil-works", "pi-ai", "dist", "models.js"));
		const { createModels, createProvider } = await import(pathToFileURL(modelsFile).href);
		const fsStore = new FileModelsStore(store);
		let seen: { models: unknown[] } | undefined;
		const provider = createProvider({
			id: "p",
			name: "P",
			models: [],
			api: { stream: () => { throw new Error("not used"); } },
			fetchModels: async (context: { stored?: { models: unknown[] } }) => {
				seen = context.stored;
				return [];
			},
		});
		const models = createModels({ modelsStore: fsStore });
		models.setProvider(provider);
		const result = await models.refresh({ allowNetwork: false });
		expect(result.errors.size).toBe(0);
		expect((await fsStore.read("p")).models[0]).toBe(models.getModels("p")[0]);
		expect(models.getModels("p").length).toBe(1);
		expect(Object.isFrozen(models.getModels("p")[0])).toBe(true);
		expect(seen).toBeUndefined();
		await fsStore.write("p", { models: [...models.getModels("p")], checkedAt: 43 });
		const rewritten = await fsStore.read("p");
		expect(rewritten.checkedAt).toBe(43);
		expect(Object.isFrozen(rewritten.models[0])).toBe(true);
	});
});
