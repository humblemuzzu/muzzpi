import * as fs from "node:fs";
import * as path from "node:path";

export const SUBDIR_RULE_MAX_BYTES = 16_384;
const CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;
const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find"]);

const claimedBySession = new Map<string, Set<string>>();

function claimedSet(sessionId: string): Set<string> {
	let set = claimedBySession.get(sessionId);
	if (!set) {
		set = new Set<string>();
		claimedBySession.set(sessionId, set);
	}
	return set;
}

export function resetSubdirRules(sessionId?: string): void {
	if (sessionId) claimedBySession.delete(sessionId);
	else claimedBySession.clear();
}

export function extractMarkdownOutline(content: string): Array<{ line: number; endLine: number; heading: string }> {
	const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
	const hits: Array<{ line: number; heading: string }> = [];
	let start = 0;
	if (lines[0]?.trim() === "---") {
		for (let i = 1; i < lines.length; i++) {
			if (lines[i]!.trim() === "---") {
				start = i + 1;
				break;
			}
		}
	}
	let inFence = false;
	for (let i = start; i < lines.length; i++) {
		const trimmed = lines[i]!.trim();
		if (trimmed.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		if (/^#{1,3}\s+\S/.test(trimmed)) {
			hits.push({ line: i + 1, heading: trimmed });
		}
	}
	return hits.map((h, idx) => ({
		line: h.line,
		endLine: idx + 1 < hits.length ? hits[idx + 1]!.line - 1 : lines.length,
		heading: h.heading,
	}));
}

export function formatCappedRule(filePath: string, content: string, maxBytes = SUBDIR_RULE_MAX_BYTES): string {
	const clean = content.replace(/^\uFEFF/, "").trimEnd();
	const bytes = Buffer.byteLength(clean, "utf8");
	if (bytes <= maxBytes) {
		return `<subdirectory_instructions path="${filePath}">\n${clean}\n</subdirectory_instructions>`;
	}
	const lines = clean.split("\n");
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const add = Buffer.byteLength(line, "utf8") + 1;
		if (kept.length > 0 && used + add > maxBytes) break;
		kept.push(line);
		used += add;
	}
	const cutoffLine = kept.length;
	const omittedHeadings = extractMarkdownOutline(clean).filter((h) => h.line > cutoffLine);
	const indexLines = omittedHeadings.map((h) => `- L${h.line}-L${h.endLine}: ${h.heading}`);
	const tailNote = [
		`[Subdirectory rule truncated to ${maxBytes} bytes (${bytes} bytes total; shown L1-L${cutoffLine} of ${lines.length}).`,
		...(indexLines.length > 0
			? [`Omitted sections in ${filePath}:`, ...indexLines, "Use read with read_range on any section relevant to your task.]"]
			: [`Use read with read_range starting at L${cutoffLine + 1} in ${filePath} if you need the rest.]`]),
	].join("\n");
	return `<subdirectory_instructions path="${filePath}">\n${kept.join("\n")}\n\n${tailNote}\n</subdirectory_instructions>`;
}

function globToRegExp(glob: string): RegExp {
	let re = "^";
	let i = 0;
	while (i < glob.length) {
		const ch = glob[i]!;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				if (glob[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 3;
				} else {
					re += ".*";
					i += 2;
				}
			} else {
				re += "[^/]*";
				i++;
			}
		} else if (ch === "?") {
			re += "[^/]";
			i++;
		} else {
			re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
			i++;
		}
	}
	return new RegExp(`${re}$`);
}

function parseFrontmatterPaths(raw: string): { paths: string[]; body: string } | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw.replace(/^\uFEFF/, ""));
	if (!match) return undefined;
	const fm = match[1]!;
	const body = match[2]!.trim();
	const lines = fm.split(/\r?\n/);
	const paths: string[] = [];
	let collecting = false;
	for (const line of lines) {
		const inline = /^paths:\s*(.+)$/.exec(line.trim());
		if (inline) {
			const val = inline[1]!.trim();
			if (val.startsWith("[") && val.endsWith("]")) {
				for (const part of val.slice(1, -1).split(",")) {
					const cleaned = part.trim().replace(/^["']|["']$/g, "");
					if (cleaned) paths.push(cleaned);
				}
				collecting = false;
			} else if (val) {
				paths.push(val.replace(/^["']|["']$/g, ""));
				collecting = false;
			} else {
				collecting = true;
			}
			continue;
		}
		if (/^paths:\s*$/.test(line.trim())) {
			collecting = true;
			continue;
		}
		if (collecting) {
			const item = /^\s*-\s+(.+)$/.exec(line);
			if (item) paths.push(item[1]!.trim().replace(/^["']|["']$/g, ""));
			else if (/^\S/.test(line)) collecting = false;
		}
	}
	return paths.length > 0 ? { paths, body } : undefined;
}

function extractTargetPaths(toolName: string, input: unknown): string[] {
	if (!PATH_TOOLS.has(toolName) || !input || typeof input !== "object") return [];
	const obj = input as Record<string, unknown>;
	const out: string[] = [];
	if (typeof obj.path === "string" && obj.path.trim()) out.push(obj.path.trim());
	if (Array.isArray(obj.paths)) {
		for (const p of obj.paths) if (typeof p === "string" && p.trim()) out.push(p.trim());
	}
	return out;
}

/**
 * Discover and claim subdirectory AGENTS.md/CLAUDE.md files (strictly below cwd — never root)
 * and path-scoped .agents/rules/*.md or .claude/rules/*.md files matching the touched path.
 */
export function discoverSubdirRules(
	sessionId: string,
	cwd: string,
	toolName: string,
	input: unknown,
	maxBytes = SUBDIR_RULE_MAX_BYTES,
): string | undefined {
	const rawPaths = extractTargetPaths(toolName, input);
	if (rawPaths.length === 0) return undefined;

	let realCwd: string;
	try {
		realCwd = fs.realpathSync(cwd);
	} catch {
		realCwd = path.resolve(cwd);
	}
	const claimed = claimedSet(sessionId);
	const blocks: string[] = [];

	const expandedPaths: string[] = [];
	for (const rawPath of rawPaths) {
		const single = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(realCwd, rawPath);
		if (!fs.existsSync(single) && rawPath.includes(" ")) {
			const parts = rawPath.split(/\s+/).filter(Boolean);
			if (parts.length > 1 && parts.every((p) => fs.existsSync(path.isAbsolute(p) ? p : path.resolve(realCwd, p)))) {
				expandedPaths.push(...parts);
				continue;
			}
		}
		expandedPaths.push(rawPath);
	}

	for (const rawPath of expandedPaths) {
		const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(realCwd, rawPath);
		let resolved = abs;
		try {
			resolved = fs.realpathSync(abs);
		} catch {}
		const rel = path.relative(realCwd, resolved);
		if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) continue;

		// Walk upward from touched directory to cwd (exclusive of cwd so root AGENTS.md is never touched).
		let startDir = resolved;
		try {
			if (!fs.statSync(resolved).isDirectory()) startDir = path.dirname(resolved);
		} catch {
			startDir = path.dirname(resolved);
		}

		const dirs: string[] = [];
		let cur = startDir;
		while (cur !== realCwd && cur.startsWith(`${realCwd}${path.sep}`)) {
			dirs.push(cur);
			const parent = path.dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
		dirs.reverse();

		for (const dir of dirs) {
			const dirKey = `dir:${dir}`;
			if (claimed.has(dirKey)) continue;
			claimed.add(dirKey);
			for (const name of CANDIDATES) {
				const candidate = path.join(dir, name);
				try {
					if (fs.statSync(candidate).isFile()) {
						let realCandidate = candidate;
						try {
							realCandidate = fs.realpathSync(candidate);
						} catch {}
						if (realCandidate !== resolved) {
							const text = fs.readFileSync(candidate, "utf8");
							if (text.trim()) blocks.push(formatCappedRule(candidate, text, maxBytes));
						}
						break;
					}
				} catch {}
			}
		}

		// Check path-scoped rules under <cwd>/.agents/rules/*.md and <cwd>/.claude/rules/*.md
		const relPosix = rel.replace(/\\/g, "/");
		for (const rulesDir of [path.join(realCwd, ".agents", "rules"), path.join(realCwd, ".claude", "rules")]) {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(rulesDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const ent of entries) {
				if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
				const ruleFile = path.join(rulesDir, ent.name);
				const fileKey = `rule:${ruleFile}`;
				if (claimed.has(fileKey)) continue;
				let text: string;
				try {
					text = fs.readFileSync(ruleFile, "utf8");
				} catch {
					continue;
				}
				const parsed = parseFrontmatterPaths(text);
				if (!parsed) continue;
				if (parsed.paths.some((pattern) => globToRegExp(pattern).test(relPosix))) {
					claimed.add(fileKey);
					if (parsed.body) blocks.push(formatCappedRule(ruleFile, parsed.body, maxBytes));
				}
			}
		}
	}

	return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}
