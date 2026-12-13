#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import re
import sys

ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
HEREDOC_OP = re.compile(r"<<-?\s*['\"]?([^\s'\"<>|;&]+)['\"]?")
PIPEFAIL_RE = re.compile(r"\bset\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*o\s+pipefail\b")
MOVES_DIR_RE = re.compile(r"(?:^|[;&|(\n]\s*)cd\s")
FILE_LIKE_RE = re.compile(r"/|\.(?:[cm]?[jt]sx?|py|sh|rb)$")
SHELL_C_FLAG = re.compile(r"^-[a-z]*c[a-z]*$")
SLEEP_ARG_RE = re.compile(r"^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$")
FAILURE_SHAPE_RE = re.compile(
    r"^(?:FAILED\s|FAIL\s|--- FAIL: |ERROR:? |error(?:\[E\d+\])?: |\(fail\) |npm ERR! "
    r"|\*\* (?:BUILD|TEST) FAILED \*\*|Traceback \(most recent call last\)|FAILURE: )"
    r"|\b[1-9]\d* (?:failed|failing|errors?)\b|\bpanicked at\b|\btest result: FAILED\b"
    r"|\bERR_PNPM_[A-Z_]+|\berror TS\d+:",
    re.M,
)

WRAPPERS = {
    "time", "nice", "nohup", "command", "exec", "caffeinate", "unbuffer",
    "xvfb-run", "env", "timeout", "gtimeout", "stdbuf",
}
WRAPPER_VAL_FLAGS = {"-n", "-k", "-s", "--signal", "--kill-after", "-u", "--unset", "-C", "--chdir"}
KEYWORDS = {"!", "do", "done", "then", "else", "elif", "if", "fi", "while", "until", "esac"}
SHELLS = {"sh", "bash", "zsh", "dash"}
PKG_MANAGERS = {"npm", "pnpm", "yarn", "bun"}

RUNNER_PROGRAMS = {
    "pytest", "py.test", "jest", "vitest", "mocha", "ava", "playwright", "cypress", "karma",
    "rspec", "phpunit", "tox", "nox", "ctest", "bats", "make", "gmake", "ninja", "gradle",
    "gradlew", "mvn", "mvnw", "xcodebuild", "tsc", "vue-tsc", "mypy", "pyright",
    "basedpyright", "eslint", "webpack", "bazel", "bazelisk", "sbt",
}
RUNNER_SUBCOMMANDS: dict[str, set[str]] = {
    "cargo": {"build", "b", "test", "t", "check", "c", "clippy", "nextest", "bench", "doc", "install"},
    "go": {"build", "test", "vet", "install"},
    "swift": {"build", "test"},
    "flutter": {"test", "build", "analyze", "run"},
    "dart": {"test", "analyze", "compile"},
    "dotnet": {"build", "test", "publish"},
    "docker": {"build", "buildx"},
    "podman": {"build"},
    "deno": {"test", "task", "compile"},
    "bun": {"test", "install", "i", "add", "build"},
    "npm": {"ci", "install", "i", "add", "rebuild"},
    "uv": {"sync", "build"},
    "poetry": {"install", "build"},
    "pip": {"install"},
    "pip3": {"install"},
    "brew": {"install", "upgrade"},
    "gem": {"install"},
    "bundle": {"install"},
    "next": {"build"},
    "vite": {"build"},
    "astro": {"build", "check"},
    "nuxt": {"build"},
    "turbo": {"run", "build", "test", "lint"},
    "nx": {"run", "run-many", "build", "test", "affected"},
    "biome": {"check", "lint", "ci"},
}
RUNS_NEXT: dict[str, set[str] | bool] = {
    "npx": True,
    "bunx": True,
    "pnpx": True,
    "uvx": True,
    "uv": {"run"},
    "poetry": {"run"},
    "pipenv": {"run"},
    "pdm": {"run"},
    "hatch": {"run"},
    "rye": {"run"},
    "pnpm": {"exec", "dlx"},
    "yarn": {"dlx", "exec"},
    "npm": {"exec"},
    "bundle": {"exec"},
}
PKG_INFO = {
    "list", "ls", "why", "info", "view", "outdated", "config", "root", "bin", "whoami",
    "store", "help", "audit", "licenses", "remove", "rm", "link", "unlink", "env",
    "cache", "init", "create", "version",
}
PKG_INSTALLS = {
    "install", "i", "add", "ci", "update", "up", "upgrade", "rebuild", "dedupe",
    "prune", "fetch", "import",
}
NPM_ALIASES = {"test": "test", "t": "test", "tst": "test", "start": "start"}
ELSEWHERE_FLAGS = {
    "--filter", "-F", "-r", "--recursive", "-C", "--dir", "--prefix", "-w",
    "--workspace", "--workspaces", "-ws", "--cwd",
}
ELSEWHERE_SUBS = {"workspace", "workspaces", "recursive"}
VALUE_FLAGS: dict[str, set[str]] = {
    "npx": {"-p", "--package", "-c", "--call"},
    "bunx": {"-p", "--package"},
    "pnpm": {"--filter", "-F", "-C", "--dir", "--reporter", "--loglevel"},
    "yarn": {"--cwd"},
    "npm": {"--prefix", "-w", "--workspace", "--loglevel"},
    "uv": {"--with", "--python", "-p", "--directory", "--project", "--package", "--extra", "--group", "--index"},
    "cargo": {"-p", "--package", "--manifest-path", "--target-dir", "--config", "-Z", "--color"},
    "go": {"-C"},
    "docker": {"-f", "--file", "--context", "-H", "--host"},
    "git": {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"},
}
PYTHON_RUNNERS = {"pytest", "unittest", "mypy", "tox", "build", "pyright"}
LISTS_ONLY = {
    "--help", "-h", "--version", "-V", "-version", "--collect-only", "--co", "--list",
    "-list", "--listTests", "-showsdks", "-showBuildSettings", "-showdestinations", "--dry-run",
}
MAKE_LISTS_ONLY = {"-n", "--just-print", "--recon", "-q", "--question", "-p", "--print-data-base"}

INSTANT_CMDS = {
    "ls", "ll", "pwd", "cat", "head", "tail", "wc", "stat", "file", "which", "type",
    "echo", "printf", "true", "false", "test", "[", "[[", "basename", "dirname",
    "realpath", "readlink", "date", "uname", "id", "whoami", "env", "printenv", "rg",
    "fd", "tree", "mkdir", "touch", "cp", "mv", "ln", "chmod", "trash", "rm", "cd",
    "sort", "uniq", "cut", "tr", "awk", "sed", "grep", "egrep", "fgrep", "jq", "diff",
    "cmp", "md5", "shasum", "sha256sum", "df", "ps", "pgrep", "lsof", "launchctl",
}
INSTANT_GIT_SUBS = {
    "status", "diff", "log", "show", "branch", "rev-parse", "add", "ls-files", "ls-tree",
    "tag", "stash", "worktree", "config", "remote", "describe", "symbolic-ref",
    "check-ignore", "blame", "shortlog", "name-rev", "mv", "rm", "restore", "reset",
    "checkout", "switch", "commit", "merge-base", "for-each-ref", "cat-file",
}

SLEEP_LIMIT_SEC = 30
UNIT_SEC = {"": 1.0, "s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0}
SUBAGENT_NOTIF_SEC = 180
MAIN_NOTIF_SEC = 300
MAX_NOTIF_SEC = 1800
CLOSER = {"(": ")", "{": "}"}


def base_name(word: str) -> str:
    b = os.path.basename(word)
    at = b.find("@", 1)
    return b[:at] if at > 0 else b


def unquoted_heredoc_delims(line: str) -> list[str]:
    delims: list[str] = []
    quote: str | None = None
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if quote:
            if ch == "\\" and quote == '"':
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch == "#" and (i == 0 or line[i - 1] in " \t;&|()"):
            break
        if line[i : i + 2] == "<<" and line[i : i + 3] != "<<<":
            m = HEREDOC_OP.match(line[i:])
            if m:
                delims.append(m.group(1))
                i += m.end()
                continue
        i += 1
    return delims


def strip_heredocs(cmd: str) -> str:
    """Replace heredoc body characters with spaces so every offset in cmd stays exact."""
    lines = cmd.split("\n")
    kept: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        kept.append(line)
        if "<<" in line:
            for delim in unquoted_heredoc_delims(line):
                while i + 1 < len(lines) and lines[i + 1].strip() != delim:
                    i += 1
                    kept.append(" " * len(lines[i]))
                if i + 1 < len(lines):
                    i += 1
                    kept.append(" " * len(lines[i]))
        i += 1
    return "\n".join(kept)


def split_statements(cmd: str) -> list[tuple[str, list[tuple[int, str]]]]:
    """Return [(joined_by, [(stage_offset, stage_text), ...]), ...] for top-level statements."""
    text = strip_heredocs(cmd)
    stmts: list[tuple[str, list[tuple[int, str]]]] = []
    stages: list[tuple[int, str]] = []
    joined_by = ""
    stage_start = 0
    buf: list[str] = []
    quote: str | None = None
    backtick = False
    open_stack: list[str] = []
    n = len(text)
    i = 0

    def flush_stage() -> None:
        raw = "".join(buf)
        stripped = raw.strip()
        if stripped:
            lead = len(raw) - len(raw.lstrip())
            stages.append((stage_start + lead, stripped))
        buf.clear()

    def flush_stmt(op: str) -> None:
        nonlocal joined_by
        flush_stage()
        if stages:
            stmts.append((joined_by, list(stages)))
            stages.clear()
            joined_by = op
        elif op not in (";", ""):
            joined_by = op

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        prev = text[i - 1] if i > 0 else ""

        if quote == "'":
            buf.append(ch)
            if ch == "'":
                quote = None
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            buf.append(ch)
            buf.append(nxt)
            i += 2
            continue
        if quote == '"':
            buf.append(ch)
            if ch == '"':
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "`":
            backtick = not backtick
            buf.append(ch)
            i += 1
            continue
        if backtick:
            buf.append(ch)
            i += 1
            continue
        if ch == "#" and (i == 0 or prev in " \t\r\n;&|()"):
            nl = text.find("\n", i)
            i = n if nl == -1 else nl
            continue
        if ch == "(" or (ch == "{" and (prev == "$" or nxt == "" or nxt in " \t\r\n")):
            open_stack.append(ch)
            buf.append(ch)
            i += 1
            continue
        if open_stack:
            if ch == CLOSER[open_stack[-1]]:
                open_stack.pop()
            buf.append(ch)
            i += 1
            continue
        if ch in (")", "}"):
            buf.append(ch)
            i += 1
            continue

        if ch in ("\n", ";"):
            flush_stmt(";")
            i += 1
            stage_start = i
        elif ch == "&" and nxt == "&":
            flush_stmt("&&")
            i += 2
            stage_start = i
        elif ch == "&" and nxt != ">" and prev not in (">", "<"):
            flush_stmt("&")
            i += 1
            stage_start = i
        elif ch == "|" and nxt == "|":
            flush_stmt("||")
            i += 2
            stage_start = i
        elif ch == "|" and prev != ">":
            flush_stage()
            i += 2 if nxt == "&" else 1
            stage_start = i
        else:
            if not buf:
                stage_start = i
            buf.append(ch)
            i += 1

    flush_stmt("")
    if joined_by == "&" and stmts:
        stmts.append(("&", []))
    return stmts


def tokenize_stage(stage: str, base_offset: int = 0) -> list[tuple[int, int, str, bool]]:
    tokens: list[tuple[int, int, str, bool]] = []
    i = 0
    n = len(stage)
    while i < n:
        if stage[i] in " \t\r\n":
            i += 1
            continue
        start = i
        quoted = False
        buf: list[str] = []
        # Standalone redirection operator token (`>`, `>>`, `>|`, `&>`, `2>&1`, `1>`, `<`, `<<`, `<<<`)
        if stage[i] in (">", "<") or (stage[i] == "&" and i + 1 < n and stage[i + 1] == ">"):
            op = stage[i]
            i += 1
            if op == "&":
                op += stage[i]
                i += 1
                if i < n and stage[i] == ">":
                    op += ">"
                    i += 1
            elif op == ">":
                if i < n and stage[i] in (">", "|"):
                    op += stage[i]
                    i += 1
                elif i < n and stage[i] == "&":
                    op += "&"
                    i += 1
                    while i < n and (stage[i].isdigit() or stage[i] == "-"):
                        op += stage[i]
                        i += 1
            elif op == "<":
                while i < n and stage[i] == "<" and len(op) < 3:
                    op += "<"
                    i += 1
            tokens.append((base_offset + start, base_offset + i, op, False))
            continue
        while i < n:
            c = stage[i]
            if c == "\\" and i + 1 < n:
                buf.append(stage[i + 1])
                i += 2
            elif c == "'":
                quoted = True
                i += 1
                while i < n and stage[i] != "'":
                    buf.append(stage[i])
                    i += 1
                i = min(i + 1, n)
            elif c == '"':
                quoted = True
                i += 1
                while i < n and stage[i] != '"':
                    if stage[i] == "\\" and i + 1 < n:
                        buf.append(stage[i + 1])
                        i += 2
                    else:
                        buf.append(stage[i])
                        i += 1
                i = min(i + 1, n)
            elif c in " \t\r\n":
                break
            elif c in (">", "<") or (c == "&" and i + 1 < n and stage[i + 1] == ">"):
                # Keep leading fd digit attached to redirect (e.g. `2>&1`, `1>`)
                if not quoted and buf and all(ch.isdigit() for ch in buf):
                    buf.append(c)
                    i += 1
                    if c == ">" and i < n and stage[i] in (">", "|"):
                        buf.append(stage[i])
                        i += 1
                    elif c == ">" and i < n and stage[i] == "&":
                        buf.append("&")
                        i += 1
                        while i < n and (stage[i].isdigit() or stage[i] == "-"):
                            buf.append(stage[i])
                            i += 1
                    break
                break
            else:
                buf.append(c)
                i += 1
        tokens.append((base_offset + start, base_offset + i, "".join(buf), quoted))
    return tokens


def unwrap_tokens(
    tokens: list[tuple[int, int, str, bool]],
) -> tuple[int, bool, dict[str, str]]:
    idx = 0
    timed = False
    envs: dict[str, str] = {}
    while idx < len(tokens):
        word = tokens[idx][2]
        if ENV_ASSIGN.match(word):
            k, v = word.split("=", 1)
            envs[k] = v
            idx += 1
            continue
        if word in KEYWORDS:
            idx += 1
            continue
        b = base_name(word)
        if b not in WRAPPERS:
            break
        idx += 1
        while idx < len(tokens) and tokens[idx][2].startswith("-"):
            flag = tokens[idx][2]
            idx += 2 if flag in WRAPPER_VAL_FLAGS else 1
        if b in ("timeout", "gtimeout"):
            timed = True
            if idx < len(tokens):
                idx += 1
    return idx, timed, envs


def command_words(stage: str) -> tuple[list[str], bool, dict[str, str]]:
    toks = tokenize_stage(stage)
    idx, timed, envs = unwrap_tokens(toks)
    words: list[str] = []
    i = idx
    while i < len(toks):
        _, _, tok, quoted = toks[i]
        if not quoted:
            if tok in ("<", "<<", "<<<") or re.match(r"^(?:[0-9]*|&)(?:>>?|>\|)$", tok):
                i += 2
                continue
            if re.match(r"^(?:[0-9]*|&)(?:>>?|>\|)<|^(?:[0-9]*|&)(?:>>?|>\|)(?:&\d+|&-|\S+)|^<\S+", tok):
                i += 1
                continue
            if re.match(r"^[0-9]*>&[0-9-]+$", tok):
                i += 1
                continue
        words.append(tok)
        i += 1
    return words, timed, envs


def group_inside(stage: str) -> str | None:
    if not stage or stage[0] not in CLOSER:
        return None
    close = stage.rfind(CLOSER[stage[0]])
    return stage[1:close] if close > 0 else None


def inner_script(stage: str) -> str | None:
    inside = group_inside(stage)
    if inside is not None:
        return inside
    words, _, _ = command_words(stage)
    if not words or base_name(words[0]) not in SHELLS:
        return None
    for i in range(1, len(words) - 1):
        if SHELL_C_FLAG.match(words[i]):
            return words[i + 1]
    return None


def stdout_redirect_target(stage: str) -> str | None:
    tail = stage
    if stage and stage[0] in CLOSER:
        close = stage.rfind(CLOSER[stage[0]])
        if close > 0:
            tail = stage[close + 1 :]
    quote: str | None = None
    depth = 0
    i = 0
    n = len(tail)
    while i < n:
        ch = tail[i]
        if quote:
            if ch == "\\" and quote == '"':
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == ">" and depth == 0:
            before_m = re.search(r"(\d*|&)$", tail[:i])
            before = before_m.group(1) if before_m else ""
            if before in ("", "1", "&"):
                j = i + 1
                if j < n and tail[j] in (">", "|"):
                    j += 1
                if j < n and tail[j] == "&":
                    if re.match(r"^&(\d+|-)(\s|$)", tail[j:]):
                        i += 1
                        continue
                    j += 1
                while j < n and tail[j] in " \t":
                    j += 1
                m = re.match(r"^[^\s;|&)]+", tail[j:])
                if m:
                    target = m.group(0).strip("'\"")
                    if target and not re.match(r"^>?\(", target):
                        return target
        i += 1
    return None


def short_flag_chars(args: list[str]) -> set[str]:
    chars: set[str] = set()
    for a in args:
        if a == "--":
            break
        if len(a) >= 2 and a[0] == "-" and a[1] != "-":
            chars.update(a[1:])
    return chars


def first_operand(args: list[str], program: str = "") -> tuple[int, str | None]:
    takes_val = VALUE_FLAGS.get(program)
    i = 0
    while i < len(args) and (args[i].startswith("-") or args[i].startswith("+")):
        i += 2 if takes_val and args[i] in takes_val else 1
    return i, (args[i] if i < len(args) else None)


def load_package_scripts(cwd: str) -> dict[str, str] | None:
    if not cwd:
        return None
    cur = os.path.abspath(cwd)
    while True:
        p = os.path.join(cur, "package.json")
        if os.path.isfile(p):
            try:
                with open(p, encoding="utf-8") as fh:
                    data = json.loads(fh.read())
                scripts = data.get("scripts")
                return {k: v for k, v in scripts.items() if isinstance(v, str)} if isinstance(scripts, dict) else {}
            except Exception:
                return None
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


def is_long_running(
    words: list[str],
    envs: dict[str, str],
    next_cmd: str,
    scripts: dict[str, str] | None,
    depth: int = 0,
) -> bool:
    if not words or depth > 3:
        return False
    cmd = base_name(words[0])
    args = words[1:]
    if any(a in ("--help", "-h", "--version", "-V") for a in args):
        return False
    if cmd == "dotenv":
        if "--" in args:
            return is_long_running(args[args.index("--") + 1 :], envs, next_cmd, scripts, depth + 1)
        return False
    nxt = RUNS_NEXT.get(cmd)
    op_idx, sub = first_operand(args, cmd)
    if nxt is True or (isinstance(nxt, set) and sub in nxt):
        rest = args[op_idx:] if nxt is True else args[op_idx + 1 :]
        r_idx, _ = first_operand(rest, cmd)
        return is_long_running(rest[r_idx:], envs, next_cmd, scripts, depth + 1)

    if cmd in ("watch", "nodemon", "yes", "htop", "pytest-watch", "ptw", "gunicorn"):
        return True
    if cmd == "ping":
        flags = short_flag_chars(args)
        return "c" not in flags and not any(a.startswith("--count") for a in args)
    if cmd == "top":
        flags = short_flag_chars(args)
        return "l" not in flags and "n" not in flags
    if cmd == "tail":
        if next_cmd == "head":
            return False
        flags = short_flag_chars(args)
        return "f" in flags or "F" in flags or any(a.startswith("--follow") for a in args)
    if cmd == "vitest":
        ci_on = envs.get("CI", "").lower() in ("1", "true", "yes")
        if ci_on:
            return False
        if sub == "run" or "--run" in args or "--watch=false" in args or "--no-watch" in args:
            return False
        return True
    if cmd in ("jest", "mocha", "ava"):
        return ("--watch" in args or "--watchAll" in args or "-w" in args) and "--watch=false" not in args and "--watchAll=false" not in args
    if cmd == "bun" and sub == "test":
        return "--watch" in args
    if cmd in PKG_MANAGERS:
        if not sub:
            return False
        script_name = None
        if sub in ("run", "run-script"):
            _, script_name = first_operand(args[op_idx + 1 :])
        elif cmd == "npm" and sub in NPM_ALIASES:
            script_name = NPM_ALIASES[sub]
        elif sub in ("dev", "watch", "start"):
            script_name = sub
        elif cmd in ("pnpm", "yarn") and sub not in PKG_INFO and sub not in PKG_INSTALLS and not FILE_LIKE_RE.search(sub):
            script_name = sub
        if script_name and (script_name in ("dev", "watch") or script_name.endswith((":dev", ":watch", "-watch"))):
            return True
        if script_name and scripts and script_name in scripts:
            body = scripts[script_name]
            for _, st_stages in split_statements(body):
                for s_i, (_, st_text) in enumerate(st_stages):
                    w, t, e = command_words(st_text)
                    nc = ""
                    if s_i + 1 < len(st_stages):
                        nw, _, _ = command_words(st_stages[s_i + 1][1])
                        nc = base_name(nw[0]) if nw else ""
                    if not t and is_long_running(w, {**envs, **e}, nc, scripts, depth + 1):
                        return True
        return script_name == "start" and scripts is None
    if cmd in ("vite", "next", "nuxt", "astro", "wrangler", "remix", "svelte-kit"):
        if cmd == "vite":
            return sub in (None, "dev", "preview")
        if cmd == "next":
            return sub in ("dev", "start")
        if cmd in ("nuxt", "astro"):
            return sub in ("dev", "preview")
        if cmd == "wrangler":
            return sub == "dev" or (sub == "pages" and "dev" in args)
        return sub == "dev"
    if cmd in ("uvicorn", "caddy"):
        return cmd == "uvicorn" or sub == "run"
    if cmd == "flask":
        return "run" in args
    if cmd == "rails":
        return sub in ("s", "server")
    if cmd in ("hugo", "jekyll"):
        return sub in ("server", "serve")
    if cmd == "php":
        return "-S" in args
    if cmd == "cargo":
        return sub == "watch"
    if cmd in ("tsc", "webpack", "esbuild", "rollup", "parcel"):
        return "--watch" in args or "-w" in args
    if cmd in ("docker", "docker-compose"):
        if "logs" in args and ("-f" in args or "--follow" in args):
            return True
        if "up" in args and "-d" not in args and "--detach" not in args:
            return cmd == "docker-compose" or "compose" in args
    if cmd == "kubectl":
        if "logs" in args and ("-f" in args or "--follow" in args):
            return True
        return sub in ("port-forward", "proxy")
    if cmd in ("python", "python3") or re.match(r"^python3\.\d+$", cmd):
        if "manage.py" in args and "runserver" in args:
            return True
        if "-m" in args:
            mi = args.index("-m")
            if mi + 1 < len(args) and args[mi + 1] in ("http.server", "uvicorn", "flask"):
                return args[mi + 1] != "flask" or "run" in args[mi + 2 :]
    return False


def is_runner(words: list[str], scripts: dict[str, str] | None, depth: int = 0) -> bool:
    if not words or depth > 3:
        return False
    name = base_name(words[0])
    args = words[1:]
    if any(a in LISTS_ONLY for a in args):
        return False
    if name in ("make", "gmake") and any(a in MAKE_LISTS_ONLY for a in args):
        return False
    op_idx, sub = first_operand(args, name)
    if name == "dotenv":
        return "--" in args and is_runner(args[args.index("--") + 1 :], scripts, depth)
    nxt = RUNS_NEXT.get(name)
    if nxt is True or (isinstance(nxt, set) and sub in nxt):
        rest = args[op_idx:] if nxt is True else args[op_idx + 1 :]
        r_idx, _ = first_operand(rest, name)
        return is_runner(rest[r_idx:], scripts, depth)
    if name in RUNNER_PROGRAMS:
        return True
    if name in ("python", "python3") or re.match(r"^python3\.\d+$", name):
        if "-m" in args:
            mi = args.index("-m")
            mod = args[mi + 1] if mi + 1 < len(args) else ""
            return mod in PYTHON_RUNNERS or (mod == "pip" and mi + 2 < len(args) and args[mi + 2] == "install")
        return False
    if name == "node":
        return "--test" in args
    if name == "docker" and sub == "compose":
        return "build" in args or "up" in args
    if name == "uv" and sub == "pip":
        return op_idx + 1 < len(args) and args[op_idx + 1] == "install"
    if name in PKG_MANAGERS and sub is not None:
        elsewhere = sub in ELSEWHERE_SUBS or any(a.split("=")[0] in ELSEWHERE_FLAGS for a in args)
        known = None if elsewhere else scripts

        def script_runs(sname: str, on_missing: bool) -> bool:
            if known is None or depth >= 3:
                return True
            if sname not in known:
                return on_missing
            for _, st_stages in split_statements(known[sname]):
                for _, st_text in st_stages:
                    if runner_in(st_text, known, depth + 1):
                        return True
            return False

        if sub in ("run", "run-script"):
            rest = args[op_idx + 1 :]
            s_idx, sname = first_operand(rest)
            if not sname or FILE_LIKE_RE.search(sname):
                return False
            on_missing = name in ("bun", "yarn") and is_runner(rest[s_idx:], known, depth + 1)
            return script_runs(sname, on_missing)
        if name == "npm" and sub in NPM_ALIASES:
            return script_runs(NPM_ALIASES[sub], False)
        if name in ("pnpm", "yarn") and sub not in PKG_INFO and sub not in PKG_INSTALLS:
            if FILE_LIKE_RE.search(sub):
                return False
            on_missing = is_runner(args[op_idx:], known, depth + 1)
            return script_runs(sub, on_missing)
    if name in ("pnpm", "yarn"):
        return name == "yarn" if sub is None else sub in PKG_INSTALLS
    return sub is not None and sub in RUNNER_SUBCOMMANDS.get(name, ())


def runner_in(stage: str, scripts: dict[str, str] | None, depth: int = 0) -> list[str] | None:
    inside = inner_script(stage)
    if inside is not None:
        for _, st_stages in split_statements(inside):
            for _, st_text in st_stages:
                found = runner_in(st_text, scripts, depth)
                if found:
                    return found
        return None
    words, _, _ = command_words(stage)
    return words if is_runner(words, scripts, depth) else None


def streams(words: list[str]) -> bool:
    if not words:
        return False
    name = base_name(words[0])
    if name in ("tee", "cat", "xcpretty", "xcbeautify", "ts"):
        return True
    if name in ("grep", "egrep", "fgrep", "rg"):
        return "--line-buffered" in words
    if name == "sed":
        return "-u" in words or "--unbuffered" in words
    return False


def blinding_refusal(
    stmts: list[tuple[str, list[tuple[int, str]]]],
    pipefail: bool,
    scripts: dict[str, str] | None,
) -> str | None:
    for _, stages in stmts:
        for r, (_, stage) in enumerate(stages):
            inside = inner_script(stage)
            if inside is not None:
                inner_ref = blinding_refusal(
                    split_statements(inside),
                    pipefail or bool(PIPEFAIL_RE.search(inside)),
                    scripts,
                )
                if inner_ref:
                    return inner_ref
            runner = runner_in(stage, scripts)
            if not runner:
                continue
            label = " ".join(runner[:3])
            if r == len(stages) - 1:
                target = stdout_redirect_target(stage)
                if target and target != "/dev/null":
                    return (
                        f"Blocked: `{label}` redirects stdout to `{target}`, hiding progress and failures "
                        "until it ends. Run it without the redirect: run_command already keeps the full output."
                    )
            downstream = [command_words(st)[0] for _, st in stages[r + 1 :]]
            if not downstream:
                continue
            holder = next((w for w in downstream if not streams(w)), None)
            if holder:
                consumer = base_name(holder[0]) if holder else "pipe"
                stops = ", stops the command early," if consumer == "head" else ""
                return (
                    f"Blocked: `{label}` is piped into `{consumer}`, which buffers output until it ends{stops} "
                    f"and replaces its exit code with `{consumer}`'s. Run it without the pipe: run_command "
                    "already captures full output to a file you can inspect afterward."
                )
            if not pipefail:
                consumer = base_name(downstream[0][0]) if downstream[0] else "pipe"
                return (
                    f"Blocked: `{label}` is piped into `{consumer}` without `set -o pipefail`, so a failure "
                    "can exit 0. Drop the pipe or prefix with `set -o pipefail; `."
                )
            break
    return None


def sleep_refusal(stmts: list[tuple[str, list[tuple[int, str]]]]) -> str | None:
    nesting = 0
    for idx, (_, stages) in enumerate(stmts):
        if not stages:
            continue
        raw_toks = tokenize_stage(stages[0][1])
        raw_first = raw_toks[0][2] if raw_toks else ""
        if raw_first in ("do", "then"):
            nesting += 1
        elif raw_first in ("done", "fi") and nesting > 0:
            nesting -= 1
            continue
        words, _, _ = command_words(stages[0][1])
        first = words[0] if words else ""
        sent_off = idx + 1 < len(stmts) and stmts[idx + 1][0] == "&"
        if nesting == 0 and not sent_off and len(stages) == 1 and base_name(first) == "sleep" and len(words) >= 2:
            total = 0.0
            valid = True
            for arg in words[1:]:
                m = SLEEP_ARG_RE.match(arg)
                if not m:
                    valid = False
                    break
                total += float(m.group(1)) * UNIT_SEC[m.group(2)]
            if valid and total >= SLEEP_LIMIT_SEC:
                return (
                    f"Blocked: `{' '.join(words)}` only waits while blocking the agent. "
                    "Use NotificationTimeoutSeconds on run_command or the schedule tool instead of sleeping."
                )
    return None


def is_recursive_grep(words: list[str]) -> bool:
    if not words or base_name(words[0]) not in ("grep", "egrep", "fgrep"):
        return False
    args = words[1:]
    flags = short_flag_chars(args)
    if flags & {"l", "L", "c", "q"} or any(
        a in ("--files-with-matches", "--files-without-match", "--count", "--quiet", "--silent")
        for a in args
    ):
        return False
    return "r" in flags or "R" in flags or "--recursive" in args or "--dereference-recursive" in args


def has_byte_cap(stages: list[tuple[int, str]], start_idx: int) -> bool:
    for _, stage in stages[start_idx + 1 :]:
        words, _, _ = command_words(stage)
        if not words:
            continue
        c = base_name(words[0])
        if c in ("head", "cut") and any(
            a == "-c" or a.startswith(("-c", "--bytes")) for a in words[1:]
        ):
            return True
    return False


def is_instant_command(stmts: list[tuple[str, list[tuple[int, str]]]]) -> bool:
    seen_any = False
    for _, stages in stmts:
        for _, stage in stages:
            if inner_script(stage) is not None:
                return False
            words, _, _ = command_words(stage)
            if not words:
                continue
            seen_any = True
            cmd = base_name(words[0])
            if cmd == "git":
                _, sub = first_operand(words[1:], "git")
                if sub not in INSTANT_GIT_SUBS:
                    return False
            elif cmd not in INSTANT_CMDS:
                return False
    return seen_any


def find_long_running(
    stmts: list[tuple[str, list[tuple[int, str]]]],
    scripts: dict[str, str] | None,
) -> str | None:
    for _, stages in stmts:
        for s_idx, (_, stage) in enumerate(stages):
            words, timed, envs = command_words(stage)
            if timed:
                continue
            inside = inner_script(stage)
            if inside is not None:
                found = find_long_running(split_statements(inside), scripts)
                if found:
                    return found
            if not words:
                continue
            next_cmd = ""
            if s_idx + 1 < len(stages):
                nw, _, _ = command_words(stages[s_idx + 1][1])
                next_cmd = base_name(nw[0]) if nw else ""
            if is_long_running(words, envs, next_cmd, scripts):
                return base_name(words[0])
    return None


def has_unwaited_background(stmts: list[tuple[str, list[tuple[int, str]]]]) -> bool:
    has_amp = any(joined_by == "&" for joined_by, _ in stmts)
    has_wait = any(
        words and base_name(words[0]) == "wait"
        for _, stages in stmts
        for _, st in stages
        for words in (command_words(st)[0],)
    )
    if has_amp and not has_wait:
        return True
    for _, stages in stmts:
        for _, stage in stages:
            inside = inner_script(stage)
            if inside is not None and has_unwaited_background(split_statements(inside)):
                return True
    return False


def evaluate_pre(args: dict, cwd: str, is_subagent: bool) -> dict:
    cmdline = args.get("CommandLine") or ""
    if not isinstance(cmdline, str) or not cmdline.strip():
        return {}

    is_daemon = bool(args.get("IsDaemon"))
    stmts = split_statements(cmdline)
    scripts = None if (not cwd or MOVES_DIR_RE.search(cmdline)) else load_package_scripts(cwd)

    if is_daemon:
        non_empty = [stages for _, stages in stmts if stages]
        if not non_empty or not stdout_redirect_target(non_empty[-1][-1][1]):
            return {
                "decision": "deny",
                "reason": (
                    "Blocked: daemon commands without stdout redirection trigger full-file "
                    "task log rewrites every second. Redirect output to a file "
                    "(e.g. > /tmp/daemon.log 2>&1) or run it outside agy."
                ),
            }

    long_cmd = find_long_running(stmts, scripts)
    if long_cmd and not is_daemon:
        return {
            "decision": "deny",
            "reason": (
                f"Blocked: `{long_cmd}` runs indefinitely. Pass IsDaemon: true AND redirect output "
                "(e.g. > /tmp/cmd.log 2>&1) if you want a background server, or run a bounded/one-shot "
                "form (e.g. `vitest run`, `ping -c 4`, `timeout 30 ...`)."
            ),
        }

    if not is_daemon and has_unwaited_background(stmts):
        return {
            "decision": "deny",
            "reason": (
                "Blocked: backgrounding with `&` inside run_command either holds the PTY open "
                "or escapes task tracking. Use IsDaemon: true with `> /tmp/cmd.log 2>&1` for "
                "daemons, or a separate run_command with WaitMsBeforeAsync: 500 and NotificationTimeoutSeconds."
            ),
        }

    slp = sleep_refusal(stmts)
    if slp:
        return {"decision": "deny", "reason": slp}

    if not is_daemon:
        blind = blinding_refusal(stmts, bool(PIPEFAIL_RE.search(cmdline)), scripts)
        if blind:
            return {"decision": "deny", "reason": blind}

    insertions: list[tuple[int, str]] = []
    for _, stages in stmts:
        for s_idx, (offset, stage) in enumerate(stages):
            redirected = bool(stdout_redirect_target(stage))
            words, _, _ = command_words(stage)
            if not words:
                continue
            if not redirected and is_recursive_grep(words) and not has_byte_cap(stages, s_idx):
                return {
                    "decision": "deny",
                    "reason": (
                        "Blocked: recursive grep has no line-length cap and can dump huge minified "
                        "lines into task logs. Use `rg --max-columns 2000 --max-filesize 5M`."
                    ),
                }
            if base_name(words[0]) == "rg" and not redirected and inner_script(stage) is None:
                cmd_args = words[1:]
                if any(f in cmd_args for f in ("--files", "--type-list", "--version", "-V", "--help", "-h")):
                    continue
                toks = tokenize_stage(stage, offset)
                t_idx, _, _ = unwrap_tokens(toks)
                if t_idx >= len(toks):
                    continue
                tok_start, end, tok_word, _ = toks[t_idx]
                if end > len(cmdline) or base_name(tok_word) != "rg" or cmdline[tok_start:end] != tok_word:
                    continue
                has_cols = any(
                    a in ("--max-columns", "-M") or a.startswith(("--max-columns=", "-M"))
                    for a in cmd_args
                )
                has_fsize = any(
                    a == "--max-filesize" or a.startswith("--max-filesize=") for a in cmd_args
                )
                add: list[str] = []
                if not has_cols:
                    add.extend(["--max-columns", "2000", "--max-columns-preview"])
                if not has_fsize:
                    add.extend(["--max-filesize", "5M"])
                if add:
                    insertions.append((end, " " + " ".join(add)))

    overwrite: dict[str, object] = {}
    if insertions:
        out = cmdline
        for pos, text in sorted(insertions, reverse=True):
            out = out[:pos] + text + out[pos:]
        overwrite["CommandLine"] = out

    if not is_daemon:
        raw_notif = args.get("NotificationTimeoutSeconds")
        notif = raw_notif if isinstance(raw_notif, (int, float)) and raw_notif > 0 else None
        if notif is not None and notif > MAX_NOTIF_SEC:
            overwrite["NotificationTimeoutSeconds"] = MAX_NOTIF_SEC
        elif notif is None:
            wait_ms = args.get("WaitMsBeforeAsync")
            fast_wait = isinstance(wait_ms, (int, float)) and wait_ms < 5000
            if fast_wait or not is_instant_command(stmts):
                overwrite["NotificationTimeoutSeconds"] = SUBAGENT_NOTIF_SEC if is_subagent else MAIN_NOTIF_SEC

    if overwrite:
        return {"decision": "allow", "overwrite": overwrite}
    return {}


def evaluate_post(args: dict, result: str) -> dict:
    if not result:
        return {}
    header, sep, body = result.partition("Command output:")
    if "Command exited with code 0." not in header:
        return {}
    cmdline = args.get("CommandLine") or ""
    if not isinstance(cmdline, str) or not cmdline.strip() or PIPEFAIL_RE.search(cmdline):
        return {}

    stmts = [s for s in split_statements(cmdline) if s[1]]
    if not stmts:
        return {}
    start = len(stmts) - 1
    while start > 0 and stmts[start][0] == "&&":
        start -= 1
    chain = stmts[start:]
    piped = next((stages for _, stages in chain if len(stages) > 1), None)
    if piped is None and start <= 0:
        return {}

    m = FAILURE_SHAPE_RE.search(body if sep else result)
    if not m:
        return {}

    if piped is not None:
        part = piped[-1][1]
    else:
        part = " && ".join(" | ".join(st for _, st in stages) for _, stages in chain)
    shown = f"{part[:57]}..." if len(part) > 60 else part
    note = (
        f"\n\n(exit code 0 is the exit code of `{shown}`, not of what ran before it; "
        f'the output above shows a failure ("{m.group(0).strip()}").)\n'
    )
    return {"overwriteResult": result.rstrip("\n") + note}


def main() -> None:
    try:
        payload = json.load(sys.stdin)
        tool_call = payload.get("toolCall") or {}
        if tool_call.get("name") != "run_command":
            print("{}")
            return
        ev = payload.get("hookEventName", "PreToolUse")
        args = tool_call.get("args") or {}
        if ev == "PostToolUse":
            res = evaluate_post(args, payload.get("result") or "")
        else:
            conv = payload.get("conversationId") or ""
            root = payload.get("rootConversationId") or ""
            is_subagent = bool(conv and root and conv != root)
            res = evaluate_pre(args, payload.get("cwd") or "", is_subagent)
        print(json.dumps(res))
    except Exception:
        print("{}")


if __name__ == "__main__":
    main()
