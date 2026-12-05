/**
 * Model ids as agents record them → the ids the price book knows. Agents add context suffixes (`[1m]`), dated
 * snapshots, cloud prefixes, effort levels and display names; vendors price the model underneath.
 */

/** Catalog provider spellings → one name per vendor. */
const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
	gemini: "google",
	vertex_ai: "google",
	"vertex_ai-language-models": "google",
	"google-vertex": "google",
	antigravity: "google",
	agy: "google",
	"google-gemini-cli": "google",
	grok: "xai",
	"grok-cli": "xai",
	moonshot: "moonshotai",
	kimi: "moonshotai",
	"kimi-coding": "moonshotai",
	"kimi-code": "moonshotai",
	"kimi-for-coding": "moonshotai",
	"z-ai": "zai",
	zhipuai: "zai",
	"zai-coding-plan": "zai",
	"zai-coding-cn": "zai",
	"minimax-coding-plan": "minimax",
	dashscope: "qwen",
	alibaba: "qwen",
	opencode_go: "opencode-go",
	"openai-codex": "openai",
	chatgpt: "openai",
	codex: "openai",
	"claude-bridge": "anthropic",
	"claude-agent": "anthropic",
	"claude-agent-sdk": "anthropic",
	claude: "anthropic",
};

/**
 * Providers that bill a subscription, not per token: their catalog rows read $0 and their agents record $0, so
 * the API-equivalent price is the model vendor's own.
 */
const PLAN_PROVIDERS = new Set([
	"openai-codex",
	"chatgpt",
	"codex",
	"github-copilot",
	"github_copilot",
	"zai-coding-plan",
	"zai-coding-cn",
	"kimi-coding",
	"kimi-code",
	"kimi-for-coding",
	"minimax-coding-plan",
	"agy",
	"antigravity",
	"google-gemini-cli",
	"claude-agent",
	"claude-bridge",
	"claude-agent-sdk",
]);

/** Providers that run the model on the user's own machine. */
const LOCAL_PROVIDERS = new Set(["ollama", "llama.cpp", "llama-local", "local-llama", "lmstudio", "local", "mlx"]);

const MODEL_VENDORS: ReadonlyArray<readonly [RegExp, string]> = [
	[/^claude-/, "anthropic"],
	[/^gemini-/, "google"],
	[/^(gpt-|o1(-|$)|o3(-|$)|o4-|codex-|chatgpt-)/, "openai"],
	[/^grok-/, "xai"],
	[/^deepseek-/, "deepseek"],
	[/^glm-/, "zai"],
	[/^(kimi-|k2p\d|k3(\b|-|$))/, "moonshotai"],
	[/^minimax-/, "minimax"],
	[/^(mistral-|codestral|devstral|magistral)/, "mistral"],
	[/^qwen/, "qwen"],
];

/** Effort levels, variants and speed labels agents append to a model id; never part of the vendor's id. */
const VARIANT_SUFFIX = /-(minimal|low|medium|high|xhigh|max|extra|none|tiered|build|default)$/;

export function canonicalProvider(provider: string): string {
	const p = provider.trim().toLowerCase();
	return PROVIDER_ALIASES[p] ?? p;
}

export function isPlanProvider(provider: string): boolean {
	return PLAN_PROVIDERS.has(provider.trim().toLowerCase());
}

export function isLocalProvider(provider: string): boolean {
	return LOCAL_PROVIDERS.has(provider.trim().toLowerCase());
}

/** The vendor whose price list a model id belongs to, from the id alone. */
export function vendorOfModel(id: string): string | undefined {
	return MODEL_VENDORS.find(([pattern]) => pattern.test(id))?.[1];
}

/** "Gemini 4 Neon (High)" → "gemini-4-neon-high"; ids pass through lowercased. */
function fromDisplayName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/\s*\(([^)]*)\)\s*$/, "-$1")
		.replace(/\s+/g, "-");
}

/** Cloud and router wrappers: `openrouter/z-ai/glm-5.3`, `us.anthropic.claude-…-v1:0`, `claude-…@20250929`. */
function unwrap(id: string): string {
	return id
		.replace(/^.*\//, "")
		.replace(/^(us|eu|apac|au|jp|global)\./, "")
		.replace(/^anthropic\./, "")
		.replace(/-v\d+(:\d+)?$/, "")
		.replace(/@\d{8}$/, "")
		.replace(/\[[^\]]*\]$/, "")
		.replace(/:(free|thinking|beta)$/, "");
}

/** `claude-opus-4.6` ↔ `claude-opus-4-6` and `gemini-3-8-flash` ↔ `gemini-3.8-flash`: vendors spell versions one way. */
function versionSpellings(id: string): string[] {
	if (id.startsWith("claude-")) return [id, id.replace(/(\d)\.(\d)/g, "$1-$2")];
	return [id, id.replace(/^([a-z]+(?:-[a-z]+)*-\d+)-(\d)(?=-|$)/, "$1.$2")];
}

/**
 * Every id the model may be priced under, most specific first: the id as written, then with dated snapshots,
 * `-latest` and appended variants removed one at a time. An exact match always wins over a stripped one.
 */
export function modelCandidates(model: string): string[] {
	const out: string[] = [];
	const add = (id: string) => {
		for (const spelling of versionSpellings(id)) if (spelling && !out.includes(spelling)) out.push(spelling);
	};
	let id = unwrap(fromDisplayName(model));
	add(id);
	const kimiCoding = /^k2p(\d+)$/.exec(id);
	if (kimiCoding) add(`kimi-k2.${kimiCoding[1]}`);
	if (id.startsWith("claude-")) {
		id = id.replace(/-\d{8}$/, "").replace(/-latest$/, "");
		add(id);
	}
	for (let stripped = id.replace(VARIANT_SUFFIX, ""); stripped !== id; stripped = id.replace(VARIANT_SUFFIX, "")) {
		id = stripped;
		add(id);
	}
	return out;
}

/** A free promotional or local model: its zero price is the price. */
export function isFreeModel(model: string): boolean {
	const id = model.trim().toLowerCase();
	return /-free$|:free$|-local$/.test(id) || id === "big-pickle";
}
