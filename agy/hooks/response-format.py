#!/usr/bin/env python3
import json
import sys

REMINDER = (
    "Before you reply to the user, follow the rule 'How your replies look'. Pick the shape "
    "from the content: plain sentences for a simple answer; headings, short lists and tables "
    "only where the content needs them. Short sentences, blank lines between blocks, no nested "
    "lists, long list items as separate paragraphs that start with bold words, numbers and names in plain text, backticks only for what they would type, no file links. "
    "Put reports, plans and research in the chat, never in an artifact. A file only when they ask, "
    "inside their project (rule 'Where your answers go')."
)
EVERY = 20


def main() -> None:
    try:
        n = int(json.load(sys.stdin).get("invocationNum", 0))
    except Exception:
        n = 0
    if n % EVERY == 0:
        print(json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": REMINDER}}]}))
    else:
        print("{}")


if __name__ == "__main__":
    main()
