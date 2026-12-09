---
name: recon
description: Research a question or a plan with pi research workers and come back with the truth and a plan, changing nothing. Use when the user types /recon.
---

# Recon

The user's message says what to look into. Don't change any code and don't start the work: this is research only. If their words ask for other models or a different number of workers, their words win.

Read the workers skill (~/.gemini/config/skills/workers/SKILL.md) for how to run research workers. They get the user's HOW TO RESEARCH rules from pi-worker on their own.

1. Read every file the user named, entirely and strictly, and the code it touches.

2. Look at the tree so you can split the work cleanly. Then launch three research workers in parallel, each with its own clearly divided part, with detailed tasks covering every single detail. Ask each for a full report with file:line proof for every claim. Use more or fewer workers if the size calls for it.

3. Verify the critical claims yourself.

4. Come back in the chat, in simple English, with:
   - what is true now, with proof
   - what is broken or AI slop, and why
   - the full plan, start to end, in phases, with what each phase does and how you will know it is done
   - the decisions the user needs to make, each explained simply, with your pick and why

Be ridiculously ambitious and honest. Take time, no rush.
