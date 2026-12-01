"""What gets pasted into a public bug report carries nothing private.

The log holds folder paths, project names and addresses. Every one below is
invented; the real route builds the report from a log written here.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import server
from tools import bug_report

SHARED_JS = ROOT / "web" / "assets" / "js" / "wd-shared.js"

PRIVATE = [
    "pat.example", "Quillfeather", "Larkspur Annex", "someone@example.invalid",
    "files.example.invalid", "0a1b2c3d-1111-2222-3333-444455556666",
    "127.0.0.1",
]

LOG = "\n".join([
    "2026-01-02 03:04:05,001 INFO    wd: started in C:\\Users\\pat.example\\app",
    "2026-01-02 03:04:06,001 WARNING wd: cloud replace answered: Could not read "
    "C:\\Users\\pat.example\\OneDrive - Quillfeather\\Larkspur Annex\\L1.esx: locked",
    "2026-01-02 03:04:07,001 WARNING wd: shown on /cloud [warn]: re-share it "
    "with someone@example.invalid",
    "2026-01-02 03:04:08,001 WARNING wd: shown on /cloud [error]: The cloud copy "
    "of \"Larkspur Annex - PD\" for Larkspur Annex is project "
    "0a1b2c3d-1111-2222-3333-444455556666 at https://files.example.invalid/x?k=1 "
    "via 127.0.0.1",
    "2026-01-02 03:04:09,001 ERROR   wd: POST /api/cloud/x failed: boom",
    "Traceback (most recent call last):",
    "  File \"C:\\Users\\pat.example\\app\\tools\\cloud_manager.py\", line 42, in x",
    "    open('/Users/pat.example/Larkspur Annex/a.json')",
    "RuntimeError: boom",
])


class TheTextIsClean(unittest.TestCase):

    def setUp(self):
        self.text = bug_report.build(
            LOG, {"WD Wireless Tools": "0.0.0"}, names=["Larkspur Annex"])

    def test_nothing_private_is_left(self):
        for secret in PRIVATE:
            self.assertNotIn(secret.lower(), self.text.lower(), self.text)

    def test_what_went_wrong_is_still_there(self):
        for kept in ("WD Wireless Tools: 0.0.0", "cloud replace answered",
                     "locked", "[error]: The cloud copy", "cloud_manager.py",
                     "line 42", "RuntimeError: boom"):
            self.assertIn(kept, self.text)

    def test_routine_lines_are_left_out(self):
        self.assertNotIn("started in", self.text)

    def test_each_kind_of_path_goes(self):
        for path in ("C:/Work/Quillfeather/x.esx", "\\\\host\\Quillfeather\\x",
                     "/home/Quillfeather/file", "/Volumes/Quillfeather/a b/c.png"):
            self.assertNotIn("Quillfeather",
                             bug_report.scrub("bad " + path), path)

    def test_only_warnings_and_errors_are_taken_with_their_tracebacks(self):
        found = bug_report.recent_problems(LOG)
        self.assertEqual(4, len(found), found)
        self.assertTrue(found[-1].endswith("RuntimeError: boom"), found[-1])
        self.assertIn("Traceback", found[-1])

    def test_a_token_goes_and_a_long_function_name_stays(self):
        key = "A1b2C3d4" * 6
        name = "_assert_nothing_is_left_off_the_floor_plan"
        text = bug_report.scrub("in %s with %s" % (name, key))
        self.assertIn(name, text)
        self.assertNotIn(key, text)

    def test_a_long_log_is_cut_to_its_end(self):
        many = "\n".join("2026-01-02 03:04:05,001 ERROR   wd: fault %d %s"
                         % (i, "word " * 200) for i in range(100))
        text = bug_report.build(many, {})
        self.assertIn("fault 99", text)
        self.assertLessEqual(len(text), bug_report.MAX_CHARS + 100)

    def test_an_empty_log_says_so(self):
        self.assertIn("(none recorded)", bug_report.build("", {}))


class TheRouteKnowsTheNamesOnThisMachine(unittest.TestCase):
    """A name written bare in a sentence is only removed if the server knows
    it: from the folders on disk, and from what Cloud Manager has listed."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wd-bugreport-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        (self.tmp / "Brindle Wharf").mkdir()
        (self.tmp / "Brindle Wharf" / "Mezzanine Plan.esx").write_bytes(b"x")
        log = self.tmp / "app.log"
        log.write_text(
            "2026-01-02 03:04:05,001 ERROR   wd: Brindle Wharf and Mezzanine Plan "
            "and Corbel Yard failed in the cloud\n", encoding="utf-8")
        for patch in (
                mock.patch.object(server.applog, "log_path", return_value=log),
                mock.patch.object(server, "_project_folders",
                                  return_value=[str(self.tmp)])):
            patch.start()
            self.addCleanup(patch.stop)
        server._seen_names.clear()
        self.addCleanup(server._seen_names.clear)

    def test_folder_project_and_listed_names_are_removed(self):
        client = server.app.test_client()
        headers = {server.API_REQUEST_HEADER: "1"}
        listing = {"matched": [{"cloud": {"name": "Corbel Yard"}}]}
        with mock.patch.dict(server.CLOUD_ACTIONS, {"invented": lambda d: listing}):
            client.post("/api/cloud/invented", headers=headers, json={})
        text = client.post("/api/logs/report", headers=headers,
                           json={}).get_json()["text"]
        for name in ("Brindle Wharf", "Mezzanine Plan", "Corbel Yard"):
            self.assertNotIn(name, text)
        self.assertIn("failed in the cloud", text,
                      "the suite's own words are not names")


PROBE = r"""
const src = require('fs').readFileSync(process.argv[1], 'utf8');
function cut(from) {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(from + ' moved');
  let b = a, depth = 0, seen = false;
  while (b < src.length && !(seen && depth === 0)) {
    if (src[b] === '{') { depth++; seen = true; }
    else if (src[b] === '}') depth--;
    b++;
  }
  return src.slice(a, b);
}
const WD = {}, asked = [], written = [];
const els = { wdAboutLogText: { hidden: true, value: '', select() {} },
              wdAboutReportNote: { hidden: true } };
const document = { getElementById: (id) => els[id] };
const window = { location: { pathname: '/cloud' } };
const navigator = { userAgent: 'Invented/1.0',
  clipboard: { writeText: (t) => { written.push(t); return Promise.resolve(); } } };
WD.api = (a) => { asked.push(a); return Promise.resolve({ ok: true, text: 'cleaned' }); };
eval(cut('  WD.copyBugReport = function') + ';');
const button = {};
WD.copyBugReport(button).then(() => console.log(JSON.stringify(
  { asked, written, button: button.textContent, box: els.wdAboutLogText,
    note: els.wdAboutReportNote })));
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheButtonShowsWhatItCopies(unittest.TestCase):

    def test_it_asks_for_the_cleaned_text_and_puts_it_on_screen(self):
        r = subprocess.run(["node", "-e", PROBE, str(SHARED_JS)],
                           capture_output=True, text=True, encoding="utf-8",
                           timeout=120)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        got = json.loads(r.stdout)
        self.assertEqual(["logs/report"], got["asked"],
                         "never the full log for a public report")
        self.assertEqual(got["written"], [got["box"]["value"]])
        self.assertIn("cleaned", got["box"]["value"])
        self.assertIn("Invented/1.0", got["box"]["value"])
        self.assertFalse(got["box"]["hidden"])
        self.assertFalse(got["note"]["hidden"])
        self.assertEqual("Copied", got["button"])


if __name__ == "__main__":
    unittest.main()
