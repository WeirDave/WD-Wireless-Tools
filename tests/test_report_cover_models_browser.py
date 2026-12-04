"""The AP models on a report's cover sit under the AP total, and print.

The cover lists each AP model and how many of it directly beneath the access
point total. What only shows in a browser is whether it lands there: a list
in the stat's own column, under the number, every name on one line with its
count, clear of the floor plan figure beside it, and the whole cover still one
sheet on paper.

This drops an invented project with two AP models on the real Report page
(``http.server`` over ``web/`` with a stub API, never ``server.py``), measures
the rendered cover in every browser, and - where WebDriver can print - prints
it and reads the first sheet back.
"""
from __future__ import annotations

import base64
import io
import json
import shutil
import tempfile
import threading
import time
import unittest
import zipfile
from functools import partial
from pathlib import Path

from tests import browsers as _browsers
from tests import test_report_first_sheet_orientation_browser as _first_sheet
from tests.test_report_filename_browser import DROP_JS, _StubApi

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    from selenium.webdriver.common.print_page_options import PrintOptions
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False

try:  # pragma: no cover
    import pymupdf
    HAVE_PYMUPDF = True
except ImportError:  # pragma: no cover
    HAVE_PYMUPDF = False

#: Invented models: four of one, two of another.
MODELS = [("Vendo", "V-100")] * 4 + [("Vendo", "V-200E")] * 2


def _sheets():
    return _first_sheet.EverySheetIsThePaperItsPageAskedFor


def _with_models(esx: Path) -> bytes:
    """The factory project with a vendor and model on each AP."""
    out = io.BytesIO()
    with zipfile.ZipFile(esx) as src, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data = src.read(info.filename)
            if info.filename == "accessPoints.json":
                doc = json.loads(data)
                for ap, (vendor, model) in zip(doc["accessPoints"], MODELS):
                    ap["vendor"], ap["model"] = vendor, model
                data = json.dumps(doc).encode("utf-8")
            dst.writestr(info, data)
    return out.getvalue()


#: The AP stat, its parts and its neighbour, in CSS pixels.
MEASURE_JS = """
var cover = document.querySelector('#reportCanvas .rep-cover');
if (!cover) return null;
function box(el) { var r = el.getBoundingClientRect();
  return { l: r.left, r: r.right, t: r.top, b: r.bottom }; }
var stat = cover.querySelector('.rep-cover-stat--aps');
var others = Array.from(cover.querySelectorAll('.rep-cover-stat')).filter(function (s) { return s !== stat; });
return {
  cover: box(cover), stat: stat && box(stat),
  total: stat && box(stat.querySelector(':scope > b')),
  label: stat && box(stat.querySelector(':scope > span')),
  labelText: stat && stat.querySelector(':scope > span').textContent,
  others: others.map(box),
  rows: stat ? Array.from(stat.querySelectorAll('.rep-cover-models tr')).map(function (tr) {
    return { name: tr.cells[0].textContent, n: tr.cells[1].textContent,
             nameBox: box(tr.cells[0]), nBox: box(tr.cells[1]),
             nameLines: Math.round(tr.cells[0].getBoundingClientRect().height
                                   / parseFloat(getComputedStyle(tr.cells[0]).lineHeight || 16)) };
  }) : [],
};
"""


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class TheModelsSitUnderTheTotal(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        from tests.esx_factory import make_esx
        cls.tmp = Path(tempfile.mkdtemp(prefix="wd-cover-models-"))
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        esx = make_esx(cls.tmp / "Sample.esx", floors=2, aps=len(MODELS), placed=True)
        cls.b64 = base64.b64encode(_with_models(esx)).decode("ascii")
        _StubApi.report_settings = {}
        cls.httpd = _browsers.ExclusiveServer(
            ("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
        cls.addClassCleanup(_browsers.stop_server, cls.httpd)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d/report.html" % cls.httpd.server_address[1]

    def _render(self, driver):
        driver.get(self.url)
        time.sleep(1.2)
        driver.set_script_timeout(60)
        driver.execute_async_script(DROP_JS, self.b64, "Sample.esx")
        # The Summary counts every AP in the project, with no filter between.
        driver.execute_script(
            "selectReport('summary');"
            "var c = document.getElementById('optCover');"
            "if (!c.checked) c.click();"
            "goStage('review');")
        deadline = time.time() + 20
        m = None
        while time.time() < deadline:
            m = driver.execute_script(MEASURE_JS)
            if m and m["rows"]:
                break
            time.sleep(0.25)
        return m

    def _check_layout(self, kind, m):
        self.assertIsNotNone(m, "%s: no cover rendered" % kind)
        self.assertEqual([(r["name"], r["n"]) for r in m["rows"]],
                         [("Vendo · V-100", "4"), ("Vendo · V-200E", "2")], kind)
        self.assertEqual(m["labelText"], "Access points", kind)
        top = m["rows"][0]["nameBox"]["t"]
        self.assertGreaterEqual(top, m["label"]["b"] - 1,
                                "%s: the models start above the total's label" % kind)
        self.assertLess(top - m["label"]["b"], 40,
                        "%s: the models are not directly under the total" % kind)
        for row in m["rows"]:
            nb, cb = row["nameBox"], row["nBox"]
            self.assertLess(abs(nb["t"] - cb["t"]), 2, "%s: %r and its count on different rows" % (kind, row["name"]))
            self.assertGreater(cb["l"], nb["r"] - 1, "%s: count overlaps %r" % (kind, row["name"]))
            self.assertEqual(row["nameLines"], 1, "%s: %r wraps" % (kind, row["name"]))
            for o in m["others"]:
                clear = cb["r"] <= o["l"] + 1 or nb["l"] >= o["r"] - 1 or nb["t"] >= o["b"]
                self.assertTrue(clear, "%s: %r runs into the stat beside it" % (kind, row["name"]))
            self.assertTrue(m["cover"]["l"] <= nb["l"] and cb["r"] <= m["cover"]["r"]
                            and cb["b"] <= m["cover"]["b"], "%s: off the cover" % kind)

    def _check_print(self, kind, pdf):
        with pymupdf.open(stream=pdf, filetype="pdf") as doc:
            page = doc[0]
            spans = [s for b in page.get_text("dict")["blocks"] for l in b.get("lines", [])
                     for s in l["spans"] if s["text"].strip()]
            words = page.get_text("words")
        text = " ".join(s["text"] for s in spans)
        for want in ("V-100", "V-200E"):
            self.assertIn(want, text, "%s: %s is not on the cover sheet" % (kind, want))
        small = [(s["text"], round(s["size"], 1)) for s in spans if s["size"] < 6]
        self.assertEqual(small, [], "%s: text under 6pt" % kind)
        label = [w for w in words if w[4].upper() == "ACCESS"]
        model = [w for w in words if w[4] == "V-100"]
        self.assertTrue(label and model, kind)
        self.assertGreater(model[0][1], label[0][3] - 1, "%s: the models print above the label" % kind)
        overlaps = []
        for i, a in enumerate(spans):
            for b in spans[i + 1:]:
                ax0, ay0, ax1, ay1 = a["bbox"]
                bx0, by0, bx1, by1 = b["bbox"]
                w = min(ax1, bx1) - max(ax0, bx0)
                h = min(ay1, by1) - max(ay0, by0)
                if w > 2 and h > 0.5 * min(ay1 - ay0, by1 - by0):
                    overlaps.append((a["text"], b["text"]))
        self.assertEqual(overlaps, [], "%s: text printed on text" % kind)

    def test_the_models_are_under_the_total_on_screen_and_on_paper(self):
        started = 0
        for kind, binary in _browsers.triple():
            driver = _sheets()._driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                with self.subTest(browser=kind):
                    self._check_layout(kind, self._render(driver))
                    if kind == "safari":
                        continue  # safaridriver has no Print Page command
                    pdf = base64.b64decode(driver.print_page(PrintOptions()))
                    if HAVE_PYMUPDF:
                        self._check_print(kind, pdf)
                    # The cover is still one sheet: the report prints as many
                    # sheets with the model list as without it.
                    driver.execute_script(
                        "document.querySelector('.rep-cover-models').style.display = 'none';")
                    without = base64.b64decode(driver.print_page(PrintOptions()))
                    from tests.pdf_sheets import orientations
                    self.assertEqual(len(orientations(pdf)), len(orientations(without)),
                                     "%s: the model list added a sheet" % kind)
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("no browser here could be started")


if __name__ == "__main__":
    unittest.main()
