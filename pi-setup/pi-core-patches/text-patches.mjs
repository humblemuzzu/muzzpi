#!/usr/bin/env node
// Small edits to pi's own files, for speed only: pi is correct without them. Each file is edited only
// when it is byte for byte the stock copy the edit was derived on; any other copy is left alone.
//
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir>            apply
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir> --check    report, change nothing
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir> --revert   put the stock files back
//   node pi-setup/pi-core-patches/text-patches.mjs --drift <unpacked pi package dir> which edits a pi release no longer fits
//
// Exit codes: 0 every patch applied · 1 a patch is missing or does not fit · 2 usage.
// Re-deriving after a pi update: diff the old and new stock file, redo the edits on the new one, set `stock`
// to its sha256, then run the test named by the patch.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "LOCAL PATCH (muzzpi)";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const LOADER_ANCHOR = `function isCurrentCacheToken(cacheToken) {
    return (cacheToken !== undefined &&
        extensionCacheCwd === cacheToken.cwd &&
        extensionCacheGeneration === cacheToken.generation);
}`;
const LOADER_INSERT = String.raw`
// LOCAL PATCH (muzzpi): load extensions with Node's own ESM loader where stock sends every file
// through jiti. Bundles load natively; TypeScript sources are type-stripped once into a cache
// directory. Extensions keep the virtual modules jiti supplies, through shim files that read
// globalThis.__muzzpiVirtualModules. Anything unusual returns undefined so the jiti path runs.
const nativeModuleTools = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:module") : undefined;
const nativeExtensionsEnabled = usesEmbeddedModules && !isBunBinary && !isNodeSeaBinary && typeof nativeModuleTools?.registerHooks === "function";
const NATIVE_EXTENSIONS_VERSION = 1;
let nativeHooksPromise;
let piPackageRoot;
function findPiPackageRoot() {
    if (piPackageRoot !== undefined)
        return piPackageRoot;
    piPackageRoot = null;
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth++) {
        try {
            if (JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "@earendil-works/pi-coding-agent") {
                piPackageRoot = dir;
                break;
            }
        }
        catch { }
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return piPackageRoot;
}
async function installNativeExtensionHooks() {
    nativeHooksPromise ??= (async () => {
        globalThis.__muzzpiVirtualModules = await getVirtualModules();
        const cacheDir = path.join(getAgentDir(), "cache", "native-extensions");
        fs.mkdirSync(cacheDir, { recursive: true });
        const shimUrls = new Map();
        for (const specifier of Object.keys(globalThis.__muzzpiVirtualModules)) {
            const namespace = globalThis.__muzzpiVirtualModules[specifier];
            const names = Object.keys(namespace).filter((name) => name !== "default");
            const declarations = names.map((name) => name + " = m." + name).join(", ");
            const source = "const m = globalThis.__muzzpiVirtualModules[" + JSON.stringify(specifier) + "];\n" +
                (declarations ? "export const " + declarations + ";\n" : "") +
                (Object.prototype.hasOwnProperty.call(namespace, "default") ? "export default m.default;\n" : "");
            const file = path.join(cacheDir, "virtual-" + specifier.replace(/[^a-zA-Z0-9]+/g, "_") + ".mjs");
            let existing;
            try {
                existing = fs.readFileSync(file, "utf8");
            }
            catch { }
            if (existing !== source) {
                const tmp = file + "." + process.pid + ".tmp";
                fs.writeFileSync(tmp, source);
                fs.renameSync(tmp, file);
            }
            shimUrls.set(specifier, pathToFileURL(file).href);
        }
        const root = findPiPackageRoot();
        nativeModuleTools.registerHooks({
            resolve(specifier, context, nextResolve) {
                const url = shimUrls.get(specifier);
                if (url !== undefined && context.parentURL !== undefined) {
                    let parentFile = "";
                    try {
                        const parent = new URL(context.parentURL);
                        parent.search = "";
                        parent.hash = "";
                        parentFile = fileURLToPath(parent);
                    }
                    catch { }
                    if (parentFile !== "" && (root === null || !parentFile.startsWith(root + path.sep)))
                        return { url, shortCircuit: true };
                }
                return nextResolve(specifier, context);
            },
        });
        return shimUrls;
    })().catch(() => false);
    return nativeHooksPromise;
}
function nativeExtensionImportSpecifiers(js) {
    const specifiers = new Set();
    for (const pattern of [
        /(?:^|[;\n}])\s*(?:export|import)\b[^;'"]*?\bfrom\s*(['"])([^'"]+)\1/g,
        /(?:^|[;\n}])\s*import\s*(['"])([^'"]+)\1/g,
        /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    ]) {
        for (const match of js.matchAll(pattern))
            specifiers.add(match[2]);
    }
    return [...specifiers];
}
function nativeRewriteImports(js, mapSpecifier) {
    return js.replace(/((?:^|[;\n}])\s*(?:export|import)\b[^;'"]*?\bfrom\s*|(?:^|[;\n}])\s*import\s*|\bimport\s*\(\s*)(['"])([^'"]+)\2/g, (whole, lead, quote, specifier) => {
        const replacement = mapSpecifier(specifier);
        return replacement === undefined ? whole : lead + quote + replacement + quote;
    });
}
function resolveNativeTypeScriptImport(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = path.extname(base) === ""
        ? [base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]
        : [base];
    for (const candidate of candidates) {
        try {
            if (fs.statSync(candidate).isFile() && /\.tsx?$/.test(candidate))
                return candidate;
        }
        catch { }
    }
    return null;
}
function prepareNativeTypeScript(extensionPath, cacheDir, shimUrls) {
    try {
        const crypto = process.getBuiltinModule("node:crypto");
        const manifestFile = path.join(cacheDir, "entry-" + crypto.createHash("sha1").update(extensionPath).digest("hex").slice(0, 16) + ".json");
        let manifest;
        try {
            manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
        }
        catch { }
        if (manifest && manifest.version === NATIVE_EXTENSIONS_VERSION && manifest.node === process.versions.node && typeof manifest.entry === "string" && Array.isArray(manifest.files) && fs.existsSync(manifest.entry)) {
            let fresh = true;
            for (const listed of manifest.files) {
                try {
                    const stat = fs.statSync(listed.path);
                    if (stat.size !== listed.size || stat.mtimeMs !== listed.mtimeMs) {
                        fresh = false;
                        break;
                    }
                }
                catch {
                    fresh = false;
                    break;
                }
            }
            if (fresh)
                return manifest.entry;
        }
        const sources = new Map();
        const visit = (file) => {
            if (sources.has(file))
                return;
            const source = fs.readFileSync(file, "utf8");
            let js;
            try {
                js = nativeModuleTools.stripTypeScriptTypes(source, { mode: "strip" });
            }
            catch {
                js = nativeModuleTools.stripTypeScriptTypes(source, { mode: "transform" });
            }
            sources.set(file, { source, js });
            for (const specifier of nativeExtensionImportSpecifiers(js)) {
                if (!specifier.startsWith("."))
                    continue;
                if (/\.(?:js|mjs|cjs)$/.test(specifier)) {
                    if (!fs.existsSync(path.resolve(path.dirname(file), specifier)))
                        throw new Error("cannot find " + specifier);
                    continue;
                }
                const resolved = resolveNativeTypeScriptImport(file, specifier);
                if (resolved === null)
                    throw new Error("cannot resolve " + specifier + " from " + file);
                visit(resolved);
            }
        };
        visit(extensionPath);
        const files = [...sources.keys()].sort();
        const hash = crypto.createHash("sha1")
            .update("v" + NATIVE_EXTENSIONS_VERSION + "\0" + process.versions.node + "\0")
            .update(files.map((file) => file + "\0" + sources.get(file).source + "\0").join("\0"))
            .digest("hex")
            .slice(0, 16);
        const outDir = path.join(cacheDir, hash);
        const outName = (file) => "module-" + files.indexOf(file) + ".mjs";
        const entry = path.join(outDir, outName(extensionPath));
        if (!fs.existsSync(entry)) {
            fs.mkdirSync(outDir, { recursive: true });
            for (const file of files) {
                const output = nativeRewriteImports(sources.get(file).js, (specifier) => {
                    if (specifier.startsWith("node:"))
                        return undefined;
                    if (specifier.startsWith(".")) {
                        if (/\.(?:js|mjs|cjs)$/.test(specifier))
                            return undefined;
                        const resolved = resolveNativeTypeScriptImport(file, specifier);
                        if (resolved === null)
                            throw new Error("cannot resolve " + specifier + " from " + file);
                        return "./" + outName(resolved);
                    }
                    const shim = shimUrls.get(specifier);
                    if (shim === undefined)
                        throw new Error("cannot resolve " + specifier + " from " + file);
                    return shim;
                });
                const target = path.join(outDir, outName(file));
                const tmp = target + "." + process.pid + ".tmp";
                fs.writeFileSync(tmp, output);
                fs.renameSync(tmp, target);
            }
        }
        const listing = files.map((file) => {
            const stat = fs.statSync(file);
            return { path: file, size: stat.size, mtimeMs: stat.mtimeMs };
        });
        const tmpManifest = manifestFile + "." + process.pid + ".tmp";
        fs.writeFileSync(tmpManifest, JSON.stringify({ version: NATIVE_EXTENSIONS_VERSION, node: process.versions.node, entry, files: listing }));
        fs.renameSync(tmpManifest, manifestFile);
        if (manifest && typeof manifest.entry === "string") {
            const previousDir = path.dirname(manifest.entry);
            if (previousDir !== outDir && path.dirname(previousDir) === cacheDir) {
                try {
                    fs.rmSync(previousDir, { recursive: true, force: true });
                }
                catch { }
            }
        }
        return entry;
    }
    catch {
        return null;
    }
}
function resolveNativeExtensionFile(specifier) {
    let stat;
    try {
        stat = fs.statSync(specifier);
    }
    catch { }
    if (stat?.isFile())
        return specifier;
    const candidates = [];
    if (stat?.isDirectory()) {
        let main;
        try {
            main = JSON.parse(fs.readFileSync(path.join(specifier, "package.json"), "utf8")).main;
        }
        catch { }
        if (typeof main === "string" && main !== "") {
            const base = path.resolve(specifier, main);
            candidates.push(base, base + ".js", base + ".mjs", base + ".cjs", base + ".ts", base + ".tsx");
        }
        for (const name of ["index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs"])
            candidates.push(path.join(specifier, name));
    }
    else if (!stat) {
        for (const suffix of [".js", ".mjs", ".cjs", ".ts", ".tsx"])
            candidates.push(specifier + suffix);
    }
    for (const candidate of candidates) {
        try {
            if (fs.statSync(candidate).isFile())
                return candidate;
        }
        catch { }
    }
    return null;
}
async function loadExtensionModuleNatively(extensionPath, cacheToken) {
    if (!nativeExtensionsEnabled)
        return undefined;
    const resolved = resolveNativeExtensionFile(extensionPath);
    if (resolved === null)
        return undefined;
    const extension = path.extname(resolved).toLowerCase();
    if (extension !== ".js" && extension !== ".mjs" && extension !== ".cjs" && extension !== ".ts" && extension !== ".tsx")
        return undefined;
    const shimUrls = await installNativeExtensionHooks();
    if (!shimUrls)
        return undefined;
    let target = resolved;
    if (extension === ".ts" || extension === ".tsx") {
        target = prepareNativeTypeScript(resolved, path.join(getAgentDir(), "cache", "native-extensions"), shimUrls);
        if (target === null)
            return undefined;
    }
    const query = cacheToken ? "?muzzpi=" + cacheToken.generation : "";
    let imported;
    try {
        imported = await import(pathToFileURL(target).href + query);
    }
    catch (error) {
        const code = error?.code;
        if (error instanceof SyntaxError || code === "ERR_MODULE_NOT_FOUND" || code === "ERR_UNSUPPORTED_DIR_IMPORT" || code === "ERR_INVALID_MODULE_SPECIFIER" || code === "ERR_UNKNOWN_FILE_EXTENSION" || code === "ERR_IMPORT_ATTRIBUTE_MISSING" || code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX")
            return undefined;
        throw error;
    }
    const factory = imported?.default;
    if (typeof factory !== "function")
        return undefined;
    if (isCurrentCacheToken(cacheToken))
        extensionCache.set(extensionPath, factory);
    return factory;
}
`;
const FIRST_EDIT_FROM = `    if (isCurrentCacheToken(cacheToken)) {
        const cachedFactory = extensionCache.get(extensionPath);
        if (cachedFactory) {
            return cachedFactory;
        }
    }
    const createJitiImpl = await getCreateJiti();`;
const FIRST_EDIT_TO = `    if (isCurrentCacheToken(cacheToken)) {
        const cachedFactory = extensionCache.get(extensionPath);
        if (cachedFactory) {
            return cachedFactory;
        }
    }
    const nativeFactory = await loadExtensionModuleNatively(extensionPath, cacheToken); // LOCAL PATCH (muzzpi)
    if (nativeFactory !== undefined) {
        return nativeFactory;
    }
    const createJitiImpl = await getCreateJiti();`;

export const PATCHES = [
	{
		id: "tool-row-result",
		what: "a finished tool row keeps only what it draws, not the up to 1 MiB of structuredContent",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/modes/interactive/interactive-mode.js",
		stock: "68afc9835bcebaf433b56222ac8ee5f6405312140b4bf13576c56a0ba786607f",
		edits: [
			[
				"component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });",
				`component.updateResult({ content: event.result.content, details: event.result.details, isError: event.isError, durationMs: event.durationMs }); // ${MARK}`,
			],
		],
	},
	{
		id: "first-line-migrations",
		what: "startup: read only a top-level *.jsonl file's first line instead of the whole file (approvals.jsonl and computer-audit.jsonl are megabytes)",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/migrations.js",
		stock: "8514d2573b028baeba60635498a1c5f129a602abd203ea5c37a63df2eea3fb6b",
		edits: [
			[
				'import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";',
				'import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "fs"; // LOCAL PATCH (muzzpi)',
			],
			[
				"        try {\n            // Read first line to get session header\n            const content = readFileSync(file, \"utf8\");\n            const firstLine = content.split(\"\\n\")[0];\n            if (!firstLine?.trim())\n                continue;",
				"        try {\n            let firstLine = \"\";\n            {\n                const fd = openSync(file, \"r\");\n                try {\n                    const buf = Buffer.alloc(65536);\n                    const n = readSync(fd, buf, 0, buf.length, 0);\n                    const text = buf.toString(\"utf8\", 0, n);\n                    const nl = text.indexOf(\"\\n\");\n                    firstLine = nl !== -1 || n < buf.length ? text.slice(0, nl === -1 ? undefined : nl) : readFileSync(file, \"utf8\").split(\"\\n\")[0]; // LOCAL PATCH (muzzpi): first line only\n                }\n                finally {\n                    closeSync(fd);\n                }\n            }\n            if (!firstLine?.trim())\n                continue;",
			],
		],
	},
	{
		id: "single-clone-model-refresh",
		what: "startup: the model refresh cloned the stored catalog twice (modelsStore.read already returns a fresh clone), ~6 ms per start",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-ai",
		file: "dist/models.js",
		stock: "9ae4c0e59640369a510d9c88875808db3bf0502719c490848a5f5f0dd5197ee5",
		edits: [
			[
				'stored: stored ? withKnownModelTypes(structuredClone(stored)) : undefined,',
				'stored: stored ? withKnownModelTypes(stored) : undefined, // LOCAL PATCH (muzzpi)',
			],
		],
	},
	{
		id: "native-extension-load",
		what: "startup: load .js extension bundles with Node's ESM loader and type-strip .ts extensions into a cache dir, instead of sending every file through jiti (which stays as the fallback)",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/core/extensions/loader.js",
		stock: "2e70ac3372a837139221b994a99e8430e5ef36efc3dc3b8d21de1fe186bbc461",
		edits: [
			[
				'import { fileURLToPath } from "node:url";',
				'import { fileURLToPath, pathToFileURL } from "node:url"; // LOCAL PATCH (muzzpi)',
			],
			[
				LOADER_ANCHOR,
				LOADER_ANCHOR + "\n" + LOADER_INSERT,
			],
			[
				FIRST_EDIT_FROM,
				FIRST_EDIT_TO,
			],
		],
	},
	{
		id: "skill-frontmatter-cache",
		what: "startup: cache each skill's parsed YAML frontmatter on disk by size+mtime so a new process skips the YAML parser (~5 ms)",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/core/skills.js",
		stock: "42f923888261e538f255f7205d570553054dee0d8fecba6a25b666cf4b5c1e2c",
		edits: [
			[
				"import { existsSync, readdirSync, readFileSync, statSync } from \"fs\";",
				"import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from \"fs\"; // LOCAL PATCH (muzzpi)",
			],
			[
				"function loadSkillFromFile(filePath, source) {",
				String.raw`// LOCAL PATCH (muzzpi): parse each skill's YAML frontmatter once; the parsed value is
// cached per file (size + mtime) in <agent dir>/cache/skills-frontmatter.json so a new
// process skips the YAML parser for unchanged skills. Any cache problem falls back to parsing.
const SKILL_FRONTMATTER_CACHE_VERSION = 1;
let skillFrontmatterCache;
function skillFrontmatterCacheFile() {
    return join(getAgentDir(), "cache", "skills-frontmatter.json");
}
function loadSkillFrontmatterCache() {
    if (skillFrontmatterCache !== undefined)
        return skillFrontmatterCache;
    skillFrontmatterCache = { files: {}, dirty: false };
    try {
        const parsed = JSON.parse(readFileSync(skillFrontmatterCacheFile(), "utf8"));
        if (parsed && parsed.version === SKILL_FRONTMATTER_CACHE_VERSION && parsed.files && typeof parsed.files === "object")
            skillFrontmatterCache = { files: parsed.files, dirty: false };
    }
    catch { }
    return skillFrontmatterCache;
}
function saveSkillFrontmatterCache() {
    const cache = loadSkillFrontmatterCache();
    if (!cache.dirty)
        return;
    try {
        const file = skillFrontmatterCacheFile();
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = file + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify({ version: SKILL_FRONTMATTER_CACHE_VERSION, files: cache.files }), { mode: 0o600 });
        renameSync(tmp, file);
        cache.dirty = false;
    }
    catch { }
}
function loadSkillFromFile(filePath, source) {`,
			],
			[
				String.raw`    let rawContent;
    try {
        rawContent = readFileSync(filePath, "utf-8");
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "failed to read skill file";
        diagnostics.push({ type: "warning", message, path: filePath });
        return { skill: null, diagnostics };
    }
    let frontmatter;
    try {
        ({ frontmatter } = parseFrontmatter(rawContent));
    }
    catch (error) {
        if (isDeclaredSkill) {
            const message = error instanceof Error ? error.message : "failed to parse skill file";
            diagnostics.push({ type: "warning", message, path: filePath });
        }
        return { skill: null, diagnostics };
    }`,
				String.raw`    const cache = loadSkillFrontmatterCache();
    let cacheStats;
    try {
        cacheStats = statSync(filePath);
    }
    catch { }
    const cacheRow = cacheStats ? cache.files[filePath] : undefined;
    let frontmatter;
    if (cacheRow && cacheRow.size === cacheStats.size && cacheRow.mtimeMs === cacheStats.mtimeMs) {
        frontmatter = cacheRow.frontmatter ?? {};
    }
    else {
        let rawContent;
        try {
            rawContent = readFileSync(filePath, "utf-8");
        }
        catch (error) {
            const message = error instanceof Error ? error.message : "failed to read skill file";
            diagnostics.push({ type: "warning", message, path: filePath });
            return { skill: null, diagnostics };
        }
        try {
            ({ frontmatter } = parseFrontmatter(rawContent));
        }
        catch (error) {
            if (cacheStats && cache.files[filePath]) {
                delete cache.files[filePath];
                cache.dirty = true;
            }
            if (isDeclaredSkill) {
                const message = error instanceof Error ? error.message : "failed to parse skill file";
                diagnostics.push({ type: "warning", message, path: filePath });
            }
            return { skill: null, diagnostics };
        }
        if (cacheStats && frontmatter && typeof frontmatter === "object") {
            cache.files[filePath] = { size: cacheStats.size, mtimeMs: cacheStats.mtimeMs, frontmatter };
            cache.dirty = true;
        }
    }`,
			],
			[
				String.raw`export function loadSkillsFromDir(options) {
    const { dir, source } = options;
    return loadSkillsFromDirInternal(dir, source, true);
}`,
				String.raw`export function loadSkillsFromDir(options) {
    const { dir, source } = options;
    const result = loadSkillsFromDirInternal(dir, source, true);
    saveSkillFrontmatterCache();
    return result;
}`,
			],
			[
				String.raw`    return {
        skills: Array.from(skillMap.values()),
        diagnostics: [...allDiagnostics, ...collisionDiagnostics],
    };`,
				String.raw`    saveSkillFrontmatterCache();
    return {
        skills: Array.from(skillMap.values()),
        diagnostics: [...allDiagnostics, ...collisionDiagnostics],
    };`,
			],
		],
	},
	{
		id: "frozen-model-store-read",
		what: "startup: return the (deep-frozen) stored catalog entry from FileModelsStore.read instead of structuredClone-ing it on every start (~5 ms, first clone also pays structuredClone setup)",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/core/models-store.js",
		stock: "acef4e29470ea2ed5adc4f8e8d4981e9214c79ebf4e7eba4ad705ff81da68ed4",
		edits: [
			[
				"export class FileModelsStore {",
				String.raw`// LOCAL PATCH (muzzpi): stored catalog rows are deep-frozen when loaded so read() can share
// them; any accidental mutation throws instead of corrupting the cached catalog.
function deepFreezeModelStoreData(value) {
    if (typeof value !== "object" || value === null || Object.isFrozen(value))
        return value;
    for (const child of Object.values(value))
        deepFreezeModelStoreData(child);
    return Object.freeze(value);
}
export class FileModelsStore {`,
			],
			[
				String.raw`    updateReadState(readState, data, revision) {
        readState.data = data;
        readState.revision = revision;
    }`,
				String.raw`    updateReadState(readState, data, revision) {
        readState.data = deepFreezeModelStoreData(data); // LOCAL PATCH (muzzpi)
        readState.revision = revision;
    }`,
			],
			[
				String.raw`    async read(providerId, options) {
        const entry = (await this.readLatest(this.readState, options))[providerId];
        options?.signal?.throwIfAborted();
        return entry ? structuredClone(entry) : undefined;
    }`,
				String.raw`    async read(providerId, options) {
        // LOCAL PATCH (muzzpi): the stored catalog is frozen in updateReadState; hand out the
        // frozen entry instead of cloning the whole catalog on every startup
        const entry = (await this.readLatest(this.readState, options))[providerId];
        options?.signal?.throwIfAborted();
        return entry;
    }`,
			],
		],
	},
	{
		id: "prompt-frontmatter-cache",
		what: "startup: cache each prompt template's parsed frontmatter+body on disk by size+mtime so a new process skips the YAML parser (and its first-call init) entirely when skills are cached too",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/core/prompt-templates.js",
		stock: "b99a3882ebdefd5b61b7d91a1a77b1a110baf60a8ed204e008e267e604a18b2d",
		edits: [
			[
				"import { existsSync, readdirSync, readFileSync, statSync } from \"fs\";",
				"import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from \"fs\"; // LOCAL PATCH (muzzpi)",
			],
			[
				"import { CONFIG_DIR_NAME } from \"../config.js\";",
				"import { CONFIG_DIR_NAME, getAgentDir } from \"../config.js\"; // LOCAL PATCH (muzzpi)",
			],
			[
				"function loadTemplateFromFile(filePath, sourceInfo) {",
				String.raw`// LOCAL PATCH (muzzpi): cache each prompt template's parsed frontmatter and body per file
// (size + mtime) in <agent dir>/cache/prompt-frontmatter.json, so a new process skips the
// YAML parser for unchanged files. Any cache problem falls back to parsing.
const PROMPT_FRONTMATTER_CACHE_VERSION = 1;
let promptFrontmatterCache;
function promptFrontmatterCacheFile() {
    return join(getAgentDir(), "cache", "prompt-frontmatter.json");
}
function loadPromptFrontmatterCache() {
    if (promptFrontmatterCache !== undefined)
        return promptFrontmatterCache;
    promptFrontmatterCache = { files: {}, dirty: false };
    try {
        const parsed = JSON.parse(readFileSync(promptFrontmatterCacheFile(), "utf8"));
        if (parsed && parsed.version === PROMPT_FRONTMATTER_CACHE_VERSION && parsed.files && typeof parsed.files === "object")
            promptFrontmatterCache = { files: parsed.files, dirty: false };
    }
    catch { }
    return promptFrontmatterCache;
}
function savePromptFrontmatterCache() {
    const cache = loadPromptFrontmatterCache();
    if (!cache.dirty)
        return;
    try {
        const file = promptFrontmatterCacheFile();
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = file + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify({ version: PROMPT_FRONTMATTER_CACHE_VERSION, files: cache.files }), { mode: 0o600 });
        renameSync(tmp, file);
        cache.dirty = false;
    }
    catch { }
}
function loadTemplateFromFile(filePath, sourceInfo) {`,
			],
			[
				String.raw`    const diagnostics = [];
    let rawContent;
    try {
        rawContent = readFileSync(filePath, "utf-8");
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "failed to read prompt template file";
        diagnostics.push({ type: "warning", message, path: filePath });
        return { template: null, diagnostics };
    }
    let frontmatter;
    let body;
    try {
        ({ frontmatter, body } = parseFrontmatter(rawContent));
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "failed to parse prompt template file";
        diagnostics.push({ type: "warning", message, path: filePath });
        return { template: null, diagnostics };
    }`,
				String.raw`    const diagnostics = [];
    const cache = loadPromptFrontmatterCache();
    let cacheStats;
    try {
        cacheStats = statSync(filePath);
    }
    catch { }
    const cacheRow = cacheStats ? cache.files[filePath] : undefined;
    let frontmatter;
    let body;
    if (cacheRow && cacheRow.size === cacheStats.size && cacheRow.mtimeMs === cacheStats.mtimeMs && typeof cacheRow.body === "string") {
        frontmatter = cacheRow.frontmatter ?? {};
        body = cacheRow.body;
    }
    else {
        let rawContent;
        try {
            rawContent = readFileSync(filePath, "utf-8");
        }
        catch (error) {
            const message = error instanceof Error ? error.message : "failed to read prompt template file";
            diagnostics.push({ type: "warning", message, path: filePath });
            return { template: null, diagnostics };
        }
        try {
            ({ frontmatter, body } = parseFrontmatter(rawContent));
        }
        catch (error) {
            if (cacheStats && cache.files[filePath]) {
                delete cache.files[filePath];
                cache.dirty = true;
            }
            const message = error instanceof Error ? error.message : "failed to parse prompt template file";
            diagnostics.push({ type: "warning", message, path: filePath });
            return { template: null, diagnostics };
        }
        if (cacheStats && frontmatter && typeof frontmatter === "object" && typeof body === "string") {
            cache.files[filePath] = { size: cacheStats.size, mtimeMs: cacheStats.mtimeMs, frontmatter, body };
            cache.dirty = true;
        }
    }`,
			],
			[
				String.raw`        catch (error) {
            const message = error instanceof Error ? error.message : "failed to read prompt template path";
            diagnostics.push({ type: "warning", message, path: resolvedPath });
        }
    }
    return { templates, diagnostics };
}`,
				String.raw`        catch (error) {
            const message = error instanceof Error ? error.message : "failed to read prompt template path";
            diagnostics.push({ type: "warning", message, path: resolvedPath });
        }
    }
    savePromptFrontmatterCache();
    return { templates, diagnostics };
}`,
			],
		],
	},
];

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

function packageDir(pkg, name) {
	if (name === PI_PACKAGE) return pkg;
	for (let dir = pkg; dir !== dirname(dir); dir = dirname(dir)) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
	}
	return undefined;
}

const version = (dir) => {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
};

export function patched(patch, stock) {
	let text = stock;
	for (const [from, to] of patch.edits) {
		const at = text.indexOf(from);
		if (at < 0 || text.indexOf(from, at + 1) >= 0) return undefined;
		text = text.slice(0, at) + to + text.slice(at + from.length);
	}
	return text;
}

/** One patch's state in the pi at `pkg`: applied, stock (applicable), or why it cannot be applied. */
export function inspect(patch, pkg) {
	const dir = packageDir(pkg, patch.package);
	if (!dir) return { state: "missing", detail: `${patch.package} not found above ${pkg}` };
	const file = join(dir, patch.file);
	if (!existsSync(file)) return { state: "missing", detail: `${file} not found` };
	for (const [dep, want] of Object.entries(patch.requires ?? {})) {
		const depDir = packageDir(dir, dep);
		const have = depDir && version(depDir);
		if (have !== want) return { state: "drift", file, detail: `needs ${dep} ${want}, found ${have ?? "none"}` };
	}
	const text = readFileSync(file, "utf8");
	const stockCopy = existsSync(`${file}.stock`) ? readFileSync(`${file}.stock`, "utf8") : undefined;
	const stock = sha256(text) === patch.stock ? text : stockCopy !== undefined && sha256(stockCopy) === patch.stock ? stockCopy : undefined;
	if (!stock) return { state: "drift", file, detail: `not the stock file this patch was derived on (sha256 ${patch.stock.slice(0, 12)}…)` };
	const result = patched(patch, stock);
	if (result === undefined) return { state: "drift", file, detail: "an edit does not match the stock file once" };
	if (text === result) return { state: "applied", file };
	if (text === stock) return { state: "stock", file, stock, result };
	// an earlier version of our own edit, over the stock copy kept beside it
	if (stock === stockCopy && text.includes(MARK)) return { state: "stale", file, stock, result };
	return { state: "drift", file, detail: "neither the stock file nor this patch's result" };
}

function apply(pkg) {
	let failed = 0;
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state === "stock" || found.state === "stale") {
			writeFileSync(`${found.file}.stock`, found.stock);
			const tmp = `${found.file}.muzzpi-${process.pid}`;
			writeFileSync(tmp, found.result);
			renameSync(tmp, found.file);
			found.state = "patched";
		}
		if (found.state !== "applied" && found.state !== "patched") failed++;
		console.log(`${found.state.padEnd(8)} ${patch.id}  ${found.file ?? patch.file}${found.detail ? `: ${found.detail}` : ""}`);
	}
	return failed ? 1 : 0;
}

function check(pkg) {
	let failed = 0;
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state !== "applied") failed++;
		console.log(`${found.state === "applied" ? "applied" : "MISSING"}  ${patch.id} (${patch.what})  ${found.file ?? patch.file}${found.detail ? `: ${found.detail}` : ""}`);
	}
	return failed ? 1 : 0;
}

function revert(pkg) {
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state === "applied" && existsSync(`${found.file}.stock`)) {
			copyFileSync(`${found.file}.stock`, found.file);
			console.log(`reverted ${found.file}`);
		}
	}
	return 0;
}

// For update-pi.sh, before installing: the release's own files, and its pi-tui's, fetched with npm pack.
function drift(newPkg) {
	const deps = JSON.parse(readFileSync(join(newPkg, "package.json"), "utf8")).dependencies ?? {};
	const work = mkdtempSync("/tmp/pi-text-drift.");
	let changed = 0;
	try {
		for (const patch of PATCHES) {
			let dir = newPkg;
			if (patch.package !== PI_PACKAGE) {
				const spec = `${patch.package}@${deps[patch.package]}`;
				const out = join(work, patch.package.replace("/", "+"));
				if (!existsSync(out)) {
					const pack = spawnSync("sh", ["-c", `mkdir -p '${out}' && cd '${out}' && npm pack '${spec}' --silent >/dev/null && tar -xzf ./*.tgz`], { encoding: "utf8" });
					if (pack.status !== 0) {
						console.log(`unknown  ${patch.id}  ${patch.package}/${patch.file}: npm pack ${spec} failed`);
						changed++;
						continue;
					}
				}
				dir = join(out, "package");
			}
			const file = join(dir, patch.file);
			const fits = existsSync(file) && sha256(readFileSync(file)) === patch.stock;
			if (!fits) changed++;
			console.log(`${fits ? "fits   " : "DRIFT  "}  ${patch.id}  ${patch.package}/${patch.file}`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	return changed ? 1 : 0;
}

function main(argv) {
	const value = (flag) => {
		const at = argv.indexOf(flag);
		return at >= 0 ? argv[at + 1] : undefined;
	};
	const pkg = value("--pkg") ?? process.env.PI_PKG_DIR;
	if (value("--drift")) return drift(resolve(value("--drift")));
	if (!pkg) {
		console.error("usage: text-patches.mjs --pkg <pi package dir> [--check | --revert]  |  --drift <unpacked pi package dir>");
		return 2;
	}
	const dir = realpathSync(resolve(pkg));
	if (argv.includes("--check")) return check(dir);
	if (argv.includes("--revert")) return revert(dir);
	return apply(dir);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exit(main(process.argv.slice(2)));
}
