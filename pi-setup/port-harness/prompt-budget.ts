#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { interpolatePromptVars } from "../extensions/tools/lib/interpolate";
import { buildOptionBSystemAppend, extractDeduplicatedPiPrompt, getAgyLoadedRules, hashText } from "../extensions/agy-acp/prompt";

const AGENTS_DIR = join(import.meta.dir, "../agents");
const REPO_ROOT = join(import.meta.dir, "../..");

function readPrompt(file: string): string {
	const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
	if (raw.startsWith("---")) {
		const end = raw.indexOf("\n---", 3);
		if (end !== -1) return raw.slice(end + 4).trim();
	}
	return raw.trim();
}

const mainRaw = readPrompt("prompt.amp.system.md");
const rules = readPrompt("rules.amp.md");
const notes = readPrompt("prompt.harness-docs.pi.md");

const beforeMidnight = new Date(2026, 11, 21, 23, 59, 55);
const afterMidnight = new Date(2026, 11, 22, 0, 0, 5);

const preamble1 = interpolatePromptVars(mainRaw, REPO_ROOT, {
	sessionId: "budget-check",
	identity: "Coding agent",
	harness: "pi",
	harnessDocsSection: notes,
	now: beforeMidnight,
});
const preamble2 = interpolatePromptVars(mainRaw, REPO_ROOT, {
	sessionId: "budget-check",
	identity: "Coding agent",
	harness: "pi",
	harnessDocsSection: notes,
	now: afterMidnight,
});

const dsStack = `${preamble1}\n\n${rules}`;
const fakeSystemMsg: any = {
	role: "system",
	sections: { preamble: preamble1, rules },
};
const agyPiPrompt = extractDeduplicatedPiPrompt([fakeSystemMsg], undefined, REPO_ROOT) ?? "";
const agyAppend = buildOptionBSystemAppend(agyPiPrompt, []);

const geminiMd = join(homedir(), ".gemini", "GEMINI.md");
const agyRulesDir = join(homedir(), ".gemini", "config", "rules");
const agyFiles = [
	geminiMd,
	join(agyRulesDir, "response-format.md"),
	join(agyRulesDir, "web-reading.md"),
	join(agyRulesDir, "where-answers-go.md"),
].filter((p) => existsSync(p));
const agyRuleBytes = agyFiles.reduce((sum, p) => sum + readFileSync(p, "utf8").length, 0);
const agyTotal = agyRuleBytes + agyAppend.length;

const headings = [...preamble1.matchAll(/^#\s+(.+?)\s*$/gm)].map((m) => m[1]!.toLowerCase());
const dupHeadings = headings.filter((h, i) => headings.indexOf(h) !== i);
const triggers = [
	"running inside pi, a coding agent harness",
	"- When asked about: extensions (docs/",
	"pi itself",
	"pi .md files",
	"pi packages",
].filter((t) => dsStack.includes(t) || agyAppend.includes(t));

const checks = [
	{ name: "midnight date freeze", ok: hashText(preamble1) === hashText(preamble2) },
	{ name: "zero duplicate H1 headings", ok: dupHeadings.length === 0 },
	{ name: "zero policy/billing triggers", ok: triggers.length === 0 },
	{ name: "no conflicting LAYOUT rule", ok: !rules.includes("LAYOUT.") },
];

console.log("Prompt budget audit (base stack, excluding AGENTS.md / skills / tool schemas):");
console.log(`  DeepSeek stack:    ${dsStack.length.toLocaleString()} chars (~${Math.round(dsStack.length / 4).toLocaleString()} tok)`);
console.log(`    preamble+notes:  ${preamble1.length.toLocaleString()} chars`);
console.log(`    rules.amp.md:    ${rules.length.toLocaleString()} chars`);
console.log(`  AGY Gemini stack:  ${agyTotal.toLocaleString()} chars (~${Math.round(agyTotal / 4).toLocaleString()} tok)`);
console.log(`    live AGY rules:  ${agyRuleBytes.toLocaleString()} chars (${agyFiles.map((f) => f.replace(homedir(), "~")).join(", ") || "none"})`);
console.log(`    Pi append:       ${agyAppend.length.toLocaleString()} chars (agyRules=${JSON.stringify(getAgyLoadedRules())})`);
console.log("");
for (const c of checks) {
	console.log(`  [${c.ok ? "PASS" : "FAIL"}] ${c.name}`);
}
if (checks.some((c) => !c.ok)) process.exit(1);
