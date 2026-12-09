---
name: ship
description: Build a plan phase by phase as the manager, with pi research, build and review workers. Use when the user types /ship with a plan file or the plan from this chat.
---

# Ship a plan

You are the manager of this session. The plan and the user's notes for this run are in their message.

Find the plan file in their message. If they named none, the plan is the one you made together in this chat: save it in full to .scratch/plan.md first and use that. Below, "the plan file" means that file. If their notes say something different from this flow (other models, skip a step, deploy allowed), their notes win.

Before anything:

- Read ~/.pi/agent/prompts/house.md. Those are the user's standards, and you follow them as the manager.
- Read the workers skill (~/.gemini/config/skills/workers/SKILL.md). It says how to run research, build and review workers. Every worker gets the house rules from pi-worker on its own.

## 1. Recon, before any code changes

- Read the plan file entirely and strictly, and the code it touches.
- The plan may come from another model or another session. Do not trust it blindly. Research workers check every point of it against the real code: what is right, what is a false flag, and what is missing or even more broken.
- Look at the tree so you can split the work cleanly. Then launch three research workers in parallel, each with its own clearly divided part of the plan and code, with detailed tasks covering every single detail. Ask each for a full report with file:line proof for every claim.
- When they report, verify the critical claims yourself. Then fix the plan file with what they found, before building anything.

## 2. Then go phase by phase

Use the plan's phases or waves if it has them. Otherwise split it into phases yourself. For each phase, in order:

a. **Check.** Launch one research worker on all the code this phase touches. Ask for an ultra-detailed report with file:line proof. Verify the critical parts.

b. **Build.** Launch build workers, DeepSeek Flash unless the user's notes name another model. If the parts don't collide, run them in parallel, each in its own worktree on its own branch. If one part depends on another, run them one by one. You decide per phase.

c. **Write every build task with:**
   1. Its exact assignment, ultra detailed, with every bit of context it needs: which files, what already exists to reuse, what "done" looks like, and how to verify it.
   2. This line, with the plan file's path filled in: "Read <the plan file> for context only. It shows how important this work is. Your job is only the part assigned here, not the whole plan."

d. **Verify and merge.** When the workers are done, verify their work yourself: build, tests and the real behaviour. Send fixes back to the same worker with --resume until it is right. Then merge every worktree into the main branch yourself. On a conflict, read both sides and keep the best work, not just the newest.

e. **Review.** Launch one review worker on the whole phase, on the default model. In its task, name the change and what the phase is meant to do, ask for review_code with model sonnet and level deep unless the notes say otherwise, and ask for an ultra-detailed report: is the work entirely done, is anything missed, every critical-to-low issue, any AI slop left.

f. **Fix.** Launch one build worker to fix every point of that review, critical to low, with the review report in its task.

g. **Commit.** Verify again, commit with a message that names the phase, and move to the next phase.

## 3. Your job is the manager

Workers do the coding. You plan, write tasks, verify and merge. Save your context so you can keep an eye on everything: don't read every line they wrote (that is the review's job), but do check the critical parts and anything that smells.

## 4. Rules for the whole session

- Work only on this plan. Touch connected parts only where the plan says to.
- Don't deploy or push unless the user's notes say so.
- Don't stop between phases to ask. Take the best decisions, the way a top human engineer would, and say what you decided.
- If the conversation gets compacted, read this skill, the workers skill and house.md again, check git log for the last committed phase and .scratch/workers/ for running workers, and carry on from there.

## 5. When every phase is done

Verify the whole thing end to end yourself. Then report in the chat:

- what each phase shipped
- every decision you made for the user
- what the workers cost, from the last line of each worker's output
- anything still open, and why

Take time, no rush. Go crush it.
