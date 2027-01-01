"""`wdwirelesstools:` links start the app from a browser bookmark.

Any web page can try one, so the address must never reach a command, and a
running server must be opened, not restarted. The registry here is a stand-in:
the real entry belongs to the copy he uses."""
from __future__ import annotations

import contextlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tools import browser_link  # noqa: E402
from tools.terminal_tab import RESTART_IN_PLACE_ENV  # noqa: E402

PORT = 8675


class FakeRegistry:
    HKEY_CURRENT_USER = "HKCU"
    REG_SZ = 1

    def __init__(self):
        self.keys: dict[str, dict[str, str]] = {}
        self.writes = 0

    def CreateKey(self, _root, path):
        parts = path.split("\\")
        for length in range(1, len(parts) + 1):
            self.keys.setdefault("\\".join(parts[:length]), {})
        return contextlib.nullcontext(path)

    def OpenKey(self, _root, path):
        if path not in self.keys:
            raise FileNotFoundError(path)
        return contextlib.nullcontext(path)

    def SetValueEx(self, key, name, _reserved, _kind, value):
        self.writes += 1
        self.keys[key][name] = value

    def QueryValueEx(self, key, name):
        if name not in self.keys[key]:
            raise FileNotFoundError(name)
        return self.keys[key][name], self.REG_SZ

    def DeleteKey(self, _root, path):
        if path not in self.keys:
            raise FileNotFoundError(path)
        if any(key.startswith(path + "\\") for key in self.keys):
            raise PermissionError(path)
        del self.keys[path]


class TheRegisteredLink(unittest.TestCase):
    def setUp(self):
        self.registry = FakeRegistry()

    def command(self):
        return self.registry.keys[browser_link.COMMAND_KEY][""]

    def test_turning_it_on_registers_this_copy(self):
        browser_link.sync(True, PORT, self.registry)
        self.assertEqual("", self.registry.keys[browser_link.KEY]["URL Protocol"])
        self.assertEqual(browser_link.link_command(), self.command())

    def test_the_address_clicked_is_never_part_of_the_command(self):
        self.assertEqual(
            '"python.exe" "link.py"',
            browser_link.link_command("python.exe", Path("link.py")))

    def test_it_runs_without_a_console_where_pythonw_exists(self):
        with tempfile.TemporaryDirectory() as folder:
            for name in ("python.exe", "pythonw.exe"):
                (Path(folder) / name).touch()
            command = browser_link.link_command(str(Path(folder) / "python.exe"))
        self.assertEqual(str(Path(folder) / "pythonw.exe"), command.split('"')[1])

    def test_an_unchanged_registration_is_not_written_again(self):
        browser_link.sync(True, PORT, self.registry)
        writes = self.registry.writes
        browser_link.sync(True, PORT, self.registry)
        self.assertEqual(writes, self.registry.writes)

    def test_a_moved_folder_takes_the_link_over_and_writes_only_that(self):
        browser_link.sync(True, PORT, self.registry)
        self.registry.keys[browser_link.COMMAND_KEY][""] = '"old.exe" "old.py"'
        writes = self.registry.writes
        browser_link.sync(True, PORT, self.registry)
        self.assertEqual(browser_link.link_command(), self.command())
        self.assertEqual(writes + 1, self.registry.writes)

    def test_turning_it_off_removes_everything_and_can_be_repeated(self):
        browser_link.sync(True, PORT, self.registry)
        browser_link.sync(False, PORT, self.registry)
        browser_link.sync(False, PORT, self.registry)
        self.assertEqual({"Software", r"Software\Classes"}, set(self.registry.keys))

    def test_a_click_finds_the_port_the_server_registered(self):
        browser_link.sync(True, 8676, self.registry)
        self.assertEqual(8676, browser_link.link_port(self.registry))

    def test_without_a_usable_port_it_is_the_start_files_own_default(self):
        self.registry.CreateKey(None, browser_link.KEY)
        for saved in ("", "x", "0", "99999"):
            with self.subTest(saved=saved), patch.dict(os.environ):
                os.environ.pop("PORT", None)
                self.registry.keys[browser_link.KEY][browser_link.PORT_VALUE] = saved
                self.assertEqual(8675, browser_link.link_port(self.registry))


class ClickingTheLink(unittest.TestCase):
    def setUp(self):
        port = patch.object(browser_link, "link_port", return_value=PORT)
        port.start()
        self.addCleanup(port.stop)

    def test_a_running_server_is_opened_and_not_started_again(self):
        with patch.object(browser_link, "is_running", return_value=True), \
             patch.object(browser_link.webbrowser, "open") as opened, \
             patch.object(browser_link, "start_launcher") as started:
            browser_link.main()
        opened.assert_called_once_with("http://localhost:8675/")
        started.assert_not_called()

    def test_a_server_too_busy_to_answer_still_counts_as_running(self):
        """It accepts a connection and says nothing. Running the Start file
        here would replace it and lose its work."""
        with socket.create_server(("127.0.0.1", 0)) as server:
            port = server.getsockname()[1]
            self.assertTrue(browser_link.is_running(port))
        self.assertFalse(browser_link.is_running(port))

    def test_otherwise_it_is_started_once(self):
        with patch.object(browser_link, "is_running", side_effect=[False, True]), \
             patch.object(browser_link, "_claim_start", return_value=contextlib.nullcontext()), \
             patch.object(browser_link.webbrowser, "open") as opened, \
             patch.object(browser_link, "start_launcher") as started:
            browser_link.main()
        started.assert_called_once_with(PORT)
        opened.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows file locking")
    def test_a_second_click_while_it_starts_does_nothing(self):
        with tempfile.TemporaryDirectory() as folder, \
             patch.object(browser_link.tempfile, "gettempdir", return_value=folder), \
             patch.object(browser_link, "is_running", return_value=False), \
             patch.object(browser_link, "start_launcher") as started:
            with browser_link._claim_start():
                browser_link.main()
            started.assert_not_called()
            with browser_link._claim_start() as again:
                self.assertIsNotNone(again, "free again once the first click is done")

    def test_the_start_file_does_not_inherit_the_browsers_terminal(self):
        calls = []
        with patch.dict(os.environ, {"WT_SESSION": "x", "WT_PROFILE_ID": "p",
                                     "TERM_PROGRAM": "y", "KEPT": "z"}):
            browser_link.start_launcher(
                8676, popen=lambda command, **options: calls.append((command, options)))
        command, options = calls[0]
        self.assertTrue((Path(options["cwd"]) / command[-1].replace("\\", "/")).is_file())
        for name in browser_link.TERMINAL_VARIABLES:
            self.assertNotIn(name, options["env"])
        self.assertEqual("z", options["env"]["KEPT"])
        self.assertEqual("8676", options["env"]["PORT"])

    @unittest.skipUnless(os.name == "nt", "cmd.exe")
    def test_a_folder_name_cmd_treats_specially_still_starts(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "WD & Tools (2)"
            root.mkdir()
            (root / browser_link.START_FILE).write_text(
                '@echo off\r\ncd /d "%~dp0"\r\n>ran.txt echo %PORT%\r\n')
            with patch.object(browser_link, "ROOT", root):
                browser_link.start_launcher(8676, popen=lambda command, **options: (
                    subprocess.run(command, timeout=60, **options)))
            self.assertEqual("8676", (root / "ran.txt").read_text().strip())

    def test_windows_runs_it_by_path_from_any_folder_and_arguments_change_nothing(self):
        """`tools` is not importable from there until the file sees to it."""
        program = (
            "import runpy, sys, types, webbrowser\n"
            "def none(*a): raise FileNotFoundError\n"
            "sys.modules['winreg'] = types.SimpleNamespace(\n"
            "    HKEY_CURRENT_USER=0, OpenKey=none)\n"
            "webbrowser.open = lambda url: print(url)\n"
            "script = sys.argv[1]\n"
            "sys.path[0] = script.rpartition('browser_link.py')[0]\n"
            "sys.argv = [script, 'wdwirelesstools:start&calc', '--port', '1']\n"
            "runpy.run_path(script, run_name='__main__')\n")
        with socket.create_server(("127.0.0.1", 0)) as server, \
                tempfile.TemporaryDirectory() as elsewhere:
            port = server.getsockname()[1]
            ran = subprocess.run(
                [sys.executable, "-c", program, str(ROOT / "tools" / "browser_link.py")],
                cwd=elsewhere, env=dict(os.environ, PORT=str(port)),
                capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertEqual(0, ran.returncode, ran.stdout + ran.stderr)
        self.assertEqual(f"http://localhost:{port}/", ran.stdout.strip())


class OnlyTheStartFilesServerOwnsIt(unittest.TestCase):
    def owns(self, **env):
        with patch.object(browser_link, "supported", return_value=True):
            return browser_link.started_by_start_file(env)

    def test_the_start_files_server_does(self):
        self.assertTrue(self.owns(**{RESTART_IN_PLACE_ENV: "1"}))

    def test_a_server_run_by_hand_or_on_scratch_settings_does_not(self):
        self.assertFalse(self.owns())
        self.assertFalse(self.owns(**{RESTART_IN_PLACE_ENV: "1", "WD_USER_DIR": "x"}))

    def test_nothing_but_windows_does(self):
        with patch.object(browser_link, "supported", return_value=False):
            self.assertFalse(browser_link.started_by_start_file({RESTART_IN_PLACE_ENV: "1"}))


class TheSettingReachesWindows(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # WD_USER_DIR is read once, at import; see tests/test_terminal_tab.py.
        cls._scratch = None
        if "WD_USER_DIR" not in os.environ:
            cls._scratch = tempfile.TemporaryDirectory(prefix="wd-bl-")
            os.environ["WD_USER_DIR"] = cls._scratch.name
        import server
        cls.server = server

    @classmethod
    def tearDownClass(cls):
        if cls._scratch is not None:
            os.environ.pop("WD_USER_DIR", None)
            cls._scratch.cleanup()

    def setUp(self):
        self.registry = FakeRegistry()
        real = browser_link.sync
        sync = patch.object(browser_link, "sync",
                            lambda on, port: real(on, port, self.registry))
        sync.start()
        self.addCleanup(sync.stop)
        self.addCleanup(self.save, True)

    def save(self, on):
        return self.server.app.test_client().post(
            "/api/settings/update", json={"patch": {"global": {"browser_link": on}}},
            headers={self.server.API_REQUEST_HEADER: "1"}).get_json()

    def test_it_ships_on(self):
        self.assertIs(True, self.server.suite_settings.DEFAULTS["global"]["browser_link"])

    def test_this_test_process_does_not_own_it(self):
        self.assertTrue(self.save(True)["ok"])
        self.assertEqual({}, self.registry.keys)

    def test_saving_the_switch_registers_and_removes(self):
        with patch.object(self.server, "_owns_browser_link", True):
            self.save(True)
            self.assertIn(browser_link.COMMAND_KEY, self.registry.keys)
            self.save(False)
            self.assertNotIn(browser_link.KEY, self.registry.keys)

    def test_starting_registers_only_for_the_start_file(self):
        class Stop(Exception):
            pass

        def start(owns):
            with patch.object(self.server, "_owns_browser_link", False), \
                 patch.object(browser_link, "started_by_start_file", return_value=owns), \
                 patch.object(self.server.applog, "install"), \
                 patch.object(self.server, "_print_banner", side_effect=Stop):
                with self.assertRaises(Stop):
                    self.server.main()
        start(False)
        self.assertEqual({}, self.registry.keys)
        start(True)
        self.assertIn(browser_link.COMMAND_KEY, self.registry.keys)

    def test_a_registry_that_refuses_is_reported_and_the_setting_is_saved(self):
        with patch.object(self.server, "_owns_browser_link", True), \
             patch.object(self.server.applog, "note_failure") as noted, \
             patch.object(browser_link, "sync", side_effect=PermissionError("no")):
            answer = self.save(False)
        self.assertTrue(answer["ok"])
        self.assertEqual("no", answer["browserLinkError"])
        self.assertIs(False, answer["settings"]["global"]["browser_link"])
        noted.assert_called_once()


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class TheSettingsPageCarriesIt(unittest.TestCase):
    """The page's own init, populate and save, against stub elements."""

    PROGRAM = r"""
const fs = require('fs');
const vm = require('vm');
const [file, answer, tick] = process.argv.slice(1);
const any = () => new Proxy(function () {}, {
  get: (t, k) => k === Symbol.toPrimitive ? () => '' : any(),
  apply: () => any() });
const elements = {};
const el = id => elements[id] = elements[id] || {
  id, value: '', checked: false, hidden: true, innerHTML: '', options: [],
  style: {}, dataset: {}, classList: { add(){}, remove(){}, toggle(){}, contains(){} },
  querySelectorAll: () => [], querySelector: () => null, getAttribute: () => 'general',
  addEventListener(){}, appendChild(){}, setAttribute(){} };
const registry = JSON.parse(fs.readFileSync(
  file.replace(/js[\\/]settings-page\.js$/, 'settings-registry.json'), 'utf8'));
const sent = [], toasts = [], overview = el('overview');
const reply = JSON.parse(answer);
const now = value => ({ then(f) { const r = f(value); return r && r.then ? r : now(r); },
                        catch() { return this; } });
const sandbox = {
  console, setTimeout: () => 0, clearTimeout(){}, location: { hash: '' },
  fetch: () => now({ json: () => registry }),
  document: { getElementById: el, body: el('body'), documentElement: el('html'),
    addEventListener(){}, querySelector: () => null, createElement: () => el('made'),
    querySelectorAll: q => q === '.s-overview' ? [overview] : [] },
  WD: new Proxy({ esc: String, escAttr: String,
      toast: (text, kind) => toasts.push([kind, text]),
      api: (endpoint, payload) => { sent.push({ endpoint, payload }); return now(reply); } },
    { get: (t, k) => k in t ? t[k] : any() }),
  addEventListener(){} };
sandbox.window = sandbox; sandbox.top = sandbox; sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
const shown = !el('sBrowserLinkField').hidden, checked = el('sBrowserLink').checked;
el('sBrowserLink').checked = tick === 'on';
sandbox.SP.save();
const update = sent.find(c => /settings\/update/.test(c.endpoint));
process.stdout.write(JSON.stringify({ shown, checked, toasts,
  listed: overview.innerHTML.includes('browser bookmark'),
  saved: update.payload.patch.global.browser_link }));
"""

    def page(self, windows=True, tick="on", saved=None, **extra):
        settings = {"global": {} if saved is None else {"browser_link": saved}}
        answer = {"ok": True, "settings": settings, "browserLink": windows, **extra}
        r = subprocess.run(
            ["node", "-e", self.PROGRAM,
             str(ROOT / "web" / "assets" / "js" / "settings-page.js"),
             json.dumps(answer), tick],
            capture_output=True, text=True, encoding="utf-8", timeout=60)
        if r.returncode != 0:
            raise AssertionError((r.stdout + r.stderr).strip()[-2500:])
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_it_is_shown_only_on_windows(self):
        self.assertTrue(self.page(windows=True)["shown"])
        self.assertTrue(self.page(windows=True)["listed"])
        self.assertFalse(self.page(windows=False)["shown"])
        self.assertFalse(self.page(windows=False)["listed"])

    def test_it_shows_what_is_saved_and_sends_what_is_ticked(self):
        self.assertTrue(self.page()["checked"])
        self.assertFalse(self.page(saved=False)["checked"])
        self.assertIs(True, self.page(tick="on")["saved"])
        self.assertIs(False, self.page(tick="off")["saved"])

    def test_windows_refusing_the_change_is_said_on_screen(self):
        kind, text = self.page(browserLinkError="Access is denied")["toasts"][-1]
        self.assertEqual("warn", kind)
        self.assertIn("Access is denied", text)


if __name__ == "__main__":
    unittest.main()
