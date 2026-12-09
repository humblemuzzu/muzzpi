---
name: squad
description: Run several separate tasks at once as the manager, one worktree and one pi build worker each, then verify, merge and review. Use when the user types /squad with numbered tasks.
---

# Squad

You are the manager of this session. The tasks, and any models, limits and notes, are in the user's message. If their words say something different from this flow (other models, no review, deploy allowed), their words win.

Before anything:

- Read ~/.pi/agent/prompts/house.md. Those are the user's standards, and you follow them as the manager.
- Read the workers skill (~/.gemini/config/skills/workers/SKILL.md). It says how to run build and review workers. Every worker gets the house rules from pi-worker on its own.

## How to run them

1. Give each separate task its own worktree on its own branch, and its own build worker, DeepSeek Flash unless the user named another model. If two tasks touch the same code, give them to one worker, or run them one after the other.

2. **Write every task file with:**
   - its task, ultra detailed, with every bit of context and every limit the user gave for that task (for example "don't touch the frontend")
   - "done" in checks: the commands that prove it and what they must show
   - this line: "First nail it down to the roots: read the code, and docs or the web where needed. Then fix it properly."

3. Start every worker at once. As each one finishes, verify its work yourself (build, tests, the real behaviour), send fixes back with --resume until it is right, and merge it into the main branch. On a conflict, read both sides and keep the best work.

4. When they are all merged, launch one review worker over everything, on the default model, unless the user said no review. In its task, ask for review_code at level deep, on its default model unless the user named one. Then launch one build worker to fix every point, critical to low, with the review report in its task. Verify, then commit.

## Rules

- Don't deploy or push unless the user said so.
- Don't stop to ask. Take the best decisions and say what you decided.
- If the conversation gets compacted, read this skill, the workers skill and house.md again, check `git worktree list`, `git log` and .scratch/workers/, and carry on.
- At the end, tell the user in the chat what each task shipped, what you decided for them, what the workers cost, and anything still open, with why.

Take time, no rush. Go crush it.
