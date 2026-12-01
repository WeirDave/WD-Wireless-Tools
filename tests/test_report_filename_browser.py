"""The saved report file name, read off a real browser after a real drop.

Everything in ``test_report_filename`` runs the name builders directly, which
settles what they return and nothing about whether anything reaches them. The
drop zone is the front page of the Report tool and the folder lookup hangs off
it, so that gap is the whole feature: written and driven only in Node, the
lookup was never called at all and the file name came out exactly as it had
before - which is what this file was written after finding.

So a synthetic .esx is dropped on the real drop zone with a real DragEvent, the
page's own handlers run, and ``document.title`` is read back. That title is the
string the browser offers in the Save-as-PDF dialog, so it is the file name in
all but name.

The server is ``http.server`` over ``web/`` and answers ``/api/*`` itself,
never ``server.py``, which opens a browser window nobody closes. Answering
``settings/get`` matters rather than being scaffolding: it is what turns
``settingsAvailable`` on, and with it refused the page treats itself as the
hosted build and skips the lookup - which is how the first run of this file
passed a broken page in all three browsers.

Chrome, Edge and Firefox, per the standing rule.
"""
from __future__ import annotations

from tests import browsers as _browsers

import base64
import json
import shutil
import tempfile
import threading
import time
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"


BROWSERS = _browsers.triple()

SITE = "Northwind Traders - Building 4 - 1200 Fake Rd"
ESX_NAME = "B04 - PD.esx"

try:  # pragma: no cover - availability varies by machine
    from selenium import webdriver
    from selenium.common.exceptions import WebDriverException
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False


class _StubApi(SimpleHTTPRequestHandler):
    """web/ as files, /api/* as JSON. Every call is recorded.

    ``answer`` is what ``report/find_folder`` replies with; the test sets it
    per case, so the page's own request/response path runs rather than a
    stubbed function inside it.
    """

    answer = {"ok": False, "reason": "not_found"}
    calls = []
    #: What settings/get says is saved under "report". Empty is a fresh install.
    report_settings = {}
    #: Seconds settings/get takes to answer. A slow CI runner does this to the
    #: page for real: the project can be open before its settings have arrived.
    settings_delay = 0
    #: Seconds report/find_folder takes to answer: the gap in which the project
    #: is open and named after its file, and the folder has not yet arrived.
    find_delay = 0

    def log_message(self, *a):
        pass

    def _json(self, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if not self.path.startswith("/api/"):
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}") if length else {}
        except ValueError:
            body = {}
        action = self.path[len("/api/"):]
        type(self).calls.append((action, body))
        if action == "settings/get":
            if type(self).settings_delay:
                time.sleep(type(self).settings_delay)
            self._json({"ok": True, "settings": {
                "report": type(self).report_settings, "aprename": {}}})
        elif action == "report/find_folder":
            if type(self).find_delay:
                time.sleep(type(self).find_delay)
            self._json(type(self).answer)
        else:
            self._json({"ok": True})

    def do_GET(self):
        if self.path.startswith("/api/"):
            self._json({"ok": True, "exists": False})
            return
        super().do_GET()


#: Builds a File from bytes and drops it on the real drop zone, then reads the
#: title after the page has had time to parse and look the folder up. Kept as
#: it was: test_report_first_sheet_orientation_browser imports it and drives it
#: with execute_async_script, so it must still call its callback.
DROP_JS = """
var done = arguments[arguments.length - 1];
var bytes = Uint8Array.from(atob(arguments[0]), function (c) { return c.charCodeAt(0); });
var file = new File([bytes], arguments[1], { type: 'application/octet-stream' });
var dt = new DataTransfer();
dt.items.add(file);
var dz = document.getElementById('dropzone');
dz.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
setTimeout(function () { done(document.title); }, 2500);
"""

#: The same drop, returning at once: this file waits for what the drop causes
#: (the page asking the server where the job's folder is) instead of for a
#: guessed number of seconds.
DROP_NOW_JS = """
var bytes = Uint8Array.from(atob(arguments[0]), function (c) { return c.charCodeAt(0); });
var file = new File([bytes], arguments[1], { type: 'application/octet-stream' });
var dt = new DataTransfer();
dt.items.add(file);
var dz = document.getElementById('dropzone');
dz.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
"""

READY_JS = """
return document.readyState === 'complete'
  && typeof window.renderFilenamePreview === 'function'
  && !!document.getElementById('dropzone');
"""

OPEN_JS = """
var w = document.getElementById('workspace');
return !!w && w.classList.contains('active');
"""

PREVIEW_JS = """
window.renderFilenamePreview();
var host = document.getElementById('setNamePreview');
return host ? host.innerText : '';
"""


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class DroppedFileNamesTheReport(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from tests.esx_factory import make_esx
        cls.tmp = Path(tempfile.mkdtemp(prefix="wd-fname-browser-"))
        # Registered here rather than in tearDownClass so the cleanup cannot be
        # separated from the thing it cleans up - the suite leaked 116 temp
        # directories a run before that rule existed.
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        esx = make_esx(cls.tmp / ESX_NAME)
        cls.b64 = base64.b64encode(esx.read_bytes()).decode("ascii")
        cls.size = esx.stat().st_size
        cls.httpd = _browsers.ExclusiveServer(
            ("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = "http://127.0.0.1:%d/report.html" % cls.port

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    @staticmethod
    def _driver(kind, binary):
        """A headless driver, or None when it will not start - so one missing
        browser cannot fail the run on a machine that has the other two, and CI
        (which has none of the three at these paths) skips rather than fails."""
        if not Path(binary).exists():
            return None
        try:
            if kind == "safari":
                return _browsers.safari_driver()
            if kind == "firefox":
                o = webdriver.FirefoxOptions()
                o.binary_location = binary
                o.add_argument("-headless")
                return webdriver.Firefox(options=o)
            if kind == "chrome":
                o = webdriver.ChromeOptions()
                o.binary_location = binary
                o.add_argument("--headless=new")
                o.add_argument("--no-sandbox")
                return webdriver.Chrome(options=o)
            o = webdriver.EdgeOptions()
            o.binary_location = binary
            o.add_argument("--headless=new")
            return webdriver.Edge(options=o)
        except (WebDriverException, OSError):
            return None

    def _drop(self, driver, answer):
        _StubApi.answer = answer
        _StubApi.calls = []
        driver.get(self.url)
        # Ready is the page's scripts having run and it having read its settings,
        # not 1.2 seconds. A busy CI runner took longer than that and the drop
        # landed on a page that was not listening yet, so the title stayed
        # "WD Report".
        self.assertTrue(self._wait_until(lambda: driver.execute_script(READY_JS), 30),
                        "the report page never finished loading")
        self.assertTrue(
            self._wait_until(lambda: any(a == "settings/get" for (a, _) in _StubApi.calls), 30),
            "the report page never read its settings")
        driver.execute_script(DROP_NOW_JS, self.b64, ESX_NAME)
        # The page parses the file and then asks where the folder is; the answer
        # is local and instant, so once the question has been asked the title
        # only needs to stop moving. A refused lookup leaves the old title, so
        # "stopped changing" is the signal, not "changed".
        self._wait_until(
            lambda: any(a == "report/find_folder" for (a, _) in _StubApi.calls), 30)
        # The folder is asked for *before* the project is parsed, so the title
        # is still the page's own until the parse finishes - and on a slow
        # runner that is longer than "stopped changing for 0.4 s", which read
        # "WD Report" back as the settled name. A real project always renames
        # the tab, so wait for it to leave the page's title first (bounded; a
        # parse that never finishes is a failure of the assertion below).
        self._wait_until(lambda: driver.title != "WD Report", 30)
        # ...and leaving "WD Report" is not the same as being named: a settings
        # answer arriving while the folder lookup is out names the report after
        # the file alone for a moment, and a slow runner held that for longer
        # than the settle below. The workspace opening is the page saying the
        # project is loaded and named, so that is what is waited for.
        self._wait_until(lambda: driver.execute_script(OPEN_JS), 30)
        title = self._settled_title(driver)
        asked = [b for (a, b) in _StubApi.calls if a == "report/find_folder"]
        return title, asked

    @staticmethod
    def _wait_until(condition, seconds):
        """Poll for `condition`; return whether it came true. A lookup that
        never happens is a finding for the assertion that follows, with its own
        message, not a timeout traceback from here."""
        end = time.time() + seconds
        while time.time() < end:
            if condition():
                return True
            time.sleep(0.1)
        return False

    @staticmethod
    def _settled_title(driver):
        """The title once two reads, 0.4 s apart, agree (bounded at 15 s)."""
        previous = driver.execute_script("return document.title;")
        end = time.time() + 15
        while time.time() < end:
            time.sleep(0.4)
            current = driver.execute_script("return document.title;")
            if current == previous:
                return current
            previous = current
        return previous

    def _each_browser(self):
        started = 0
        for kind, binary in BROWSERS:
            driver = self._driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                yield kind, driver
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("none of Firefox, Chrome or Edge would start")

    def test_the_site_reaches_the_title_after_a_plain_drop(self):
        """The whole point. A drop carries no path, so the page has to ask -
        and until it did, every report opened from the front page was named
        after the .esx and not after the job."""
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                title, asked = self._drop(driver, {"ok": True, "folder": SITE})
                self.assertEqual(title, "Report - AP Installation - " + SITE + " - v1")
                self.assertTrue(asked, "the drop never looked the folder up")

    def test_a_revision_nobody_typed_is_v1_and_one_that_was_typed_wins(self):
        """Every report carries a revision. Blank used to drop out of the name
        without a word, which read as the naming scheme not working; v1 is the
        starting point and is replaced by whatever is saved in Settings."""
        try:
            for saved, want in (({}, "v1"), ({"revision": ""}, "v1"),
                                ({"revision": "Rev B"}, "Rev B")):
                _StubApi.report_settings = saved
                for kind, driver in self._each_browser():
                    with self.subTest(browser=kind, saved=saved):
                        title, _ = self._drop(driver, {"ok": True, "folder": SITE})
                        self.assertEqual(
                            title, "Report - AP Installation - " + SITE + " - " + want)
        finally:
            _StubApi.report_settings = {}

    def test_settings_that_arrive_after_the_project_still_reach_the_name(self):
        """The project was open and named before settings/get answered, so the
        title was built without the saved revision - or without the v1 default -
        and nothing named it again. Found on a slow CI runner, where the drop
        beat the settings by a wide margin; the answer is to re-name the report
        when settings land. Held here by delaying the answer."""
        try:
            for saved, want in (({}, "v1"), ({"revision": "Rev B"}, "Rev B")):
                _StubApi.report_settings = saved
                _StubApi.settings_delay = 2.5
                for kind, driver in self._each_browser():
                    with self.subTest(browser=kind, saved=saved):
                        _StubApi.answer = {"ok": False, "reason": "not_found"}
                        _StubApi.calls = []
                        driver.get(self.url)
                        self.assertTrue(self._wait_until(
                            lambda: driver.execute_script(READY_JS), 30))
                        # Dropped while settings/get is still in flight.
                        self.assertTrue(self._wait_until(
                            lambda: any(a == "settings/get" for (a, _) in _StubApi.calls), 30))
                        driver.execute_script(DROP_NOW_JS, self.b64, ESX_NAME)
                        end = "B04 - PD - " + want
                        self.assertTrue(
                            self._wait_until(lambda: driver.title.endswith(end), 30),
                            "the title is %r and never picked up %r after the settings "
                            "arrived" % (driver.title, want))
        finally:
            _StubApi.report_settings = {}
            _StubApi.settings_delay = 0

    def test_settings_arriving_before_the_folder_do_not_name_the_report_without_it(self):
        """The project's file name is known before its folder is, and a settings
        answer landing in that gap re-named the report after the file alone;
        the site only joined the name when loading finished. Held by making
        both answers slow and watching every title the tab has on the way."""
        stem_only = "Report - AP Installation - B04 - PD - v1"
        try:
            _StubApi.settings_delay = 1.0
            _StubApi.find_delay = 3.0
            for kind, driver in self._each_browser():
                with self.subTest(browser=kind):
                    _StubApi.answer = {"ok": True, "folder": SITE}
                    _StubApi.calls = []
                    driver.get(self.url)
                    self.assertTrue(self._wait_until(lambda: driver.execute_script(READY_JS), 30))
                    self.assertTrue(self._wait_until(
                        lambda: any(a == "settings/get" for (a, _) in _StubApi.calls), 30))
                    driver.execute_script(DROP_NOW_JS, self.b64, ESX_NAME)
                    seen = []

                    def named():
                        seen.append(driver.title)
                        return driver.title.endswith(SITE + " - v1")
                    if not self._wait_until(named, 40):
                        #: Seen on a CI runner and not reproduced. The page's
                        #: own reason says which step gave up.
                        self.fail(
                            "the site never reached the title; saw %r; the page "
                            "says %r; it asked for %r"
                            % (seen[-1:], driver.execute_script(PREVIEW_JS),
                               [a for a, _ in _StubApi.calls]))
                    self.assertNotIn(stem_only, seen,
                                     "the report was named without its site on the way")
        finally:
            _StubApi.settings_delay = 0
            _StubApi.find_delay = 0

    def test_the_title_is_still_the_name_when_the_print_dialog_opens(self):
        """What a destination reads is `document.title` at the instant
        `window.print()` runs, not after the drop. `printReport` is run for
        real with only `print` replaced, and the title is read inside it - so a
        beforeprint handler, a theme switch or anything else between the click
        and the dialog that disturbed the name would show here."""
        probe = (
            "var done = arguments[arguments.length - 1];"
            "var seen = null;"
            "window.print = function () { seen = document.title; };"
            "window.printReport().then(function () { done(seen); });")
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                self._drop(driver, {"ok": True, "folder": SITE})
                driver.set_script_timeout(60)
                at_print = driver.execute_async_script(probe)
                self.assertEqual(
                    at_print, "Report - AP Installation - " + SITE + " - v1")

    def test_it_asks_with_the_name_and_the_byte_size(self):
        """The size is what makes the answer safe to act on: two buildings
        surveyed from one template share a file name."""
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                _, asked = self._drop(driver, {"ok": True, "folder": SITE})
                self.assertTrue(asked, "the drop never looked the folder up")
                self.assertEqual(asked[0].get("name"), ESX_NAME)
                self.assertEqual(asked[0].get("size"), self.size)

    def test_a_refused_lookup_leaves_the_old_name_and_says_why(self):
        """Every way the lookup can come back empty has to cost nothing and be
        explainable. "The site is missing and I cannot tell why" is the state
        the whole preview exists to prevent."""
        cases = [
            ({"ok": False, "reason": "no_root"}, "Local project folder"),
            ({"ok": False, "reason": "ambiguous", "count": 2}, "more than one project"),
            ({"ok": False, "reason": "not_found"}, "was not found"),
        ]
        for kind, driver in self._each_browser():
            for answer, phrase in cases:
                with self.subTest(browser=kind, reason=answer["reason"]):
                    title, asked = self._drop(driver, answer)
                    self.assertEqual(title, "Report - AP Installation - B04 - PD - v1")
                    self.assertTrue(asked, "the drop never looked the folder up")
                    preview = driver.execute_script(PREVIEW_JS)
                    self.assertIn(phrase, preview)
