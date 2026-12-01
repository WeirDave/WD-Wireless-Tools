"""What is shown as an error can be sent to somebody afterwards.

Messages left the screen after four seconds and were written nowhere: the log
held the server's own crashes, while a refusal a tool answered with, or an
error the page decided on, left no trace at all.

The routes are called through the real app, and the page's side runs in Node.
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

SHARED_JS = ROOT / "web" / "assets" / "js" / "wd-shared.js"
CLOUD_JS = ROOT / "web" / "assets" / "js" / "cloud.js"
NODE_TIMEOUT_S = 120


class _Client(unittest.TestCase):
    def setUp(self):
        self.client = server.app.test_client()
        server._answers_logged.clear()

    def post(self, path, body=None):
        return self.client.post(
            path, data=json.dumps(body or {}), content_type="application/json",
            headers={server.API_REQUEST_HEADER: "1"})


class AShownMessageIsWrittenDown(_Client):

    def test_it_is_logged_with_its_page_and_kind(self):
        with self.assertLogs("wd", "WARNING") as seen:
            r = self.post("/api/logs/notice", {
                "kind": "error", "page": "/cloud",
                "message": "Could not confirm\nthe result"})
        self.assertTrue(r.get_json()["ok"])
        self.assertIn("shown on /cloud [error]: Could not confirm the result",
                      seen.output[0])

    def test_a_signed_address_does_not_reach_the_log(self):
        with self.assertLogs("wd", "WARNING") as seen:
            self.post("/api/logs/notice", {"message":
                      "failed https://files.example.com/a?X-Amz-Signature=abc123"})
        self.assertNotIn("abc123", seen.output[0])

    def test_it_is_bounded(self):
        with self.assertLogs("wd", "WARNING") as seen:
            self.post("/api/logs/notice", {"message": "x" * 50000})
        self.assertLess(len(seen.output[0]), server.NOTICE_MAX_CHARS + 200)

    def test_an_empty_one_is_refused(self):
        self.assertEqual(400, self.post("/api/logs/notice", {}).status_code)

    def test_it_needs_the_local_api_header(self):
        r = self.client.post("/api/logs/recent", data="{}",
                             content_type="application/json")
        self.assertEqual(403, r.status_code)


class ARefusalFromCloudManagerIsWrittenDown(_Client):

    def test_the_error_and_its_explanation_are_logged_once(self):
        answer = {"error": "diverged", "message": "Both sides changed."}
        with mock.patch.dict(server.CLOUD_ACTIONS, {"invented": lambda d: answer}):
            with self.assertLogs("wd", "WARNING") as seen:
                self.assertEqual(answer, self.post("/api/cloud/invented").get_json())
                self.post("/api/cloud/invented")
        self.assertEqual(1, len(seen.output), seen.output)
        self.assertIn("cloud invented answered: diverged Both sides changed.",
                      seen.output[0])

    def test_success_is_not_logged(self):
        with mock.patch.dict(server.CLOUD_ACTIONS,
                             {"invented": lambda d: {"ok": True}}):
            with mock.patch.object(server.applog, "get_logger") as logger:
                self.post("/api/cloud/invented")
        logger.assert_not_called()


class CopyRecentLog(_Client):

    def setUp(self):
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="wd-recentlog-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.log = self.tmp / "app.log"
        patch = mock.patch.object(server.applog, "log_path", return_value=self.log)
        patch.start()
        self.addCleanup(patch.stop)

    def test_it_returns_the_end_of_the_log_in_whole_lines(self):
        lines = ["line %06d" % i for i in range(20000)]
        self.log.write_text("\n".join(lines) + "\n", encoding="utf-8")
        text = self.post("/api/logs/recent").get_json()["text"]
        got = text.splitlines()
        self.assertEqual(lines[-1], got[-1])
        self.assertEqual(got, lines[-len(got):])
        self.assertLessEqual(len(text), server.RECENT_LOG_BYTES)

    def test_no_log_yet_is_not_an_error(self):
        self.assertEqual({"ok": True, "text": ""},
                         self.post("/api/logs/recent").get_json())


PAGE = r"""
const fs = require('fs');
const shared = fs.readFileSync(process.argv[1], 'utf8');
const cloud = fs.readFileSync(process.argv[2], 'utf8');
function cut(src, from) {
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
const sent = [];
const WD = {};
const window = { location: { pathname: '/cloud' } };
const fetch = (url, o) => { sent.push([url, JSON.parse(o.body)]); return Promise.resolve(); };
eval(cut(shared, '  WD.logNotice = function') + ';');
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class ThePageSendsIt(unittest.TestCase):

    def run_node(self, body):
        r = subprocess.run(
            ["node", "-e", PAGE + "(async () => {" + body + "})();",
             str(SHARED_JS), str(CLOUD_JS)],
            capture_output=True, text=True, encoding="utf-8", timeout=NODE_TIMEOUT_S)
        if r.returncode != 0:
            raise AssertionError((r.stdout + r.stderr).strip())
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_errors_and_warnings_are_sent_and_good_news_is_not(self):
        got = self.run_node(r"""
          const shown = [];
          const stickyToast = (m) => shown.push(m);
          const document = { getElementById: () => null };
          eval(cut(shared, '  WD.toast = function') + ';');
          ['error', 'warn', 'success', 'info'].forEach(k => WD.toast(k + ' text', k));
          console.log(JSON.stringify({ sent, shown }));
        """)
        self.assertEqual(["error text", "warn text"], got["shown"])
        self.assertEqual(
            [["/api/logs/notice", {"kind": k, "message": k + " text", "page": "/cloud"}]
             for k in ("error", "warn")], got["sent"])

    def test_a_failed_operation_card_is_sent_too(self):
        got = self.run_node(r"""
          eval(cut(cloud, '\nfunction _logOpFailure('));
          _logOpFailure({ title: 'Replacing cloud', error: 'Upload failed' });
          console.log(JSON.stringify(sent));
        """)
        self.assertEqual("Replacing cloud: Upload failed", got[0][1]["message"])


if __name__ == "__main__":
    unittest.main()
