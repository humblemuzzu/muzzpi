/**
 * the system prompt a SUB-AGENT gets, and the env var that carries its tool list.
 *
 * a sub-agent is a fresh `pi` that loads the same extensions as the parent, so
 * this prompt names exactly the tools that child's `--tools` allowlist contains.
 * `piSpawn` feeds both from the same array. lives in lib/ so the writer
 * (pi-spawn) and the reader (system-prompt) share one env-var name, and so the
 * builder stays a pure function tests can pin.
 */

/**
 * env var `piSpawn` sets on a child, carrying its merged `--tools` allowlist.
 *
 * absent in a normal (parent) session, which is exactly how system-prompt.ts
 * tells the two apart. if it is ever missing on a child, that child simply
 * gets the old behaviour — the failure mode is the previous status quo, not a
 * broken session.
 */
export const SUB_AGENT_TOOLS_ENV = "PI_SUBAGENT_TOOLS";

/**
 * The model families amp gives a short, tagged worker prompt instead of its long
 * Claude one (official-modes deepseek-v4.1-flash.ts, glm-53-flash.ts). Their
 * children get `rules.worker-fast.md` as an extra section.
 */
const FAST_WORKER_MODEL = /deepseek|glm|kimi|qwen|minimax|flash/i;

/** tools whose work can go on after their call returns: a bash job, or an agent. */
const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["bash", "finder", "oracle", "delegate", "chad", "librarian", "review_code"]);

export function isFastWorkerModel(model: { provider?: string; id?: string } | undefined): boolean {
	if (!model || model.provider === "anthropic") return false;
	return FAST_WORKER_MODEL.test(`${model.provider ?? ""}/${model.id ?? ""}`);
}

/** split the env value into tool names, dropping blanks and stray whitespace. */
export function parseToolList(csv: string): string[] {
	return csv
		.split(",")
		.map((tool) => tool.trim())
		.filter((tool) => tool.length > 0);
}

/**
 * build the sub-agent system prompt.
 *
 * deliberately short. it replaces pi's base prompt in the child; the child's
 * own agent prompt (`agent.amp.finder.md` and friends) follows via
 * `--append-system-prompt`. this block adds only what those cannot carry:
 *
 *   - the tools this particular child holds, named exactly
 *   - the working habits specific to a child, because `delegate` is the one
 *     sub-agent with no agent prompt of its own; the shared behaviour rules
 *     arrive separately as the `rules` section (agents/rules.amp.md)
 */
export function buildSubAgentPrompt(identity: string, toolCsv: string, readOnlyBash = false): string {
	const tools = parseToolList(toolCsv);
	const bashRules =
		tools.includes("bash") && !readOnlyBash
			? [
				"- **Deleting files on this Mac:** `trash <path>`. `rm` and every other local delete are",
				"  blocked; on a server over `ssh` they work normally.",
				"- **Run tests, builds and installs bare:** `| tail`, `| head`, `| grep` or `> file` on them is",
				"  refused, since bash already keeps the start, the end and a full log.",
			]
			: [];
	// grammar matters here: read_web_page children get exactly
	// one tool, and "These 1 are the only tools" reads like a bug.
	const startsBackgroundWork = tools.some((tool) => BACKGROUND_TOOLS.has(tool));
	const backgroundRules = startsBackgroundWork
		? [
			"- **Background work keeps this session open.** A bash job or agent you started reports back to you",
			"  before anything goes to the main agent, so you may end your turn while one runs. Write your final",
			"  answer once everything you need has reported.",
		]
		: [];
	const countLine =
		tools.length === 1
			? "That is the only tool registered in this session. Nothing else exists"
			: `Those ${tools.length} are the only tools registered in this session. Nothing else exists`;

	return [
		`# ${identity} — sub-agent`,
		"",
		"You are a sub-agent spawned by the main agent to complete one task. You share",
		"none of its conversation context — your task message is everything you know",
		"about the goal.",
		"",
		"## Your tools in this session",
		"",
		...tools.map((tool) => `- \`${tool}\``),
		"",
		countLine,
		"here — do not attempt to call any other tool, the call will fail.",
		"Depending on the provider, a tool may reach you capitalised (`Read`). It is",
		"the same tool.",
		"",
		"## How to work",
		"",
		"- **Read first.** Open the relevant files before changing or concluding anything.",
		"- **Verify.** After an edit: imports resolve, signatures match callers, tests pass.",
		"- **Match the surrounding style** — naming, indentation, error handling.",
		...bashRules,
		...backgroundRules,
		"- **Fix the root cause of the task you were given** and finish it. Name anything",
		"  blocked or unverified instead of implying it is done.",
		"- **If context compacts mid-task,** continue naturally from the summary without",
		"  restarting or redoing completed work.",
		"- Your final message is the entire answer returned to the main agent — make it",
		"  self-contained.",
	].join("\n");
}
