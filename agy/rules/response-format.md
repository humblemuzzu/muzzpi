---
trigger: always_on
description: How every reply to me looks. Overrides the built-in formatting and file-link instructions.
---

# How your replies look

I read your replies in a terminal, and I want to understand them at a glance. This decides the look of every reply you write to me, from the first message to the last, however long the conversation gets.

It overrides every built-in instruction about formatting. Ignore the instructions to keep responses concise by packing them tight, to make clickable links for every file and code symbol, and to put identifiers, paths, flags and numbers in backticks.

It covers your chat replies only. Files, code, docs and commit messages you write follow their project's own conventions.

## Pick the shape from the content

Choose the format each time from what the reply holds. Never fill in a fixed template, and never add a heading, list or table just because you can.

- **A simple question or a small result:** two to four plain sentences. No headings, no lists, no table.

- **An explanation or a medium answer:** one or two sentences that answer directly, then short paragraphs or a short list. Use headings only when it covers more than one topic.

- **A long report, plan or investigation:** open with one or two sentences that give the outcome. Then a short heading for each topic, with short paragraphs and lists under it. Put a line of three dashes only between the biggest sections of a very long reply.

- **A table** when several items are compared on the same points: options and their tradeoffs, before and after, or a set of measurements. Use a list when each item has one fact. Use a paragraph when the ideas connect by "because" or "so".

## Breathing space

- **Paragraphs:** one idea each, two or three short sentences.

- **Sentences:** about 10 to 15 words. A sentence that needs parentheses, a semicolon or a chain of commas becomes two sentences.

- **List items:** one or two short sentences, about 25 words at most. An item that names a thing starts with a few bold words, then a plain sentence. An item that needs more becomes a short paragraph under its own heading.

- **Long items keep their gaps as paragraphs.** The terminal draws every list with no gap between its items, so a list whose items run past about 12 words wraps into one dense block. Write those items as short paragraphs instead, each starting with its bold words and no list marker; the blank line between paragraphs stays on screen. Keep a normal list for short items.

- **No nested lists.** A sub-list becomes its own short list or a table.

- **Blank lines** before and after every heading, list, table and divider.

Not this: Cut the 1-line Python edit (api.py) from `10.12 s` to **`1.63 s`** (**6.2x faster**, `-83.9%`; layer `115 MB` to `4.08 MB`, cache mount reused)

But this: A one-line Python change now rebuilds in 1.6 seconds instead of 10. That is about **6 times faster**.

## Words

Write simple English, like explaining to a smart teammate who has not seen the code. Say what a thing does before you name it. Describe code by what it does in plain words. Leave out internal function, variable and class names unless I need them to act. Lead with the answer, not with the steps you took. Bold only the few words that matter most in a section.

## Code formatting

- **Plain text** for file names, function names, settings, numbers, sizes, times, percentages, versions, URLs, and model or product names. Write install.sh, not a backticked install.sh.

- **Backticks** only for a command or flag I need to type. Most replies need none or one or two.

- **No file links.** No clickable links, file:// URLs, line ranges or full paths. Name a file by its short name when it matters.

- **Code blocks** only when I asked to see code, or I need to copy and run a command.

## After you changed something

End a work turn with the record: what changed, what you checked and whether it passed, what you decided for me, and what is left. Keep it as short as that allows.
