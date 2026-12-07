"""What is drawn on a floor plan prints on the plan, in every browser.

Every map in the Report is a plan image with an SVG layer over it carrying the
AP numbers, coverage cells, channel labels and section shading. Printed from
Firefox, on a landscape sheet, the layer came out at about 87% of the plan and
pinned to its top left corner: AP 9 of a row of nine sat over the eighth room,
coverage stopped short of the right-hand wall, and a zoomed section's markers
were squeezed sideways. Chromium printed it true. The layer was absolutely
positioned at 100% of a box whose `max-width: 100%` Firefox resolved against
the portrait width; the image, in flow, filled the landscape sheet. The two now
share one grid cell, so they are one size whatever the browser decides.

Measured on paper: each plan's SVG gets a magenta rectangle exactly the size
of its viewBox, the report is printed, and the rectangle must cover the image
it sits on. Through WebDriver's print as well as Firefox's own Save to PDF the
old layout gave 0.867 of the image; Chromium 1.000.

The same sweep found the Change / Audit report's chips cut off at the edge of
the sheet - an antenna change names two part numbers of up to fifty characters,
on one line that could not wrap. The PDF held "…8dBi-RP-SM" and nothing after.
The whole part number must now be in the printed text.

Every sheet names its report. Most sheets of a report never said which
report they belonged to, so one taken out of a binder could not be put back.
A running line - report, project, revision - now prints on every sheet: in the
page margin in Chromium, with "Sheet N of M", and in Firefox, which has no
margin boxes, as a fixed-position line in a band the page keeps free at the
bottom of every sheet. On paper: every sheet of a split AP Installation,
portrait and landscape mixed, carries it, with nothing printed under it.

The server is ``http.server`` over ``web/``, never ``server.py``.
"""
from __future__ import annotations

from tests import browsers as _browsers

import base64
import io
import json
import re
import shutil
import tempfile
import threading
import time
import unittest
import zipfile
from functools import partial
from pathlib import Path

from tests.test_report_filename_browser import DROP_JS, _StubApi
from tests.test_report_heatmap_pages_browser import _png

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

LONG_A = "Fictional-Sector-Panel-Dual-Band-14dBi-N-Female-XL"
LONG_B = "Example-Patch-6GHz-8dBi-RP-SMA-Long-Cable-Assembly-50"


def _esx(variant: str) -> bytes:
    """One wide floor, forty omni APs to its right-hand edge and two
    directional ones. The "before" copy has the other long antenna and a wall
    mount on the directional pair, which is what puts long chips in the audit."""
    W, H = 1800, 1000
    aps, radios = [], []
    for i in range(42):
        aid = "ap-%02d" % i
        directional = i >= 40
        x = 100 + (i % 8) * 228 if not directional else (200 if i == 40 else 1600)
        y = 100 + (i // 8) * 190 if not directional else 950
        aps.append({"id": aid, "name": "Sample-AP%02d" % (i + 1), "vendor": "Vendo",
                    "model": "V-200E" if directional else "V-100",
                    "location": {"floorPlanId": "fl-1", "coord": {"x": x, "y": y}}})
        ant = "omni" if not directional else ("dirB" if variant == "before" else "dirA")
        radios.append({"id": aid + "-r", "accessPointId": aid, "radioTechnology": "IEEE802_11",
                       "antennaTypeId": ant, "transmitPower": 18, "antennaHeight": 3,
                       "antennaMounting": "WALL" if directional and variant == "before" else "CEILING",
                       "antennaDirection": 90 if directional else None,
                       "channelByCenterFrequencyDefinedNarrowChannels": [5180 + 20 * (i % 4)]})
    antennas = [
        {"id": "omni", "name": "Sample Omni", "directional": False, "apCoupling": "INTERNAL_ANTENNA"},
        {"id": "dirA", "name": LONG_A, "directional": True, "apCoupling": "EXTERNAL_ANTENNA"},
        {"id": "dirB", "name": LONG_B, "directional": True, "apCoupling": "EXTERNAL_ANTENNA"},
    ]
    members = {
        "project.json": {"project": {"id": "00000000-0000-4000-8000-0000000000ee",
                                     "name": "Sample Overlay Project"}},
        "accessPoints.json": {"accessPoints": aps},
        "simulatedRadios.json": {"simulatedRadios": radios},
        "antennaTypes.json": {"antennaTypes": antennas},
        "floorPlans.json": {"floorPlans": [{"id": "fl-1", "name": "Level 1 Sample", "width": W,
                                            "height": H, "metersPerUnit": 0.05, "imageId": "img-1"}]},
        "images.json": {"images": [{"id": "img-1", "imageFormat": "PNG"}]},
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("version", "1.0")
        for k, v in members.items():
            z.writestr(k, json.dumps(v))
        z.writestr("image-img-1", _png(W, H))
    return buf.getvalue()


BASELINE_JS = _browsers.REPORT_JS_HELPERS + """
var done = arguments[arguments.length - 1];
var bytes = Uint8Array.from(atob(arguments[0]), function (c) { return c.charCodeAt(0); });
var dt = new DataTransfer();
dt.items.add(new File([bytes], 'Before.esx', { type: 'application/octet-stream' }));
var inp = document.getElementById('baselineInput');
inp.files = dt.files;
inp.dispatchEvent(new Event('change', { bubbles: true }));
// Until the earlier file is read, the options panel does not name it.
wdWaitFor(function () {
  return (document.getElementById('reportOpts') || document.body)
    .innerText.indexOf('Before.esx') >= 0;
}, function () { done(true); });
"""

#: A magenta rectangle the size of each plan layer's viewBox, to find on paper.
MARK_JS = """
var n = 0;
document.querySelectorAll('#reportCanvas .rep-overview-plan > svg').forEach(function (s) {
  var vb = s.viewBox.baseVal;
  var r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  r.setAttribute('x', vb.x); r.setAttribute('y', vb.y);
  r.setAttribute('width', vb.width); r.setAttribute('height', vb.height);
  r.setAttribute('fill', 'none'); r.setAttribute('stroke', '#ff00ff');
  r.setAttribute('stroke-width', vb.width / 300);
  s.appendChild(r); n++;
});
return n;
"""


def _magenta(colour):
    return bool(colour) and all(abs(a - b) < 0.05 for a, b in zip(colour, (1, 0, 1)))


@unittest.skipUnless(HAVE_SELENIUM and HAVE_PYMUPDF, "selenium and PyMuPDF are needed to read the sheets")
class ThePlanLayerPrintsOnThePlan(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="wd-overlay-"))
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        cls.after = base64.b64encode(_esx("after")).decode("ascii")
        cls.before = base64.b64encode(_esx("before")).decode("ascii")
        _StubApi.report_settings = {}
        cls.httpd = _browsers.ExclusiveServer(("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
        cls.addClassCleanup(_browsers.stop_server, cls.httpd)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d/report.html" % cls.httpd.server_address[1]

    def _print(self, driver, report, setup=""):
        driver.get(self.url)
        driver.set_script_timeout(60)
        driver.execute_async_script(DROP_JS, self.after, "Sample Overlay Project.esx")
        driver.execute_script("window.repSheetsFollowDialog = false; markSheetPolicy();"
                              "selectReport(arguments[0]); goStage('configure');", report)
        if report == "audit":
            driver.execute_async_script(BASELINE_JS, self.before)
        if setup:
            driver.execute_script(setup)
        driver.execute_script("goStage('review');")
        # Wait for the plans to be on the sheets and their images decoded - the
        # fixed 2.5 s this was is what a busy runner overran.
        _browsers.wait_until(
            driver,
            "var svgs = document.querySelectorAll('#reportCanvas .rep-overview-plan > svg');"
            "var imgs = Array.from(document.querySelectorAll('#reportCanvas img'));"
            "return svgs.length > 0 && imgs.every(function (i) { return i.complete; });",
            "the plans drawn on the report", timeout=45)
        marked = driver.execute_script(MARK_JS)
        pdf = base64.b64decode(driver.print_page(PrintOptions()))
        return marked, pymupdf.open(stream=pdf, filetype="pdf")

    def _layers(self, doc):
        """(sheet, image box, layer box) for every printed plan."""
        out = []
        for i, page in enumerate(doc):
            images = [x["bbox"] for x in page.get_image_info() if x["bbox"][2] - x["bbox"][0] > 100]
            marks = [d["rect"] for d in page.get_drawings() if _magenta(d.get("color"))]
            for img, mark in zip(images, marks):
                out.append((i + 1, pymupdf.Rect(img), mark))
        return out

    def _check_layers(self, kind, report, setup="", seg=False):
        driver = _browsers.make_driver(kind, dict(_browsers.triple())[kind])
        if driver is None:
            return False
        try:
            if seg:
                setup += ("var b = document.querySelector('input[data-opt-id=\"segmented\"]');"
                          "if (!b.checked) b.click();"
                          "var g = document.querySelector('select[data-opt-id=\"segGranularity\"]');"
                          "if (g) { g.value = 'fine'; g.dispatchEvent(new Event('change', {bubbles: true})); }")
            marked, doc = self._print(driver, report, setup)
            layers = self._layers(doc)
            self.assertGreater(marked, 0, "%s %s: no plan layer was drawn" % (kind, report))
            self.assertTrue(layers, "%s %s: no plan found on paper" % (kind, report))
            if seg:
                self.assertGreater(driver.execute_script(
                    "return document.querySelectorAll('.rep-overview-plan[data-seg=\"1\"]').length"), 1,
                    "the floor was not split into sections")
            if seg:
                self._check_match_labels(kind, doc)
            for sheet, img, mark in layers:
                with self.subTest(browser=kind, report=report, sheet=sheet):
                    self.assertAlmostEqual(mark.width / img.width, 1, delta=0.02,
                                           msg="layer %s on image %s" % (mark, img))
                    self.assertAlmostEqual(mark.height / img.height, 1, delta=0.02,
                                           msg="layer %s on image %s" % (mark, img))
                    self.assertLess(abs(mark.x0 - img.x0) + abs(mark.y0 - img.y0), 4,
                                    "layer %s on image %s" % (mark, img))
            return True
        finally:
            _browsers.shut_down(driver)

    def _check_match_labels(self, kind, doc):
        """Each MATCH LINE label sits in the gutter beside the edge it names,
        outside the drawing. Firefox printed the right-hand one inside it."""
        seen = 0
        for i, page in enumerate(doc):
            images = [pymupdf.Rect(x["bbox"]) for x in page.get_image_info()
                      if x["bbox"][2] - x["bbox"][0] > 100]
            if not images:
                continue
            img = images[0]
            for b in page.get_text("dict")["blocks"]:
                for line in b.get("lines", []):
                    for span in line["spans"]:
                        if "MATCH LINE" not in span["text"]:
                            continue
                        seen += 1
                        r = pymupdf.Rect(span["bbox"])
                        with self.subTest(browser=kind, sheet=i + 1, label=span["text"][-12:]):
                            outside = (r.x0 >= img.x1 - 1 or r.x1 <= img.x0 + 1
                                       or r.y0 >= img.y1 - 1 or r.y1 <= img.y0 + 1)
                            self.assertTrue(outside, "label %s is on the plan %s" % (r, img))
                            self.assertLess(min(abs(r.x0 - img.x1), abs(img.x0 - r.x1),
                                                abs(r.y0 - img.y1), abs(img.y0 - r.y1)), 0.4 * 72,
                                            "label %s is not beside the plan %s" % (r, img))
        self.assertGreater(seen, 0, "%s: no match line label was printed" % kind)

    def test_the_layer_covers_the_plan_it_is_drawn_on(self):
        started = 0
        for kind, _binary in _browsers.triple():
            ran = False
            for report, seg in (("coverage", False), ("placement", False), ("location", True)):
                ran = self._check_layers(kind, report, seg=seg) or ran
            started += ran
        if not started:
            self.skipTest("no browser here could be started")

    def test_an_antenna_change_prints_both_part_numbers_whole(self):
        started = 0
        for kind, binary in _browsers.triple():
            driver = _browsers.make_driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                _marked, doc = self._print(driver, "audit")
                text = re.sub(r"\s+", "", "".join(page.get_text() for page in doc))
                with self.subTest(browser=kind):
                    self.assertIn("Antenna", text, "the audit printed no antenna change")
                    for name in (LONG_A, LONG_B):
                        self.assertIn(name, text, "%s: %s was cut off" % (kind, name))
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("no browser here could be started")

    def test_every_sheet_names_its_report_and_nothing_prints_under_it(self):
        started = 0
        segment = ("var b = document.querySelector('input[data-opt-id=\"segmented\"]');"
                   "if (!b.checked) b.click();")
        for kind, binary in _browsers.triple():
            driver = _browsers.make_driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                _marked, doc = self._print(driver, "location", segment)
                kinds = set()
                for i, page in enumerate(doc):
                    W, H = page.rect.width, page.rect.height
                    kinds.add(W > H)
                    spans = [s for b in page.get_text("dict")["blocks"] for l in b.get("lines", [])
                             for s in l["spans"] if s["text"].strip()]
                    line = [s for s in spans if s["text"].startswith("AP Installation · Sample Overlay Project")]
                    with self.subTest(browser=kind, sheet=i + 1):
                        self.assertTrue(line, "%s sheet %d of %d does not name its report" % (kind, i + 1, len(doc)))
                        top = min(s["bbox"][1] for s in line)
                        self.assertGreater(top, H - 60, "%s sheet %d: the line is not at the foot" % (kind, i + 1))
                        under = [s["text"][:30] for s in spans
                                 if s not in line and s["bbox"][3] > top + 0.5 and s["bbox"][1] < top + 8
                                 and not re.match(r"Sheet \d+ of \d+$|Revision ", s["text"])]
                        self.assertEqual(under, [], "%s sheet %d: printed under the running line" % (kind, i + 1))
                        if kind != "firefox":
                            self.assertIn("Sheet %d of %d" % (i + 1, len(doc)), page.get_text(),
                                          "%s sheet %d: no sheet number" % (kind, i + 1))
                self.assertEqual(kinds, {True, False}, "%s: the run did not mix portrait and landscape" % kind)
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("no browser here could be started")


if __name__ == "__main__":
    unittest.main()
