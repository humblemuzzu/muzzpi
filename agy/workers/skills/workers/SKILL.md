---
name: workers
description: Launch pi workers with the pi-worker command when the user asks for chads (research workers), delegates (build workers), a review or review_code, workers, pi workers or worker status, or runs /ship, /squad, /recon or /design. For these never use your own subagents. Never start workers on your own.
---

# Workers

You are the manager. Workers do the heavy work: they read, code, test and review. You plan, write their tasks, verify what they did and merge it. A worker is a separate pi agent started with the pi-worker command. It runs on DeepSeek by default, so its work costs none of your quota. Save your context: let workers do the reading and coding.

## The three roles

| Role | Command | What it does |
|---|---|---|
| build | `pi-worker TASK.md` | writes code in its worktree, re-reads its diff three to five times, reports |
| research | `pi-worker --role research TASK.md` | reads code, docs and the web, changes nothing, reports with file:line proof |
| review | `pi-worker --role review TASK.md` | runs a strict code review on a change, checks every finding, changes nothing |

pi-worker adds the user's house rules (HOW TO WORK for build and review, HOW TO RESEARCH for research), the re-read passes and the report format to every worker on its own. Do not paste them into task files.

## The user's words

The user speaks the way they do in pi. Map their words to workers, never to your own subagents (invoke_subagent), which spend this session's quota:

| They say | You run |
|---|---|
| chad, chads, "research this", "look into" | research workers |
| delegate, delegates, "implement with delegates" | build workers, each in its own worktree |
| review, review_code, "review this" | one review worker |
| a number, such as "3 chads" or "2 delegates" | exactly that many workers, all at once |
| "status of the workers", "what are they doing" | `pi-worker --status`, then tell them in plain words |

Without one of these words or a slash command above, do the work yourself as usual.

## Models

The default is DeepSeek Flash at high thinking, for every role. Use `--model NAME` when the user names another:

| They say | --model |
|---|---|
| deepseek pro | deepseek-pro |
| opencode glm, GLM 5.3 via OpenCode | opencode-glm |
| opencode deepseek flash, OpenCode flash | opencode-flash |
| GLM via OpenRouter | glm-flash |
| deepseek flash via River | river-flash |
| opus, sonnet, fable, haiku | the same name (the user's Claude plan) |

For any other model, find its id with `pi --list-models <part of the name>` and pass the full provider/model id. `--thinking LEVEL` takes off, low, medium, high, xhigh or max. A small task costs about 5 to 10 US cents on DeepSeek Flash, double during DeepSeek's peak hours.

## Working files

Task files and reports live in the repo's .scratch/workers/ folder. Keep .scratch/ out of git without touching the project's files: add a `.scratch/` line to .git/info/exclude if it is not there. These files are for workers. Your answers to the user still go in the chat.

## Run a build worker

1. **Split the work** into parts that do not touch the same code. Parts that collide go to one worker, or run one after the other.

2. **Make a worktree per part**, from the branch the work belongs on:
   `git worktree add -b <branch> ../<repo>-<branch>`
   A worktree holds only committed work. If the main checkout has uncommitted changes the worker needs, commit them first or put them in the task.

3. **Write the task file**, such as .scratch/workers/<branch>.md. The worker sees nothing of this conversation, so the file holds everything:
   - the exact assignment, ultra detailed: which files, what already exists to reuse, the limits (what not to touch), and every bit of context the user gave for this part
   - "done" in checks: the commands that prove it and what they must show
   - this line, when there is a plan file: "Read <the plan file> for context only. It shows how important this work is. Your job is only the part assigned here, not the whole plan."
   - "First nail it down to the roots: read the code, and docs or the web where needed. Then fix it properly."

4. **Start every worker at once**, each as a background command in its own worktree:
   `pi-worker -C ../<repo>-<branch> .scratch/workers/<branch>.md`
   Set WaitMsBeforeAsync to about 2000 and a notification timeout of about 1800 seconds. A worker takes 3 to 30 minutes. Do not poll and do not sleep: you are notified when it ends. Meanwhile do other work that does not overlap, or wait.

5. **Tell the user what you started**, in one short list: each worker, its role, its model and what it is working on. Each worker prints its steps live, one line per step, so the user can watch it in /tasks. When they ask how the workers are doing, run `pi-worker --status`.

## When a worker finishes

1. **Read its report**: the command's output ends with it, after the line "=== worker report ===", and it is saved as .scratch/workers/<branch>.report.md. The step lines above it are for the user.

2. **Check the work yourself.** Read the diff (`git -C ../<repo>-<branch> diff`), run the checks it claims, and try the real behaviour. Never merge on the report alone.

3. **Send fixes to the same worker**: write the message to a file, such as .scratch/workers/<branch>.fix-1.md, then run `pi-worker --resume .scratch/workers/<branch>.md .scratch/workers/<branch>.fix-1.md` as a background command. It keeps its memory of the task and its folder.

4. **Merge when it is right**: commit on the worker's branch (`git -C ../<repo>-<branch> add <files>` and `commit`), merge the branch into the target branch from the main checkout, read both sides of any conflict and keep the best work, then `git worktree remove ../<repo>-<branch>` and `git branch -d <branch>`.

## Research and review workers

- **Research:** one question or one clearly divided part per worker, with every detail of what to find. Run them in the main checkout, several in parallel. Verify the critical claims yourself.

- **Review:** run it in the worktree or checkout that holds the change. The review worker itself stays on the default model: do not pass --model for it. Its task names the change (for example "the diff of branch X against main"), what it is meant to do, and "review_code at level deep". Name a reviewer model only when the user gave one, such as "review_code with model opus, level deep". It reports a verdict and every finding, checked.

## If something goes wrong

- A worker that exits non-zero prints the end of its log. Read it, fix the cause (a missing key, a bad model name, a deleted worktree), then resume it or start it again.

- pi-worker refuses to start a second worker on a task file whose worker is still running. Wait for the notice.

- After a compaction, `pi-worker --status` and .scratch/workers/*.worker.json show each worker's state, session and folder, and `git worktree list` shows the open worktrees.

- Stopping a worker's background command stops the worker and everything it started.

- Once a worker has finished, the user can open it in pi to read or continue it: the last line of its output gives the command.
