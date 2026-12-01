"""The launchers stop a stale WD Wireless Tools - not whatever is on port 8675.

Both launchers ran `taskkill /F` (Windows) or `kill -9` (macOS) on **every**
listener on port 8675 before starting. That has two faults the README's own
advice runs into: a second window started with `PORT=8676` still killed the
first instance it was meant to leave running, and an unrelated program that
happened to hold 8675 was killed with it.

Each test runs the real launcher against stand-ins for the programs it calls and
reads back what it tried to stop. Nothing real is touched: on Windows the
`netstat` and `powershell` it calls are stand-ins first on PATH, and on
macOS/Linux `kill` is a function a BASH_ENV file defines, so a signal is logged
and never sent.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BAT = ROOT / "Start WD Wireless Tools.bat"
COMMAND = ROOT / "Start WD Wireless Tools.command"

CSC = (Path(os.environ.get("SystemRoot", "C:/Windows")) / "Microsoft.NET"
       / "Framework64" / "v4.0.30319" / "csc.exe")

#: A stand-in for powershell.exe that records its arguments and does nothing. It
#: has to be a real executable: a batch file called without `call` never hands
#: control back to the launcher that ran it.
POWERSHELL_STUB = r"""
using System; using System.IO;
class P { static int Main(string[] a) {
  File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_LOG"),
                     "powershell " + string.Join(" ", a) + "\r\n");
  return 0; } }
"""


@unittest.skipUnless(os.name == "nt" and CSC.is_file(),
                     "the batch launcher runs on Windows, and the stand-in "
                     "powershell.exe is built with the compiler Windows ships")
class TheBatchLauncherTests(unittest.TestCase):

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wd-bat-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.log = self.tmp / "calls.log"
        shutil.copy2(BAT, self.tmp / BAT.name)
        # The launcher cds into its own folder and runs `python -m tools.x` and
        # `python server.py` from there, so stand-ins for those live beside it.
        tools = self.tmp / "tools"
        tools.mkdir()
        (tools / "__init__.py").write_text("", encoding="utf-8")
        # Exit 1 means "stay in this window".
        (tools / "terminal_tab.py").write_text(
            "import os, sys\n"
            "open(os.environ['FAKE_LOG'], 'a').write('terminal_tab\\n')\n"
            "sys.exit(1)\n", encoding="utf-8")
        # Exit 0 means every dependency is current.
        (tools / "deps.py").write_text(
            "import os, sys\n"
            "open(os.environ['FAKE_LOG'], 'a').write('deps\\n')\n"
            "sys.exit(0)\n", encoding="utf-8")
        # What tools/relaunch.py would have answered: 1 is "nothing to attach
        # to", which is what every test below that is not about attaching needs.
        (tools / "relaunch.py").write_text(
            "import os, sys\n"
            "open(os.environ['FAKE_LOG'], 'a').write('relaunch ' + ' '.join(sys.argv[1:]) + '\\n')\n"
            "sys.exit(int(os.environ.get('FAKE_RELAUNCH_RC', '1')))\n",
            encoding="utf-8")
        # Asks to be restarted FAKE_RESTARTS times, then exits with
        # FAKE_SERVER_RC. FAKE_NEW_LAUNCHER is what an update does: the file
        # is replaced while the old copy of it is still running.
        (self.tmp / "server.py").write_text(
            "import os, shutil, sys\n"
            "log = os.environ['FAKE_LOG']\n"
            "open(log, 'a').write('python server.py\\n')\n"
            "open(log, 'a').write('in-place=%s\\n'\n"
            "                     % os.environ.get('WD_RESTART_IN_PLACE'))\n"
            "open(log, 'a').write('restarted=%s\\n'\n"
            "                     % os.environ.get('WD_RESTARTED'))\n"
            "n = open(log).read().count('python server.py')\n"
            "if n <= int(os.environ['FAKE_RESTARTS']):\n"
            "    new = os.environ.get('FAKE_NEW_LAUNCHER')\n"
            "    if new:\n"
            "        shutil.copyfile(new, os.environ['FAKE_LAUNCHER'])\n"
            "    sys.exit(75)\n"
            "sys.exit(int(os.environ['FAKE_SERVER_RC']))\n", encoding="utf-8")
        # Two listeners: this app's usual port and another one.
        (self.tmp / "netstat.bat").write_bytes((
            "@echo off\r\n"
            "echo   TCP    0.0.0.0:8675           0.0.0.0:0              LISTENING       111\r\n"
            "echo   TCP    0.0.0.0:9123           0.0.0.0:0              LISTENING       222\r\n"
        ).encode("ascii"))
        src = self.tmp / "stub.cs"
        src.write_text(POWERSHELL_STUB, encoding="utf-8")
        built = subprocess.run(
            [str(CSC), "/nologo", "/out:" + str(self.tmp / "powershell.exe"),
             str(src)], capture_output=True, text=True, timeout=120)
        self.assertEqual(0, built.returncode, built.stdout + built.stderr)

    def _run(self, port=None, server_rc=0, relaunch_rc=1, restarts=0,
             new_launcher=None, timeout=90, inherited=None):
        env = dict(os.environ)
        for name in ("PORT", "WD_RESTART_IN_PLACE", "WD_RESTARTED",
                     "FAKE_NEW_LAUNCHER"):
            env.pop(name, None)
        env.update(inherited or {})
        if port:
            env["PORT"] = str(port)
        if new_launcher:
            env["FAKE_NEW_LAUNCHER"] = str(new_launcher)
        env.update(FAKE_LOG=str(self.log), FAKE_SERVER_RC=str(server_rc),
                   FAKE_RELAUNCH_RC=str(relaunch_rc),
                   FAKE_RESTARTS=str(restarts),
                   FAKE_LAUNCHER=str(self.tmp / BAT.name),
                   PATH=str(self.tmp) + os.pathsep + env.get("PATH", ""))
        r = subprocess.run(["cmd", "/c", str(self.tmp / BAT.name)], env=env,
                           cwd=str(self.tmp), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout)
        lines = (self.log.read_text(encoding="utf-8", errors="replace")
                 .splitlines() if self.log.exists() else [])
        return r, lines

    def test_it_stops_a_server_on_the_default_port_and_only_that_one(self):
        r, lines = self._run()
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        stops = [l for l in lines if l.startswith("powershell")]
        self.assertEqual(1, len(stops), lines)
        self.assertIn("ProcessId=111", stops[0])
        self.assertNotIn("ProcessId=222", stops[0])
        self.assertIn("server.py", stops[0],
                      "the stop must check what the process is running")

    def test_it_leaves_the_default_port_alone_when_told_to_use_another(self):
        r, lines = self._run(port=9123)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        stops = [l for l in lines if l.startswith("powershell")]
        self.assertEqual(1, len(stops), lines)
        self.assertIn("ProcessId=222", stops[0])
        self.assertNotIn("ProcessId=111", stops[0])

    def test_the_server_is_started_after_the_stop(self):
        r, lines = self._run()
        started = [i for i, l in enumerate(lines)
                   if l.strip() == "python server.py"]
        stopped = [i for i, l in enumerate(lines) if l.startswith("powershell")]
        self.assertTrue(started and stopped, lines)
        self.assertGreater(started[0], stopped[0])

    @staticmethod
    def _count(lines, wanted):
        return [l.strip() for l in lines].count(wanted)

    def test_a_restart_starts_the_server_again_in_the_same_window(self):
        # One cmd.exe, the one this test started, from first server to last.
        r, lines = self._run(restarts=1)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(2, self._count(lines, "python server.py"), lines)
        # The second run asks for no tab and asks no running copy anything;
        # it does check the packages, since an update may have raised a floor.
        self.assertEqual(1, self._count(lines, "terminal_tab"), lines)
        self.assertEqual(1, self._count(lines, "relaunch 8675"), lines)
        self.assertEqual(2, self._count(lines, "deps"), lines)
        # The first run says nothing and waits for no key.
        self.assertEqual(1, r.stdout.count("closed normally"), r.stdout)
        self.assertEqual("", r.stderr.strip())

    def test_the_server_is_told_the_launcher_will_restart_it(self):
        _, lines = self._run(restarts=1)
        self.assertEqual(2, self._count(lines, "in-place=1"), lines)

    def test_only_the_run_after_a_restart_is_called_one(self):
        # Nothing in the jump itself says so, which is what lets a restart
        # begun by an older launcher be recognised by the newer file.
        _, lines = self._run(restarts=2)
        self.assertEqual(
            ["restarted=None", "restarted=1", "restarted=1"],
            [l.strip() for l in lines if l.startswith("restarted=")], lines)

    def test_a_first_start_takes_neither_from_what_started_it(self):
        _, lines = self._run(inherited={"WD_RESTART_IN_PLACE": "1",
                                        "WD_RESTARTED": "1"})
        self.assertEqual(1, self._count(lines, "restarted=None"), lines)

    def test_a_restart_runs_the_launcher_an_update_put_there(self):
        updated = self.tmp / "updated.bat"
        text = BAT.read_bytes().replace(b"\r\n", b"\n")
        # Lines added near the top move everything after them, so the running
        # cmd's place in the old file means nothing in this one.
        for anchor in (b"@echo off\n", b"\n:launcher_ready\n"):
            self.assertEqual(1, text.count(anchor), anchor)
        text = text.replace(b"@echo off\n", b"@echo off\n" + b"REM moved\n" * 40)
        updated.write_bytes(text.replace(
            b"\n:launcher_ready\n",
            b"\n:launcher_ready\necho THE-UPDATED-LAUNCHER\n"
        ).replace(b"\n", b"\r\n"))
        r, lines = self._run(restarts=1, new_launcher=updated)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(1, r.stdout.count("THE-UPDATED-LAUNCHER"), r.stdout)
        self.assertEqual(2, self._count(lines, "python server.py"), lines)
        self.assertEqual(1, r.stdout.count("closed normally"), r.stdout)
        self.assertEqual("", r.stderr.strip())

    def test_a_window_can_be_restarted_many_times(self):
        # A restart that runs one batch inside the last is refused a 33rd
        # `setlocal` and later overflows cmd's stack.
        r, lines = self._run(restarts=40, timeout=300)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(41, self._count(lines, "python server.py"), r.stderr)
        self.assertEqual(1, r.stdout.count("closed normally"), r.stdout)
        self.assertEqual("", r.stderr.strip())

    def test_a_server_that_fails_after_a_restart_says_so_once(self):
        r, lines = self._run(restarts=1, server_rc=1)
        self.assertEqual(2, self._count(lines, "python server.py"), lines)
        self.assertEqual(1, r.stdout.count("could not start"), r.stdout)
        self.assertNotIn("closed normally", r.stdout)

    def test_only_the_restart_code_starts_it_again(self):
        for code in (0, 1, 74, 76):
            with self.subTest(code=code):
                self.log.unlink(missing_ok=True)
                _, lines = self._run(server_rc=code)
                self.assertEqual(1, self._count(lines, "python server.py"),
                                 lines)

    def test_a_running_current_server_is_attached_to_not_stopped(self):
        r, lines = self._run(relaunch_rc=0)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual([], [l for l in lines if l.startswith("powershell")],
                         "a server that was fine to use was stopped")
        self.assertNotIn("python server.py", [l.strip() for l in lines],
                         "a second server was started beside the first")

    def test_it_asks_the_server_on_the_port_it_will_use(self):
        _, lines = self._run(port=9123, relaunch_rc=0)
        self.assertIn("relaunch 9123", [l.strip() for l in lines])
        _, lines = self._run(relaunch_rc=0)
        self.assertIn("relaunch 8675", [l.strip() for l in lines])

    def test_a_server_busy_on_old_code_is_left_alone(self):
        r, lines = self._run(relaunch_rc=2)
        self.assertEqual(1, r.returncode, r.stdout + r.stderr)
        self.assertEqual([], [l for l in lines if l.startswith("powershell")])
        self.assertNotIn("python server.py", [l.strip() for l in lines])

    def test_nothing_to_attach_to_goes_on_to_stop_and_start(self):
        r, lines = self._run(relaunch_rc=1)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(1, len([l for l in lines if l.startswith("powershell")]))
        self.assertIn("python server.py", [l.strip() for l in lines])


@unittest.skipUnless(shutil.which("bash") and os.name != "nt",
                     "the macOS launcher is exercised on macOS and Linux; the "
                     "ps and kill stand-ins do not hold under the bash a "
                     "Windows runner finds first")
class TheCommandLauncherTests(unittest.TestCase):

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wd-cmd-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.log = self.tmp / "calls.log"
        script = self.tmp / "launcher.command"
        script.write_bytes(COMMAND.read_bytes().replace(b"\r\n", b"\n"))
        (self.tmp / "python3").write_text(
            '#!/bin/sh\necho "python3 $*" >> "$FAKE_LOG"\n'
            'case "$*" in\n'
            '  *tools.relaunch*) exit "${FAKE_RELAUNCH_RC:-1}" ;;\n'
            '  server.py)\n'
            '    echo "in-place=$WD_RESTART_IN_PLACE" >> "$FAKE_LOG"\n'
            '    echo "restarted=$WD_RESTARTED" >> "$FAKE_LOG"\n'
            '    n=$(grep -c "^python3 server.py$" "$FAKE_LOG")\n'
            '    [ "$n" -le "${FAKE_RESTARTS:-0}" ] && exit 75 ;;\n'
            'esac\n'
            'exit 0\n',
            encoding="utf-8", newline="\n")
        (self.tmp / "lsof").write_text(
            '#!/bin/sh\necho "lsof $*" >> "$FAKE_LOG"\n'
            'echo 111\necho 222\n', encoding="utf-8", newline="\n")
        (self.tmp / "ps").write_text(
            '#!/bin/sh\n'
            'case "$2" in\n'
            '  111) echo "python3 server.py" ;;\n'
            '  *)   echo "some-other-program --listen" ;;\n'
            'esac\n', encoding="utf-8", newline="\n")
        for n in ("python3", "lsof", "ps"):
            (self.tmp / n).chmod(0o755)
        # `kill` is a builtin, which a PATH stand-in cannot replace. A function
        # from BASH_ENV can - and means a signal is logged, never sent.
        (self.tmp / "env.sh").write_text(
            'kill() { echo "kill $*" >> "$FAKE_LOG"; [ "$1" = "-0" ] && return 1; return 0; }\n'
            'sleep() { :; }\n', encoding="utf-8", newline="\n")
        self.script = script

    def _run(self, port=None, relaunch_rc=1, restarts=0):
        env = dict(os.environ)
        env.pop("PORT", None)
        env.pop("WD_RESTART_IN_PLACE", None)
        env.pop("WD_RESTARTED", None)
        if port:
            env["PORT"] = str(port)
        env.update(FAKE_LOG=str(self.log), BASH_ENV=str(self.tmp / "env.sh"),
                   FAKE_RELAUNCH_RC=str(relaunch_rc),
                   FAKE_RESTARTS=str(restarts),
                   PATH=str(self.tmp) + os.pathsep + env.get("PATH", ""))
        r = subprocess.run([shutil.which("bash"), str(self.script)], env=env,
                           cwd=str(self.tmp), stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=60)
        lines = (self.log.read_text(encoding="utf-8").splitlines()
                 if self.log.exists() else [])
        return r, lines

    def test_it_signals_only_a_process_running_server_py(self):
        r, lines = self._run()
        kills = [l for l in lines if l.startswith("kill")]
        self.assertTrue(any(l == "kill 111" for l in kills), lines)
        self.assertFalse(any("222" in l for l in kills),
                         "an unrelated program on the port was signalled")

    def test_a_running_current_server_is_attached_to_not_signalled(self):
        r, lines = self._run(relaunch_rc=0)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual([], [l for l in lines if l.startswith("kill")])
        # Attaching happens before the dependency check and before the server,
        # so the only python3 call is the question to the running server.
        self.assertEqual([], [l for l in lines if l.startswith("python3")
                              and "tools.relaunch" not in l])

    def test_a_server_busy_on_old_code_is_left_alone(self):
        r, lines = self._run(relaunch_rc=2)
        self.assertEqual(1, r.returncode)
        self.assertEqual([], [l for l in lines if l.startswith("kill")])
        # Attaching happens before the dependency check and before the server,
        # so the only python3 call is the question to the running server.
        self.assertEqual([], [l for l in lines if l.startswith("python3")
                              and "tools.relaunch" not in l])

    def test_a_restart_runs_the_launcher_again_in_the_same_shell(self):
        r, lines = self._run(restarts=2)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual(3, lines.count("python3 server.py"), lines)
        self.assertEqual(3, lines.count("in-place=1"), lines)
        self.assertEqual(
            ["restarted=", "restarted=1", "restarted=1"],
            [l for l in lines if l.startswith("restarted=")], lines)
        # The running copy is asked about once, by the first run only.
        self.assertEqual(1, len([l for l in lines if "tools.relaunch" in l]),
                         lines)
        self.assertEqual(1, r.stdout.count("has closed"), r.stdout)

    def test_it_asks_about_the_port_the_app_will_use(self):
        _, lines = self._run(port=9123)
        asked = [l for l in lines if l.startswith("lsof")]
        self.assertTrue(asked and "tcp:9123" in asked[0], lines)

    def test_it_asks_about_8675_by_default(self):
        _, lines = self._run()
        asked = [l for l in lines if l.startswith("lsof")]
        self.assertTrue(asked and "tcp:8675" in asked[0], lines)

    def test_it_terminates_politely_before_it_forces(self):
        _, lines = self._run()
        kills = [l for l in lines if l.startswith("kill") and "111" in l]
        self.assertEqual("kill 111", kills[0],
                         "the first signal was not a plain TERM")

    def test_the_server_is_started_after_the_stop(self):
        _, lines = self._run()
        started = [i for i, l in enumerate(lines) if l == "python3 server.py"]
        stopped = [i for i, l in enumerate(lines) if l == "kill 111"]
        self.assertTrue(started and stopped, lines)
        self.assertGreater(started[0], stopped[0])


if __name__ == "__main__":
    unittest.main()
