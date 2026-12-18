"""The two pieces of test plumbing that exist only for Safari.

They run in every browser job's process but do their work only in Safari, so a
fault in one is invisible everywhere except a Safari run that takes an hour. These
hold them in a plain unit test.

* `cpu_canvas_pages` puts a script in front of every page the test server
  serves, so that canvases are created readable. Safari on GitHub's virtual Macs
  throws on `getImageData` of any other kind, and the attribute that fixes it
  can only be given by a canvas's first `getContext`.
* The script does nothing unless the browser is Safari, so the other three keep
  the canvases the app really draws on.
"""
from __future__ import annotations

import json
import subprocess
import shutil
import unittest

from werkzeug.test import Client
from werkzeug.wrappers import Request, Response

from tests import browsers


def _app(environ, start_response):
    path = Request(environ).path
    if path == "/page":
        res = Response("<!DOCTYPE html><html><head><title>x</title></head><body></body></html>",
                       mimetype="text/html")
    elif path == "/data":
        res = Response(json.dumps({"head": "<head>"}), mimetype="application/json")
    else:
        res = Response("nope", status=404)
    return res(environ, start_response)


class ThePageScriptIsOnEveryPageAndOnlyPages(unittest.TestCase):
    def setUp(self):
        self.client = Client(browsers.cpu_canvas_pages(_app))

    def test_a_page_loads_the_script_before_anything_else_in_its_head(self):
        body = self.client.get("/page").get_data(as_text=True)
        self.assertIn('<head><script src="/__test__/cpu-canvas.js"></script><title>', body)
        self.assertEqual(body.count("cpu-canvas.js"), 1)

    def test_the_script_is_served_from_the_same_origin(self):
        res = self.client.get("/__test__/cpu-canvas.js")
        self.assertEqual(res.status_code, 200)
        self.assertIn("willReadFrequently", res.get_data(as_text=True))
        self.assertTrue(res.mimetype.endswith("javascript"))

    def test_an_answer_that_is_not_a_page_is_left_as_it_was(self):
        res = self.client.get("/data")
        self.assertEqual(json.loads(res.get_data(as_text=True)), {"head": "<head>"})
        self.assertEqual(self.client.get("/missing").status_code, 404)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class TheScriptActsOnlyInSafari(unittest.TestCase):
    """Run the real script against a stand-in for the browser's canvas."""

    def _asked_for(self, vendor):
        js = ("var seen = [];"
              "var canvas = {prototype: {getContext: function (k, o) { seen.push([k, o]); return {}; }}};"
              # Parameters, not `var`: Node has a global `navigator` of its own.
              "(function (navigator, HTMLCanvasElement) {" + browsers.CPU_CANVAS_JS +
              "  HTMLCanvasElement.prototype.getContext('2d', {alpha: false});"
              "  HTMLCanvasElement.prototype.getContext('webgl');"
              "})({vendor: %s}, canvas);"
              "console.log(JSON.stringify(seen));" % json.dumps(vendor))
        out = subprocess.run(["node", "-e", js], capture_output=True, text=True,
                             encoding="utf-8", timeout=30)
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)
        return json.loads(out.stdout)

    def test_safari_gets_a_canvas_it_can_read_and_keeps_its_other_options(self):
        two_d, gl = self._asked_for("Apple Computer, Inc.")
        self.assertEqual(two_d, ["2d", {"alpha": False, "willReadFrequently": True}])
        self.assertEqual(gl, ["webgl", None])

    def test_no_other_browser_has_its_canvas_changed(self):
        for vendor in ("Google Inc.", ""):
            with self.subTest(vendor=vendor):
                two_d, _gl = self._asked_for(vendor)
                self.assertEqual(two_d, ["2d", {"alpha": False}])


if __name__ == "__main__":
    unittest.main()
