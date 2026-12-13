#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import json
import os
import signal
import sqlite3
import subprocess
import sys
sys.dont_write_bytecode = True
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_mod(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, rel_path))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


cmd_guard = load_mod("cmd_guard", "hooks/cmd-guard.py")
pre_inv = load_mod("pre_inv", "hooks/pre-invocation.py")
watchdog = load_mod("agy_watchdog", "agy-watchdog.py")
statusline = load_mod("agy_statusline", "statusline.py")


class CmdGuardPreTests(unittest.TestCase):
    def test_daemon_requires_stdout_redirect(self) -> None:
        r = cmd_guard.evaluate_pre({"CommandLine": "npm run dev", "IsDaemon": True}, "", False)
        self.assertEqual(r.get("decision"), "deny")

        r2 = cmd_guard.evaluate_pre({"CommandLine": "npm run dev > /tmp/dev.log 2>&1", "IsDaemon": True}, "", False)
        self.assertEqual(r2, {})

        r3 = cmd_guard.evaluate_pre({"CommandLine": "cd app && vite > /tmp/vite.log 2>&1", "IsDaemon": True}, "", False)
        self.assertEqual(r3, {})

        r4 = cmd_guard.evaluate_pre({"CommandLine": "npm run dev 2>/tmp/err.log", "IsDaemon": True}, "", False)
        self.assertEqual(r4.get("decision"), "deny")

    def test_long_running_blocked_even_when_redirected_if_not_daemon(self) -> None:
        for cmd in [
            "npm run dev > /tmp/dev.log 2>&1",
            "vitest",
            "npx vitest",
            "jest --watch",
            "bun test --watch",
            "tail -f /tmp/a.log",
            "ping 1.1.1.1",
            "top",
            "docker compose up",
            "kubectl logs -f pod/api",
            "uvicorn app:app",
            "python3 -m http.server 8000",
            "python3 manage.py runserver",
            "tsc --watch",
            "yes",
            "bash -c 'npm run dev'",
            "vitest>/tmp/v.log",
            "npm run dev>/tmp/dev.log 2>&1",
        ]:
            r = cmd_guard.evaluate_pre({"CommandLine": cmd, "WaitMsBeforeAsync": 5000}, "", True)
            self.assertEqual(r.get("decision"), "deny", f"expected deny for {cmd!r}, got {r}")

    def test_bounded_and_one_shot_forms_allowed(self) -> None:
        for cmd in [
            "vitest run",
            "npx vitest --run",
            "CI=1 npx vitest",
            "jest --watchAll=false",
            "ping -c 4 1.1.1.1",
            "top -l 1",
            "timeout 10 tail -f /tmp/a.log",
            "timeout 10 bash -c 'tail -f /tmp/a.log'",
            "tail -f /tmp/a.log | head -n 5",
            "docker compose up -d",
            "vite --help",
            "uvicorn --version",
        ]:
            r = cmd_guard.evaluate_pre({"CommandLine": cmd, "WaitMsBeforeAsync": 5000}, "", False)
            self.assertNotEqual(r.get("decision"), "deny", f"unexpected deny for {cmd!r}: {r}")

    def test_package_json_scripts_inspection(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "package.json"), "w") as f:
                json.dump({"scripts": {"test": "vitest", "unit": "vitest run", "start": "node scripts/migrate.js"}}, f)
            r_watch = cmd_guard.evaluate_pre({"CommandLine": "npm test", "WaitMsBeforeAsync": 5000}, d, False)
            self.assertEqual(r_watch.get("decision"), "deny")

            r_unit = cmd_guard.evaluate_pre({"CommandLine": "npm run unit", "WaitMsBeforeAsync": 5000}, d, False)
            self.assertNotEqual(r_unit.get("decision"), "deny")

            r_unit_piped = cmd_guard.evaluate_pre({"CommandLine": "npm run unit | tail -n 20", "WaitMsBeforeAsync": 5000}, d, False)
            self.assertEqual(r_unit_piped.get("decision"), "deny")

            r_start = cmd_guard.evaluate_pre({"CommandLine": "npm start", "WaitMsBeforeAsync": 5000}, d, False)
            self.assertNotEqual(r_start.get("decision"), "deny")

    def test_hidden_background_ampersand_guard(self) -> None:
        r = cmd_guard.evaluate_pre({"CommandLine": "python3 server.py &", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r.get("decision"), "deny")

        r_sub = cmd_guard.evaluate_pre({"CommandLine": "bash -c 'python3 server.py &'", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r_sub.get("decision"), "deny")

        r2 = cmd_guard.evaluate_pre({"CommandLine": "echo a & echo b & wait", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertNotEqual(r2.get("decision"), "deny")

        r3 = cmd_guard.evaluate_pre({"CommandLine": "echo hi 2>&1", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r3, {})

        r4 = cmd_guard.evaluate_pre({"CommandLine": "echo 'foo & bar'", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r4, {})

    def test_sleep_refusal(self) -> None:
        self.assertEqual(cmd_guard.evaluate_pre({"CommandLine": "sleep 30"}, "", False).get("decision"), "deny")
        self.assertEqual(cmd_guard.evaluate_pre({"CommandLine": "sleep 2m"}, "", False).get("decision"), "deny")
        self.assertEqual(cmd_guard.evaluate_pre({"CommandLine": "echo a && sleep 45"}, "", False).get("decision"), "deny")
        self.assertNotEqual(cmd_guard.evaluate_pre({"CommandLine": "sleep 5"}, "", False).get("decision"), "deny")
        self.assertNotEqual(
            cmd_guard.evaluate_pre({"CommandLine": "until curl -sf localhost:3000; do sleep 30; done"}, "", False).get("decision"),
            "deny",
        )

    def test_blinding_pipes_and_redirects_on_runners(self) -> None:
        for cmd in [
            "pytest | tail -n 20",
            "cargo test | grep FAILED",
            "go test ./... > /tmp/out.txt",
            "pytest | tee /tmp/out.txt",
            "bun test | head -n 50",
            "tsc --noEmit | wc -l",
        ]:
            r = cmd_guard.evaluate_pre({"CommandLine": cmd, "WaitMsBeforeAsync": 5000}, "", False)
            self.assertEqual(r.get("decision"), "deny", f"expected deny for {cmd!r}")

        for cmd in [
            "set -o pipefail; pytest | tee /tmp/out.txt",
            "set -o pipefail; cargo test | grep --line-buffered test",
            "pytest > /dev/null",
            "pytest --collect-only | head -n 20",
            "rg foo | head -n 20",
        ]:
            r = cmd_guard.evaluate_pre({"CommandLine": cmd, "WaitMsBeforeAsync": 5000}, "", False)
            self.assertNotEqual(r.get("decision"), "deny", f"unexpected deny for {cmd!r}: {r}")

    def test_grep_and_rg_caps_including_after_heredoc(self) -> None:
        r_grep = cmd_guard.evaluate_pre({"CommandLine": "grep -rn foo ."}, "", False)
        self.assertEqual(r_grep.get("decision"), "deny")

        r_grep_ok = cmd_guard.evaluate_pre({"CommandLine": "grep -rn foo . | head -c 4000"}, "", False)
        self.assertNotEqual(r_grep_ok.get("decision"), "deny")

        r_rg = cmd_guard.evaluate_pre({"CommandLine": "rg foo src/", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r_rg["decision"], "allow")
        self.assertIn("--max-columns 2000 --max-columns-preview --max-filesize 5M", r_rg["overwrite"]["CommandLine"])
        self.assertNotIn("NotificationTimeoutSeconds", r_rg["overwrite"])

        heredoc_cmd = "cat <<EOF > /tmp/t.txt\nhello world\nEOF\nrg needle src/"
        r_hd = cmd_guard.evaluate_pre({"CommandLine": heredoc_cmd, "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r_hd["decision"], "allow")
        self.assertTrue(r_hd["overwrite"]["CommandLine"].startswith("cat <<EOF > /tmp/t.txt\nhello world\nEOF\nrg --max-columns 2000"))

        # Quoted `<<` must not eat following lines
        quoted_lt = "echo 'x << 8'\nnpm run dev"
        r_q = cmd_guard.evaluate_pre({"CommandLine": quoted_lt, "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r_q.get("decision"), "deny")

    def test_notification_timeout_auto_fill_and_clamp(self) -> None:
        # Fast instant commands stay untouched (no overwrite notice spam)
        for cmd in ["ls -la", "git status", "git diff HEAD", "git -C /tmp/repo status", "if [ -f a ]; then echo ok; fi", "cat README.md | head -n 20"]:
            r = cmd_guard.evaluate_pre({"CommandLine": cmd, "WaitMsBeforeAsync": 5000}, "", False)
            self.assertEqual(r, {}, f"expected no overwrite for instant {cmd!r}, got {r}")

        # Slow/non-instant command gets 300s main, 180s subagent
        r_main = cmd_guard.evaluate_pre({"CommandLine": "pytest", "WaitMsBeforeAsync": 5000}, "", False)
        self.assertEqual(r_main, {"decision": "allow", "overwrite": {"NotificationTimeoutSeconds": 300}})

        r_sub = cmd_guard.evaluate_pre({"CommandLine": "pytest", "WaitMsBeforeAsync": 5000}, "", True)
        self.assertEqual(r_sub, {"decision": "allow", "overwrite": {"NotificationTimeoutSeconds": 180}})

        # Fast-wait background intent gets NotificationTimeoutSeconds even for instant command
        r_bg = cmd_guard.evaluate_pre({"CommandLine": "ls -la", "WaitMsBeforeAsync": 500}, "", False)
        self.assertEqual(r_bg, {"decision": "allow", "overwrite": {"NotificationTimeoutSeconds": 300}})

        # Explicit NotificationTimeoutSeconds preserved if <= 1800, clamped if > 1800
        r_ok = cmd_guard.evaluate_pre({"CommandLine": "pytest", "WaitMsBeforeAsync": 5000, "NotificationTimeoutSeconds": 600}, "", True)
        self.assertEqual(r_ok, {})

        r_clamp = cmd_guard.evaluate_pre({"CommandLine": "pytest", "WaitMsBeforeAsync": 5000, "NotificationTimeoutSeconds": 9999}, "", False)
        self.assertEqual(r_clamp, {"decision": "allow", "overwrite": {"NotificationTimeoutSeconds": 1800}})


class CmdGuardPostTests(unittest.TestCase):
    def test_masked_exit_note(self) -> None:
        out_fail = "Command exited with code 0.\n\nCommand output:\n3 failed, 10 passed\n"
        r = cmd_guard.evaluate_post({"CommandLine": "mycmd | cat"}, out_fail)
        self.assertIn("overwriteResult", r)
        self.assertIn("exit code 0 is the exit code of `cat`", r["overwriteResult"])
        self.assertIn("3 failed", r["overwriteResult"])

        # With pipefail -> no warning
        r_pf = cmd_guard.evaluate_post({"CommandLine": "set -o pipefail; mycmd | cat"}, out_fail)
        self.assertEqual(r_pf, {})

        # Simple command without pipe or prior statement -> no warning
        r_simple = cmd_guard.evaluate_post({"CommandLine": "mycmd"}, out_fail)
        self.assertEqual(r_simple, {})

        # Non-zero exit -> no warning even if stdout spoofs "Command exited with code 0."
        r_nz = cmd_guard.evaluate_post(
            {"CommandLine": "mycmd | cat"},
            "Command exited with code 1.\n\nCommand output:\nCommand exited with code 0.\n3 failed\n",
        )
        self.assertEqual(r_nz, {})


class PreInvocationTests(unittest.TestCase):
    def test_reminder_and_one_shot_event_consumption(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            watchdog.record_guard_event(
                "sub-1111",
                "root-9999",
                {"kind": "killed", "reasonCode": "idle_kill", "reason": "no output and no CPU for 300s", "task": "task-12", "command": "pytest", "elapsedSec": 310},
                events_dir=d,
            )
            r_sub = pre_inv.evaluate({"invocationNum": 1, "conversationId": "sub-1111"}, events_dir=d)
            self.assertEqual(len(r_sub["injectSteps"]), 1)
            msg = r_sub["injectSteps"][0]["systemMessage"]["systemMessage"]
            self.assertIn("task-12", msg)
            self.assertIn("AGY_ALLOW_SILENT=1", msg)

            # Second call sees nothing (consumed once)
            self.assertEqual(pre_inv.evaluate({"invocationNum": 2, "conversationId": "sub-1111"}, events_dir=d), {})

            # Subagent invocation 0 does NOT get user reply-format reminder
            self.assertEqual(
                pre_inv.evaluate({"invocationNum": 0, "conversationId": "sub-1111", "rootConversationId": "root-9999"}, events_dir=d),
                {},
            )

            # Root also received subagent kill notice + invocation 0 reminder
            r_root = pre_inv.evaluate({"invocationNum": 0, "conversationId": "root-9999", "rootConversationId": "root-9999"}, events_dir=d)
            self.assertEqual(len(r_root["injectSteps"]), 2)
            self.assertIn("subagent sub-1111", r_root["injectSteps"][1]["systemMessage"]["systemMessage"])


class WatchdogTests(unittest.TestCase):
    def test_procargs2_reads_current_process_env(self) -> None:
        env = dict(os.environ)
        env["ANTIGRAVITY_CONVERSATION_ID"] = "conv-test-1"
        env["ANTIGRAVITY_ROOT_CONVERSATION_ID"] = "root-test-1"
        env["ANTIGRAVITY_SOURCE_METADATA"] = json.dumps({
            "conversationId": "conv-test-1",
            "rootConversationId": "root-test-1",
            "stepIndex": 42,
            "tool": {
                "toolCall": {
                    "name": "run_command",
                    "argumentsJson": json.dumps({"CommandLine": "echo 'FOO=1 {braces}'\n# line2", "IsDaemon": False, "NotificationTimeoutSeconds": 180}),
                }
            },
        })
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"], env=env, start_new_session=True)
        try:
            got = watchdog.read_agy_env(p.pid)
            meta = watchdog.parse_task_meta(got, "")
            self.assertIsNotNone(meta)
            assert meta is not None
            self.assertEqual(meta.conv_id, "conv-test-1")
            self.assertEqual(meta.root_id, "root-test-1")
            self.assertEqual(meta.step_index, 42)
            self.assertTrue(meta.is_subagent)
            self.assertEqual(meta.notif_sec, 180)
            self.assertIn("{braces}", meta.cmdline)
        finally:
            p.terminate()
            p.wait(timeout=3)

    def test_mcp_and_non_agy_children_never_tracked(self) -> None:
        # Process without ANTIGRAVITY_CONVERSATION_ID (e.g. stdio MCP server) must return None
        self.assertIsNone(watchdog.parse_task_meta({}, "npx -y @modelcontextprotocol/server-github"))
        # Non-run_command tool metadata must also return None
        meta_env = {
            "ANTIGRAVITY_CONVERSATION_ID": "c1",
            "ANTIGRAVITY_SOURCE_METADATA": json.dumps({"tool": {"toolCall": {"name": "read_file"}}}),
        }
        self.assertIsNone(watchdog.parse_task_meta(meta_env, "helper"))

    def test_stale_live_file_cleaned_after_restart(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            live = os.path.join(d, "guard-live.json")
            with open(live, "w") as f:
                json.dump({"ts": 1, "byRoot": {"old": {"killCount": 1}}}, f)
            wd = watchdog.Watchdog(dry_run=False, events_dir=d, live_path=live)
            wd._update_live_file(time.time())
            self.assertFalse(os.path.exists(live))

    def test_redirect_log_no_space_and_ignores_stderr(self) -> None:
        self.assertEqual(watchdog.extract_redirect_log("npm run dev>/tmp/dev.log 2>&1"), "/tmp/dev.log")
        self.assertEqual(watchdog.extract_redirect_log("cmd 2>/tmp/err.log"), "")
        self.assertEqual(watchdog.extract_redirect_log("cmd &>/tmp/both.log"), "/tmp/both.log")

    def test_wall_limit_scaling(self) -> None:
        sub_default = watchdog.TaskMeta("sub", "root", 1, "pytest", False, None, "/tmp", "", "")
        self.assertEqual(watchdog.wall_limit_sec(sub_default), 900)

        main_default = watchdog.TaskMeta("root", "root", 1, "pytest", False, None, "/tmp", "", "")
        self.assertEqual(watchdog.wall_limit_sec(main_default), 1800)

        pi_worker = watchdog.TaskMeta("root", "root", 1, "pi-worker task.md", False, 1800, "/tmp", "", "")
        self.assertEqual(watchdog.wall_limit_sec(pi_worker), 3600)

        huge = watchdog.TaskMeta("root", "root", 1, "x", False, 5000, "/tmp", "", "")
        self.assertEqual(watchdog.wall_limit_sec(huge), 3600)

    def test_repetitive_tail_detection(self) -> None:
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            for i in range(40000):
                f.write(f"[12:00:{i%60:02d}] retrying connection attempt {i}\n")
            rep_path = f.name
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            for i in range(25000):
                f.write(f"compiling module_unique_{i}_{chr(97 + (i % 26))}_{chr(97 + ((i // 26) % 26))}_{chr(97 + ((i // 676) % 26))}.rs ok\n")
            div_path = f.name
        try:
            self.assertTrue(watchdog.is_repetitive_tail(rep_path))
            self.assertFalse(watchdog.is_repetitive_tail(div_path))
        finally:
            os.unlink(rep_path)
            os.unlink(div_path)

    def test_targeted_pgid_kill_leaves_sibling_alive(self) -> None:
        p1 = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        p2 = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        try:
            killed = watchdog.kill_process_group(p1.pid, {p1.pid}, {os.getpid(), os.getpgrp(), 1}, sigkill_delay=0.5)
            self.assertIn(p1.pid, killed)
            p1.wait(timeout=3)
            self.assertIsNotNone(p1.poll())
            self.assertIsNone(p2.poll(), "sibling process must stay alive")
        finally:
            for p in (p1, p2):
                if p.poll() is None:
                    p.terminate()
                    p.wait(timeout=3)

    def test_mach_scaled_cpu_liveness_real_process(self) -> None:
        busy = subprocess.Popen([sys.executable, "-c", "x=0\nwhile True:\n x+=1"], start_new_session=True)
        idle = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        try:
            time.sleep(0.1)
            ru_b0 = watchdog.pid_rusage(busy.pid)
            ru_i0 = watchdog.pid_rusage(idle.pid)
            time.sleep(0.4)
            ru_b1 = watchdog.pid_rusage(busy.pid)
            ru_i1 = watchdog.pid_rusage(idle.pid)
            assert ru_b0 and ru_b1 and ru_i0 and ru_i1
            self.assertGreater(ru_b1[1] - ru_b0[1], 0.15, "CPU-busy process must exceed 5% core threshold")
            self.assertLess(ru_i1[1] - ru_i0[1], 0.01, "sleeping process must use ~0 CPU")
        finally:
            for p in (busy, idle):
                p.terminate()
                p.wait(timeout=3)

    def test_sleep_jump_forgives_idle(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            wd = watchdog.Watchdog(dry_run=True, events_dir=d, live_path=os.path.join(d, "live.json"))
            p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
            try:
                now = time.time()
                wd.last_poll_at = now - 120  # simulates 2-minute Mac lid sleep
                meta = watchdog.TaskMeta("sub1", "root1", 5, "slow_cmd", False, None, d, "", "")
                wd.tracked[p.pid] = watchdog.TrackedTask(
                    pgid=p.pid, root_pid=p.pid, agy_pid=None, meta=meta,
                    first_seen=now - 10, last_active=now - 500, last_cpu_at=now - 500,
                )
                res = wd.poll()
                self.assertEqual(res["events"], [], "sleep jump must forgive idle gap")
                self.assertIn(p.pid, wd.tracked)
            finally:
                p.terminate()
                p.wait(timeout=3)

    def test_real_l1_wall_and_l2_idle_kills(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            wd = watchdog.Watchdog(dry_run=False, events_dir=d, live_path=os.path.join(d, "live.json"))
            p_wall = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
            p_idle = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
            orig_notify = watchdog.notify
            watchdog.notify = lambda *_: None
            try:
                now = time.time()
                wd.last_poll_at = now - 5
                meta_w = watchdog.TaskMeta("sub-w", "root-1", 10, "endless_cmd", False, None, d, "", "")
                meta_i = watchdog.TaskMeta("sub-i", "root-1", 11, "hung_cmd", False, None, d, "", "")
                wd.tracked[p_wall.pid] = watchdog.TrackedTask(
                    pgid=p_wall.pid, root_pid=p_wall.pid, agy_pid=None, meta=meta_w,
                    first_seen=now - 1000, last_active=now, last_cpu_at=now - 5,
                )
                wd.tracked[p_idle.pid] = watchdog.TrackedTask(
                    pgid=p_idle.pid, root_pid=p_idle.pid, agy_pid=None, meta=meta_i,
                    first_seen=now - 400, last_active=now - 350, last_cpu_sec=0.0, last_cpu_at=now - 5,
                )
                res = wd.poll()
                self.assertEqual(len(res["events"]), 2)
                p_wall.wait(timeout=3)
                p_idle.wait(timeout=3)
                self.assertIsNotNone(p_wall.poll())
                self.assertIsNotNone(p_idle.poll())
                # Both subagent and root received events
                self.assertTrue(os.path.exists(os.path.join(d, "sub-w.json")))
                self.assertTrue(os.path.exists(os.path.join(d, "sub-i.json")))
                self.assertTrue(os.path.exists(os.path.join(d, "root-1.json")))
            finally:
                watchdog.notify = orig_notify
                for p in (p_wall, p_idle):
                    if p.poll() is None:
                        p.terminate()
                        p.wait(timeout=3)

    def test_statusline_shows_guard_alerts(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            live = os.path.join(d, "guard-live.json")
            with open(live, "w") as f:
                json.dump(
                    {
                        "ts": int(time.time()),
                        "byRoot": {
                            "conv-1": {
                                "maxSec": 720,
                                "warnCount": 1,
                                "subagentMaxSec": 720,
                                "subagentWarnCount": 1,
                                "killCount": 1,
                            }
                        },
                    },
                    f,
                )
            orig = statusline.GUARD_LIVE
            statusline.GUARD_LIVE = live
            try:
                left, _ = statusline.build({"conversation_id": "conv-1", "task_count": 1, "model": {"display_name": "Gemini 4 Neon"}})
                joined = " ".join(s for _, s in left)
                self.assertIn("1 guard kill", joined)
                self.assertIn("1 task (12m)", joined)

                # Subagent task alert even when main task_count is 0
                left2, _ = statusline.build({"conversation_id": "conv-1", "task_count": 0})
                joined2 = " ".join(s for _, s in left2)
                self.assertIn("subagent task (12m)", joined2)
            finally:
                statusline.GUARD_LIVE = orig


if __name__ == "__main__":
    unittest.main()
