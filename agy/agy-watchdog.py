#!/usr/bin/env python3
from __future__ import annotations

import argparse
from collections import deque
import ctypes
from dataclasses import dataclass
import json
import os
import re
import signal
import sqlite3
import struct
import subprocess
import threading
import time


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val >= 0 else default
    except ValueError:
        return default


IDLE_POLL_SEC = _env_int("AGY_WATCHDOG_IDLE_POLL_SEC", 30)
ACTIVE_POLL_SEC = _env_int("AGY_WATCHDOG_ACTIVE_POLL_SEC", 15)
SUBAGENT_MAX_SEC = _env_int("AGY_WATCHDOG_SUBAGENT_MAX_SEC", 900)
MAIN_MAX_SEC = _env_int("AGY_WATCHDOG_MAIN_MAX_SEC", 1800)
CEILING_MAX_SEC = _env_int("AGY_WATCHDOG_CEILING_SEC", 3600)
IDLE_KILL_SEC = _env_int("AGY_WATCHDOG_IDLE_SEC", 300)
SUBAGENT_WARN_SEC = _env_int("AGY_WATCHDOG_WARN_SEC", 600)
STATUS_SHOW_SEC = 300
RECENT_KILL_DISPLAY_SEC = 600
SLEEP_JUMP_SEC = 60
CPU_ALIVE_CORE_FRACTION = 0.05
SIGKILL_DELAY_SEC = 3.0
ORPHAN_DAEMON_GRACE_SEC = 60

TASK_LOG_GROW_BYTES = 5 * 1024 * 1024
TASK_LOG_HARD_BYTES = 15 * 1024 * 1024
SUBAGENT_LOOP_BYTES = 1 * 1024 * 1024
SUBAGENT_LOOP_GROW_SEC = 300
AGY_BURST_BYTES_30S = 150 * 1024 * 1024
MAC_ALERT_5M_BYTES = 1_500_000_000
MAC_ALERT_60M_BYTES = 6_000_000_000
AGY_COOLDOWN_SEC = 300
ALERT_COOLDOWN_SEC = 1800

SAFE_SUBSTRINGS = (
    "statusline.py",
    "/.gemini/config/hooks/",
    "herdr-agent-state.sh",
    "chrome-devtools-mcp",
    "/.paper/bin/paper",
    "antigravity-cli/bin/",
)
BRAIN_DIRS = (
    os.path.expanduser("~/.gemini/antigravity-cli/brain"),
    os.path.expanduser("~/.gemini/antigravity/brain"),
)
CACHE_DIR = os.path.expanduser(
    os.environ.get("AGY_GUARD_CACHE_DIR") or "~/.gemini/antigravity-cli/cache"
)
EVENTS_DIR = os.path.join(CACHE_DIR, "guard-events")
LIVE_PATH = os.path.join(CACHE_DIR, "guard-live.json")
LOG_PATH = os.path.expanduser("~/Library/Logs/agy-watchdog.log")

APP_EXEC_RE = re.compile(r"\.app/Contents/MacOS/([^/\n]+?)(?:\s+-|\s+/|$)")
REDIRECT_FILE_RE = re.compile(r"(?<![02-9&>])(?:1|&)?>>?\s*['\"]?(/[^\s'\"|;&<>]+)['\"]?")
SILENT_ALLOW_RE = re.compile(
    r"(?:\bAGY_ALLOW_SILENT=1\b|#\s*allow-silent\b|"
    r"(?:^|[;&|(\n]\s*)(?:ssh|scp|rsync|pi-worker)\b|"
    r"\bgh\s+(?:run\s+watch|pr\s+checks\b[^\n]*--watch)|"
    r"\bkubectl\s+(?:rollout\s+status|wait)\b|"
    r"\b(?:terraform|tofu)\s+(?:apply|plan)\b|"
    r"\b(?:pulumi\s+up|fly(?:ctl)?\s+deploy|wrangler\s+deploy|vercel\s+deploy|docker\s+(?:push|pull))\b)"
)
DIGITS_RE = re.compile(r"\d+")


class MachTimebaseInfo(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


class RUsageInfoV4(ctypes.Structure):
    _fields_ = [
        ("ri_uuid", ctypes.c_uint8 * 16),
        ("ri_user_time", ctypes.c_uint64),
        ("ri_system_time", ctypes.c_uint64),
        ("ri_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_interrupt_wkups", ctypes.c_uint64),
        ("ri_pageins", ctypes.c_uint64),
        ("ri_wired_size", ctypes.c_uint64),
        ("ri_resident_size", ctypes.c_uint64),
        ("ri_phys_footprint", ctypes.c_uint64),
        ("ri_proc_start_abstime", ctypes.c_uint64),
        ("ri_proc_exit_abstime", ctypes.c_uint64),
        ("ri_child_user_time", ctypes.c_uint64),
        ("ri_child_system_time", ctypes.c_uint64),
        ("ri_child_pkg_idle_wkups", ctypes.c_uint64),
        ("ri_child_interrupt_wkups", ctypes.c_uint64),
        ("ri_child_pageins", ctypes.c_uint64),
        ("ri_child_elapsed_abstime", ctypes.c_uint64),
        ("ri_diskio_bytesread", ctypes.c_uint64),
        ("ri_diskio_byteswritten", ctypes.c_uint64),
        ("ri_cpu_time_qos_default", ctypes.c_uint64),
        ("ri_cpu_time_qos_maintenance", ctypes.c_uint64),
        ("ri_cpu_time_qos_background", ctypes.c_uint64),
        ("ri_cpu_time_qos_utility", ctypes.c_uint64),
        ("ri_cpu_time_qos_legacy", ctypes.c_uint64),
        ("ri_cpu_time_qos_user_initiated", ctypes.c_uint64),
        ("ri_cpu_time_qos_user_interactive", ctypes.c_uint64),
        ("ri_billed_system_time", ctypes.c_uint64),
        ("ri_serviced_system_time", ctypes.c_uint64),
        ("ri_logical_writes", ctypes.c_uint64),
        ("ri_lifetime_max_phys_footprint", ctypes.c_uint64),
        ("ri_instructions", ctypes.c_uint64),
        ("ri_cycles", ctypes.c_uint64),
        ("ri_billed_energy", ctypes.c_uint64),
        ("ri_serviced_energy", ctypes.c_uint64),
        ("ri_interval_max_phys_footprint", ctypes.c_uint64),
        ("ri_runnable_time", ctypes.c_uint64),
    ]


_LIB = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
_LIB.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
_LIB.proc_pid_rusage.restype = ctypes.c_int
_LIB.sysctl.argtypes = [
    ctypes.POINTER(ctypes.c_int),
    ctypes.c_uint,
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_size_t),
    ctypes.c_void_p,
    ctypes.c_size_t,
]
_LIB.sysctl.restype = ctypes.c_int

_TB = MachTimebaseInfo()
_LIB.mach_timebase_info(ctypes.byref(_TB))
_TICK_TO_SEC = (_TB.numer / _TB.denom) / 1e9 if _TB.denom else 1e-9


def pid_rusage(pid: int) -> tuple[int, float] | None:
    info = RUsageInfoV4()
    if _LIB.proc_pid_rusage(pid, 4, ctypes.byref(info)) != 0:
        return None
    cpu_sec = (info.ri_user_time + info.ri_system_time) * _TICK_TO_SEC
    return int(info.ri_diskio_byteswritten), cpu_sec


def parse_procargs2_env(raw: bytes) -> dict[str, str]:
    """Extract only ANTIGRAVITY_* metadata keys from raw KERN_PROCARGS2 bytes."""
    if len(raw) < 8:
        return {}
    argc = struct.unpack_from("i", raw, 0)[0]
    if argc < 0 or argc > 65536:
        return {}
    pos = raw.find(b"\x00", 4)
    if pos < 0:
        return {}
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    for _ in range(argc):
        nxt = raw.find(b"\x00", pos)
        if nxt < 0:
            return {}
        pos = nxt + 1
    wanted = (
        b"ANTIGRAVITY_SOURCE_METADATA=",
        b"ANTIGRAVITY_CONVERSATION_ID=",
        b"ANTIGRAVITY_ROOT_CONVERSATION_ID=",
        b"ANTIGRAVITY_APP_DATA_DIR=",
    )
    out: dict[str, str] = {}
    while pos < len(raw):
        end = raw.find(b"\x00", pos)
        if end == -1 or end == pos:
            break
        item = raw[pos:end]
        pos = end + 1
        if item.startswith(wanted):
            k, v = item.decode("utf-8", "replace").split("=", 1)
            out[k] = v
            if len(out) == len(wanted):
                break
    return out


def read_agy_env(pid: int) -> dict[str, str]:
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    sz = ctypes.c_size_t(0)
    if _LIB.sysctl(mib, 3, None, ctypes.byref(sz), None, 0) != 0 or sz.value <= 0:
        return {}
    buf = ctypes.create_string_buffer(sz.value + 4096)
    out_sz = ctypes.c_size_t(len(buf))
    if _LIB.sysctl(mib, 3, buf, ctypes.byref(out_sz), None, 0) != 0:
        return {}
    return parse_procargs2_env(buf.raw[: out_sz.value])


@dataclass
class TaskMeta:
    conv_id: str
    root_id: str
    step_index: int | None
    cmdline: str
    is_daemon: bool
    notif_sec: int | None
    app_data_dir: str
    task_log: str
    redirect_log: str

    @property
    def is_subagent(self) -> bool:
        return bool(self.conv_id and self.root_id and self.conv_id != self.root_id)

    @property
    def task_label(self) -> str:
        return f"task-{self.step_index}" if self.step_index is not None else "command"


@dataclass
class TrackedTask:
    pgid: int
    root_pid: int
    agy_pid: int | None
    meta: TaskMeta
    first_seen: float
    last_active: float
    last_log_sig: tuple[int, float, int, float] | None = None
    last_cpu_sec: float | None = None
    last_cpu_at: float = 0.0
    last_task_log_size: int = 0
    warned: bool = False
    orphan_since: float | None = None


def extract_redirect_log(cmdline: str) -> str:
    for m in REDIRECT_FILE_RE.finditer(cmdline):
        target = m.group(1)
        if target and target != "/dev/null" and target.startswith("/"):
            return target
    return ""


def parse_task_meta(env: dict[str, str], fallback_args: str) -> TaskMeta | None:
    conv = env.get("ANTIGRAVITY_CONVERSATION_ID", "")
    root = env.get("ANTIGRAVITY_ROOT_CONVERSATION_ID", "") or conv
    app_dir = env.get("ANTIGRAVITY_APP_DATA_DIR") or os.path.expanduser("~/.gemini/antigravity-cli")
    step_index: int | None = None
    cmdline = fallback_args
    is_daemon = False
    notif_sec: int | None = None

    raw_meta = env.get("ANTIGRAVITY_SOURCE_METADATA")
    if raw_meta:
        try:
            meta = json.loads(raw_meta)
            conv = meta.get("conversationId") or conv
            root = meta.get("rootConversationId") or root or conv
            si = meta.get("stepIndex")
            if isinstance(si, int):
                step_index = si
            tc = (meta.get("tool") or {}).get("toolCall") or {}
            if tc.get("name") and tc.get("name") != "run_command":
                return None
            args_raw = tc.get("argumentsJson")
            if args_raw:
                args = json.loads(args_raw)
                cmdline = args.get("CommandLine") or cmdline
                is_daemon = bool(args.get("IsDaemon"))
                ns = args.get("NotificationTimeoutSeconds")
                if isinstance(ns, (int, float)) and ns > 0:
                    notif_sec = int(ns)
        except Exception:
            pass

    if not conv:
        return None
    task_log = (
        os.path.join(app_dir, "brain", conv, ".system_generated", "tasks", f"task-{step_index}.log")
        if conv and step_index is not None
        else ""
    )
    return TaskMeta(
        conv_id=conv,
        root_id=root,
        step_index=step_index,
        cmdline=cmdline,
        is_daemon=is_daemon,
        notif_sec=notif_sec,
        app_data_dir=app_dir,
        task_log=task_log,
        redirect_log=extract_redirect_log(cmdline),
    )


def wall_limit_sec(meta: TaskMeta) -> int:
    base = SUBAGENT_MAX_SEC if meta.is_subagent else MAIN_MAX_SEC
    if meta.notif_sec and meta.notif_sec > 0:
        return min(CEILING_MAX_SEC, max(base, meta.notif_sec * 2))
    return base


def may_run_silent(cmdline: str) -> bool:
    return bool(SILENT_ALLOW_RE.search(cmdline))


def is_repetitive_tail(path: str) -> bool:
    try:
        size = os.path.getsize(path)
        if size < SUBAGENT_LOOP_BYTES:
            return False
        with open(path, "rb") as fh:
            fh.seek(max(0, size - 16384))
            chunk = fh.read().decode("utf-8", "replace")
    except OSError:
        return False
    lines = [ln.strip() for ln in chunk.splitlines() if ln.strip()][-50:]
    if len(lines) < 30:
        return False
    norm = [DIGITS_RE.sub("0", ln)[:120] for ln in lines]
    return (len(set(norm)) / len(norm)) < 0.15


def proc_name_from_args(args: str) -> str:
    m = APP_EXEC_RE.search(args)
    if m:
        return m.group(1).strip()
    first = args.split(None, 1)[0] if args else ""
    return os.path.basename(first).lstrip("-")


def list_user_procs() -> dict[int, tuple[int, int, str, str]]:
    uid = str(os.getuid())
    try:
        out = subprocess.check_output(
            ["ps", "-u", uid, "-o", "pid=,ppid=,pgid=,args="],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    except Exception:
        return {}
    procs: dict[int, tuple[int, int, str, str]] = {}
    for line in out.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
            pgid = int(parts[2])
        except ValueError:
            continue
        args = parts[3]
        procs[pid] = (ppid, pgid, proc_name_from_args(args), args)
    return procs


def tree_pids_for(
    root_pid: int,
    pgid: int,
    procs: dict[int, tuple[int, int, str, str]],
    skip: set[int],
) -> set[int]:
    children: dict[int, list[int]] = {}
    seeds: list[int] = [root_pid]
    for pid, (ppid, p_pgid, _, _) in procs.items():
        children.setdefault(ppid, []).append(pid)
        if p_pgid == pgid and pid != root_pid:
            seeds.append(pid)
    found: set[int] = set()
    stack = seeds
    while stack:
        p = stack.pop()
        if p in found or p in skip:
            continue
        found.add(p)
        stack.extend(children.get(p, ()))
    return found


def group_cpu_seconds(
    pgid: int,
    tree_pids: set[int],
    procs: dict[int, tuple[int, int, str, str]],
) -> float | None:
    targets = set(tree_pids)
    for pid, (_, p_pgid, _, _) in procs.items():
        if p_pgid == pgid:
            targets.add(pid)
    total = 0.0
    matched = 0
    for pid in targets:
        ru = pid_rusage(pid)
        if ru is not None:
            total += ru[1]
            matched += 1
    return total if matched > 0 else None


def kill_process_group(
    pgid: int,
    tree_pids: set[int],
    protected: set[int],
    sigkill_delay: float = SIGKILL_DELAY_SEC,
) -> list[int]:
    killed: list[int] = []
    my_pgid = os.getpgrp()
    can_pgid = pgid > 1 and pgid != my_pgid and pgid not in protected
    if can_pgid:
        try:
            os.killpg(pgid, signal.SIGTERM)
            killed.append(pgid)
        except OSError:
            pass
    extras = [p for p in tree_pids if p > 1 and p not in protected and p != pgid]
    for p in extras:
        try:
            os.kill(p, signal.SIGTERM)
            killed.append(p)
        except OSError:
            pass

    def escalate() -> None:
        if can_pgid:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except OSError:
                pass
        for p in extras:
            try:
                os.kill(p, signal.SIGKILL)
            except OSError:
                pass

    if killed and sigkill_delay > 0:
        t = threading.Timer(sigkill_delay, escalate)
        t.daemon = True
        t.start()
    return killed


def atomic_write_json(path: str, data: object) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def record_guard_event(conv_id: str, root_id: str, event: dict, events_dir: str = EVENTS_DIR) -> None:
    if not conv_id:
        return
    os.makedirs(events_dir, exist_ok=True)
    now = time.time()
    try:
        for entry in os.scandir(events_dir):
            if entry.name.endswith(".json"):
                try:
                    if now - entry.stat().st_mtime > 86400:
                        os.unlink(entry.path)
                except OSError:
                    pass
    except OSError:
        pass

    targets = [(conv_id, {**event, "scope": "self"})]
    if root_id and root_id != conv_id:
        targets.append((root_id, {**event, "scope": "subagent", "subagentId": conv_id}))

    for target_conv, payload in targets:
        if not re.match(r"^[A-Za-z0-9._-]+$", target_conv):
            continue
        p = os.path.join(events_dir, f"{target_conv}.json")
        existing: list[dict] = []
        try:
            with open(p, encoding="utf-8") as fh:
                loaded = json.loads(fh.read())
            if isinstance(loaded, list):
                existing = loaded
        except (OSError, ValueError):
            pass
        existing.append(payload)
        atomic_write_json(p, existing[-10:])


def notify(title: str, message: str) -> None:
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(f"[{ts}] {title}: {message}\n")
    except OSError:
        pass
    esc = lambda s: " ".join(s.split()).replace("\\", "\\\\").replace('"', '\\"')
    script = f'display notification "{esc(message)}" with title "{esc(title)}"'
    try:
        subprocess.run(
            ["osascript", "-e", script],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    except Exception:
        pass


def conversation_idle_or_killed(app_data_dir: str, conv_id: str) -> bool:
    if not conv_id:
        return False
    db = os.path.join(app_data_dir, "conversation_summaries.db")
    if not os.path.exists(db):
        return False
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1.0)
        try:
            row = con.execute(
                "SELECT status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?",
                (conv_id,),
            ).fetchone()
        finally:
            con.close()
        if not row:
            return False
        status, not_idle, killed = row
        return bool(killed) or (status == "CASCADE_RUN_STATUS_IDLE" and not not_idle)
    except Exception:
        return False


def stat_file(path: str) -> tuple[int, float]:
    if not path:
        return 0, 0.0
    try:
        st = os.stat(path)
        return int(st.st_size), float(st.st_mtime)
    except OSError:
        return 0, 0.0


def scan_hot_task_logs(now: float) -> dict[str, tuple[int, float]]:
    found: dict[str, tuple[int, float]] = {}
    for root in BRAIN_DIRS:
        if not os.path.isdir(root):
            continue
        try:
            sessions = list(os.scandir(root))
        except OSError:
            continue
        for sess in sessions:
            if not sess.is_dir(follow_symlinks=False):
                continue
            tasks_dir = os.path.join(sess.path, ".system_generated", "tasks")
            if not os.path.isdir(tasks_dir):
                continue
            try:
                entries = list(os.scandir(tasks_dir))
            except OSError:
                continue
            for entry in entries:
                if not entry.name.startswith("task-") or not entry.name.endswith(".log"):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if now - st.st_mtime <= 60 and st.st_size >= TASK_LOG_GROW_BYTES:
                    found[entry.path] = (st.st_size, st.st_mtime)
    return found


def delta_over(samples: deque[tuple[float, int]], now: float, window_sec: float) -> int:
    if len(samples) < 2:
        return 0
    latest_w = samples[-1][1]
    cutoff = now - window_sec
    base_w = samples[0][1]
    for ts, w in samples:
        if ts >= cutoff:
            base_w = w
            break
    return max(0, latest_w - base_w)


def short_cmd(cmdline: str, max_len: int = 80) -> str:
    one = " ".join(cmdline.split())
    return f"{one[: max_len - 1]}…" if len(one) > max_len else one


def format_elapsed(sec: float) -> str:
    s = int(max(0, sec))
    m, rem = divmod(s, 60)
    h, m = divmod(m, 60)
    if h:
        return f"{h}h {m}m"
    if m:
        return f"{m}m {rem}s"
    return f"{rem}s"


class Watchdog:
    def __init__(
        self,
        dry_run: bool = False,
        events_dir: str = EVENTS_DIR,
        live_path: str = LIVE_PATH,
    ) -> None:
        self.dry_run = dry_run
        self.events_dir = events_dir
        self.live_path = live_path
        self.disk_history: dict[int, deque[tuple[float, int]]] = {}
        self.tracked: dict[int, TrackedTask] = {}
        self.env_cache: dict[int, TaskMeta | None] = {}
        self.hot_log_sizes: dict[str, int] = {}
        self.cooldowns: dict[str, float] = {}
        self.killed_pgids: dict[int, float] = {}
        self.recent_kills: deque[tuple[float, str, str, str]] = deque(maxlen=20)
        self.last_poll_at: float | None = None
        self.last_live_json: str = "__stale__" if (not dry_run and os.path.exists(live_path)) else ""
        self.has_active_tasks: bool = False

    def _can_fire(self, key: str, now: float, cooldown: float) -> bool:
        last = self.cooldowns.get(key)
        if last is not None and now - last < cooldown:
            return False
        self.cooldowns[key] = now
        return True

    def _get_meta(self, pid: int, args: str) -> TaskMeta | None:
        if pid not in self.env_cache:
            self.env_cache[pid] = parse_task_meta(read_agy_env(pid), args)
        return self.env_cache[pid]

    def _kill_task(
        self,
        task: TrackedTask,
        reason_code: str,
        reason_text: str,
        procs: dict[int, tuple[int, int, str, str]],
        protected: set[int],
        now: float,
        events: list[str],
    ) -> None:
        elapsed = now - task.first_seen
        tree = tree_pids_for(task.root_pid, task.pgid, procs, protected)
        if not self.dry_run:
            kill_process_group(task.pgid, tree, protected)
        cmd_s = short_cmd(task.meta.cmdline)
        msg = (
            f"{task.meta.task_label} ({cmd_s}) stopped after {format_elapsed(elapsed)}: "
            f"{reason_text}"
        )
        events.append(msg)
        self.recent_kills.append((now, task.meta.conv_id, task.meta.root_id, reason_code))
        if not self.dry_run:
            record_guard_event(
                task.meta.conv_id,
                task.meta.root_id,
                {
                    "kind": "killed",
                    "reasonCode": reason_code,
                    "reason": reason_text,
                    "task": task.meta.task_label,
                    "command": cmd_s,
                    "elapsedSec": int(elapsed),
                    "ts": int(now),
                },
                events_dir=self.events_dir,
            )
            notify("agy Watchdog", msg)
        self.tracked.pop(task.pgid, None)
        self.killed_pgids[task.pgid] = now

    def _update_live_file(self, now: float) -> None:
        while self.recent_kills and now - self.recent_kills[0][0] > RECENT_KILL_DISPLAY_SEC:
            self.recent_kills.popleft()

        by_root: dict[str, dict] = {}
        for task in self.tracked.values():
            if task.meta.is_daemon:
                continue
            elapsed = int(now - task.first_seen)
            if elapsed < STATUS_SHOW_SEC:
                continue
            key = task.meta.root_id or task.meta.conv_id
            if not key:
                continue
            slot = by_root.setdefault(
                key,
                {"maxSec": 0, "warnCount": 0, "subagentMaxSec": 0, "subagentWarnCount": 0, "killCount": 0},
            )
            mins_sec = (elapsed // 60) * 60
            slot["maxSec"] = max(slot["maxSec"], mins_sec)
            if elapsed >= SUBAGENT_WARN_SEC:
                slot["warnCount"] += 1
            if task.meta.is_subagent:
                slot["subagentMaxSec"] = max(slot["subagentMaxSec"], mins_sec)
                if elapsed >= SUBAGENT_WARN_SEC:
                    slot["subagentWarnCount"] += 1

        for _, conv_id, root_id, _ in self.recent_kills:
            key = root_id or conv_id
            if not key:
                continue
            slot = by_root.setdefault(
                key,
                {"maxSec": 0, "warnCount": 0, "subagentMaxSec": 0, "subagentWarnCount": 0, "killCount": 0},
            )
            slot["killCount"] += 1

        if not by_root:
            if self.last_live_json:
                try:
                    os.unlink(self.live_path)
                except OSError:
                    pass
                self.last_live_json = ""
            return

        payload = json.dumps({"byRoot": by_root}, sort_keys=True)
        if payload != self.last_live_json and not self.dry_run:
            atomic_write_json(self.live_path, {"byRoot": by_root, "ts": int(now)})
            self.last_live_json = payload

    def poll(self) -> dict:
        now = time.time()
        slept = self.last_poll_at is not None and (now - self.last_poll_at >= SLEEP_JUMP_SEC)
        self.last_poll_at = now

        procs = list_user_procs()
        live_pids = set(procs)
        live_pgids = {pgid for _, pgid, _, _ in procs.values()}
        for dead in list(self.disk_history):
            if dead not in live_pids:
                del self.disk_history[dead]
        for dead in list(self.env_cache):
            if dead not in live_pids:
                del self.env_cache[dead]
        for key, ts in list(self.cooldowns.items()):
            if now - ts >= ALERT_COOLDOWN_SEC:
                del self.cooldowns[key]
        for pgid, ts in list(self.killed_pgids.items()):
            if now - ts >= 15:
                del self.killed_pgids[pgid]
        for pgid in list(self.tracked):
            if pgid not in live_pgids and self.tracked[pgid].root_pid not in live_pids:
                del self.tracked[pgid]

        agy_pids = {
            pid for pid, (_, _, comm, args) in procs.items()
            if comm == "agy" or "/antigravity-cli/bin/" in (args.split(None, 1)[0] if args else "")
        }
        protected = agy_pids | {os.getpid(), os.getpgrp(), 1}
        events: list[str] = []

        # 1. Discover active agy command children
        for pid, (ppid, pgid, _, args) in procs.items():
            if ppid not in agy_pids:
                continue
            if any(s in args for s in SAFE_SUBSTRINGS):
                continue
            if pgid in self.tracked or pgid in self.killed_pgids:
                continue
            meta = self._get_meta(pid, args)
            if meta is None:
                continue
            self.tracked[pgid] = TrackedTask(
                pgid=pgid,
                root_pid=pid,
                agy_pid=ppid,
                meta=meta,
                first_seen=now,
                last_active=now,
                last_cpu_at=now,
            )

        self.has_active_tasks = bool(self.tracked)

        # 2. Evaluate each tracked command (L1 wall, L2 idle+CPU, endless loop, orphan daemon)
        for pgid, task in list(self.tracked.items()):
            if slept:
                task.last_active = now
                task.last_cpu_at = now

            tree = tree_pids_for(task.root_pid, pgid, procs, protected)
            elapsed = now - task.first_seen

            # Check log size & output activity (applies to daemons too for SSD protection)
            t_sz, t_mt = stat_file(task.meta.task_log)
            r_sz, r_mt = stat_file(task.meta.redirect_log)
            sig = (t_sz, t_mt, r_sz, r_mt)
            output_changed = task.last_log_sig is not None and sig != task.last_log_sig
            task.last_log_sig = sig
            if output_changed:
                task.last_active = now

            if task.meta.task_log and t_sz >= TASK_LOG_GROW_BYTES:
                growing = t_sz > task.last_task_log_size and task.last_task_log_size > 0
                hard_hit = t_sz >= TASK_LOG_HARD_BYTES and (now - t_mt <= 15)
                if growing or hard_hit:
                    self._kill_task(
                        task,
                        "task_log_cap",
                        f"task log reached {t_sz / 1e6:.1f} MB while active (SSD write-amplification guard)",
                        procs,
                        protected,
                        now,
                        events,
                    )
                    continue

            # Check orphan subagent daemon
            if task.meta.is_daemon:
                task.last_task_log_size = t_sz
                if task.meta.is_subagent:
                    agy_gone = task.agy_pid is not None and task.agy_pid not in agy_pids
                    sub_done = agy_gone or (
                        conversation_idle_or_killed(task.meta.app_data_dir, task.meta.conv_id)
                        and conversation_idle_or_killed(task.meta.app_data_dir, task.meta.root_id)
                    )
                    if sub_done:
                        task.orphan_since = task.orphan_since or now
                        if now - task.orphan_since >= ORPHAN_DAEMON_GRACE_SEC:
                            self._kill_task(
                                task,
                                "orphan_daemon",
                                "orphaned subagent daemon left running after session finished",
                                procs,
                                protected,
                                now,
                                events,
                            )
                    else:
                        task.orphan_since = None
                continue

            # L1: Hard wall-clock cap
            limit = wall_limit_sec(task.meta)
            if elapsed >= limit:
                self._kill_task(
                    task,
                    "wall_timeout",
                    f"hit {limit // 60}m wall-clock limit (non-daemon commands cannot run unbounded)",
                    procs,
                    protected,
                    now,
                    events,
                )
                continue

            # Slow endless repetitive output in subagents
            if (
                task.meta.is_subagent
                and task.meta.task_log
                and t_sz > task.last_task_log_size
                and t_sz >= SUBAGENT_LOOP_BYTES
                and elapsed >= SUBAGENT_LOOP_GROW_SEC
                and is_repetitive_tail(task.meta.task_log)
            ):
                self._kill_task(
                    task,
                    "endless_output",
                    f"endless repetitive output ({t_sz / 1e6:.1f} MB over {format_elapsed(elapsed)})",
                    procs,
                    protected,
                    now,
                    events,
                )
                continue
            task.last_task_log_size = t_sz

            # L2: Idle kill (no output AND no CPU for IDLE_KILL_SEC)
            if IDLE_KILL_SEC > 0 and not may_run_silent(task.meta.cmdline):
                cpu_now = group_cpu_seconds(pgid, tree, procs)
                if cpu_now is not None:
                    if task.last_cpu_sec is not None:
                        dt_cpu = max(now - task.last_cpu_at, 0.0)
                        if abs(cpu_now - task.last_cpu_sec) > dt_cpu * CPU_ALIVE_CORE_FRACTION:
                            task.last_active = now
                    task.last_cpu_sec = cpu_now
                    task.last_cpu_at = now
                if now - task.last_active >= IDLE_KILL_SEC:
                    self._kill_task(
                        task,
                        "idle_kill",
                        f"no output and no CPU activity for {IDLE_KILL_SEC}s (hung process)",
                        procs,
                        protected,
                        now,
                        events,
                    )
                    continue

            # Early subagent warning to main agent at SUBAGENT_WARN_SEC
            if task.meta.is_subagent and not task.warned and elapsed >= SUBAGENT_WARN_SEC:
                task.warned = True
                cmd_s = short_cmd(task.meta.cmdline)
                msg = f"subagent {task.meta.conv_id[:8]} still waiting on {task.meta.task_label} ({cmd_s}) after {format_elapsed(elapsed)}"
                events.append(msg)
                if not self.dry_run and task.meta.root_id:
                    record_guard_event(
                        task.meta.root_id,
                        task.meta.root_id,
                        {
                            "kind": "subagent_slow",
                            "subagentId": task.meta.conv_id,
                            "task": task.meta.task_label,
                            "command": cmd_s,
                            "elapsedSec": int(elapsed),
                            "ts": int(now),
                        },
                        events_dir=self.events_dir,
                    )

        # 3. Disk-write monitoring (agy burst + Mac-wide alerts)
        for pid, (_, _, comm, _) in procs.items():
            ru = pid_rusage(pid)
            if ru is None:
                continue
            written = ru[0]
            dq = self.disk_history.setdefault(pid, deque(maxlen=260))
            dq.append((now, written))

            if pid in agy_pids:
                d30 = delta_over(dq, now, 35)
                if d30 >= AGY_BURST_BYTES_30S and self._can_fire(f"agy-burst:{pid}", now, AGY_COOLDOWN_SEC):
                    candidates = [
                        t for t in self.tracked.values()
                        if t.agy_pid == pid and (not t.meta.is_daemon or t.last_task_log_size >= TASK_LOG_GROW_BYTES)
                    ]
                    if candidates:
                        hottest = max(candidates, key=lambda t: t.last_task_log_size)
                        self._kill_task(
                            hottest,
                            "ssd_burst",
                            f"agy PID {pid} wrote {d30 / 1e6:.0f} MB in 30s",
                            procs,
                            protected,
                            now,
                            events,
                        )
                    else:
                        msg = f"agy PID {pid} wrote {d30 / 1e6:.0f} MB in 30s; no non-daemon command children running"
                        events.append(msg)
                        if not self.dry_run:
                            notify("agy Watchdog", msg)
                continue

            d5m = delta_over(dq, now, 300)
            if d5m >= MAC_ALERT_5M_BYTES and self._can_fire(f"5m:{pid}", now, ALERT_COOLDOWN_SEC):
                msg = f"{comm} (PID {pid}) wrote {d5m / 1e9:.2f} GB in 5 minutes"
                events.append(msg)
                if not self.dry_run:
                    notify("SSD Watchdog", msg)

            d60m = delta_over(dq, now, 3600)
            if d60m >= MAC_ALERT_60M_BYTES and self._can_fire(f"60m:{pid}", now, ALERT_COOLDOWN_SEC):
                msg = f"{comm} (PID {pid}) wrote {d60m / 1e9:.2f} GB in the last hour"
                events.append(msg)
                if not self.dry_run:
                    notify("SSD Watchdog", msg)

        # 4. Fallback hot task-log scan (catches commands whose env metadata wasn't readable)
        hot_logs = scan_hot_task_logs(now)
        tracked_logs = {t.meta.task_log for t in self.tracked.values() if t.meta.task_log}
        for path, (sz, mtime) in hot_logs.items():
            if path in tracked_logs:
                continue
            prev = self.hot_log_sizes.get(path)
            growing = prev is not None and sz > prev
            hard_hit = sz >= TASK_LOG_HARD_BYTES and (now - mtime <= 15)
            if (growing or hard_hit) and self._can_fire(f"log:{path}", now, AGY_COOLDOWN_SEC):
                msg = f"{os.path.basename(path)} hit {sz / 1e6:.1f} MB while active (untracked task)"
                events.append(msg)
                if not self.dry_run:
                    notify("agy Watchdog", msg)
        self.hot_log_sizes = {p: sz for p, (sz, _) in hot_logs.items()}

        self._update_live_file(now)
        return {
            "procs_monitored": len(self.disk_history),
            "agy_pids": sorted(agy_pids),
            "tracked_tasks": len(self.tracked),
            "hot_task_logs": len(hot_logs),
            "events": events,
        }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    wd = Watchdog(dry_run=args.dry_run)
    if args.once:
        print(json.dumps(wd.poll()))
        return

    stop_event = threading.Event()

    def handle_stop(_signum, _frame) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    while not stop_event.is_set():
        try:
            wd.poll()
        except Exception:
            pass
        stop_event.wait(ACTIVE_POLL_SEC if wd.has_active_tasks else IDLE_POLL_SEC)


if __name__ == "__main__":
    main()
