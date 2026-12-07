"""The installation and aiming tables sit on a sheet, as they print.

The review stage is a preview of the printout: every page of a report is a
white sheet on the grey canvas. The AP Installation report's per-floor table
and the Antenna Aim Sheet's table are each wrapped in a section of their own,
and neither section was a sheet, so on screen both tables ran the full width
of the window with nothing behind them while every page around them sat on
one. Their columns also took their widths from their content on screen and
from the table's colgroup on paper, so the two did not match.

This drops an invented project on the real Report page (``http.server`` over
``web/`` with a stub API, never ``server.py``), renders both reports, and
measures them: each table is inside a sheet the same width as the report's
other sheets, it fits inside that sheet, its columns are the widths it prints
with, and no value spills out of its cell.
"""
from __future__ import annotations

import base64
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
from tests.test_change_audit_browser import PNG_1X1
from tests.test_report_filename_browser import DROP_JS, _StubApi

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False


def _ap(ap_id, name, floor, x, y):
    return {"id": ap_id, "name": name, "vendor": "Vendo", "model": "V-100X",
            "location": {"floorPlanId": floor, "coord": {"x": x, "y": y}}}


def _radio(ap_id, freq, direction, tilt):
    return {"id": "r-%s-%d" % (ap_id, freq), "accessPointId": ap_id,
            "radioTechnology": "IEEE802_11", "antennaTypeId": "panel",
            "antennaMounting": "WALL", "antennaHeight": 4.2, "transmitPower": 14.0,
            "antennaDirection": direction, "antennaTilt": tilt,
            "channelByCenterFrequencyDefinedNarrowChannels": [freq]}


#: Two floors of directional APs. One name is a single token wider than its
#: column, which is what moves every column when widths follow the content.
APS = [
    _ap("a%d" % i, ("Sample-Bldg-Level-%d-East-Wing-Corridor-Ceiling-Mount-AP%02d"
                    % (1 + i % 2, i)) if i == 3
        else "Sample-AP%02d" % i, "fl%d" % (1 + i % 2), 80 + 70 * i, 120 + 40 * (i % 3))
    for i in range(1, 9)
]
#: Every other AP is coloured, so the installation table carries its squares:
#: the "spills" check then covers the number column with a square in it.
for _coloured in APS[::2]:
    _coloured["color"] = "#FF0000"
RADIOS = [r for i, ap in enumerate(APS, 1)
          for r in (_radio(ap["id"], 5180 + 20 * (i % 4), 45.0 * i, -10.0),
                    _radio(ap["id"], 2412 + 25 * (i % 3), 45.0 * i, -10.0))]


def _write_esx(path: Path) -> Path:
    members = {
        "project.json": {"project": {"id": "sheets-1", "name": "Sheet Sample"}},
        "floorPlans.json": {"floorPlans": [
            {"id": "fl%d" % n, "name": "Level %d" % n, "width": 800.0, "height": 600.0,
             "metersPerUnit": 0.05, "imageId": "im"} for n in (1, 2)]},
        "images.json": {"images": [{"id": "im", "imageFormat": "PNG",
                                    "resolutionWidth": 800.0, "resolutionHeight": 600.0}]},
        "accessPoints.json": {"accessPoints": APS},
        "simulatedRadios.json": {"simulatedRadios": RADIOS},
        "antennaTypes.json": {"antennaTypes": [
            {"id": "panel", "name": "Sample Panel 8 dBi", "directional": True}]},
        "buildings.json": {"buildings": []},
        "buildingFloors.json": {"buildingFloors": []},
        "notes.json": {"notes": []},
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for member, doc in members.items():
            z.writestr(member, json.dumps(doc))
        z.writestr("image-im", PNG_1X1)
    return path


#: Every table matching the selector, measured against the sheet it sits on,
#: plus the width of every sheet in the report.
MEASURE_JS = """
var sel = arguments[0];
var canvas = document.getElementById('reportCanvas');
function isSheet(el) {
  var cs = getComputedStyle(el);
  return cs.boxShadow !== 'none' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)'
    && cs.backgroundColor !== 'transparent';
}
function sheetOf(el) {
  var s = el.parentElement;
  while (s && s !== canvas && !isSheet(s)) s = s.parentElement;
  return s && s !== canvas ? s : null;
}
var sheets = Array.from(canvas.querySelectorAll('*')).filter(function (el) {
  return el.getBoundingClientRect().width > 0 && isSheet(el) && !sheetOf(el);
}).map(function (el) { return el.getBoundingClientRect().width; });
var tables = Array.from(canvas.querySelectorAll(sel)).map(function (t) {
  var s = sheetOf(t);
  var tb = t.getBoundingClientRect(), sb = s && s.getBoundingClientRect();
  var cols = Array.from(t.querySelectorAll('col')).map(function (c) {
    var v = c.style.getPropertyValue('--print-col-w') || c.style.width;
    return parseFloat(v);
  });
  var heads = Array.from(t.querySelectorAll('thead th')).map(function (th) {
    return th.getBoundingClientRect().width / tb.width * 100;
  });
  var spills = [];
  t.querySelectorAll('tbody td').forEach(function (td) {
    if (!td.classList.contains('rep-ellip') && td.scrollWidth > td.clientWidth + 1)
      spills.push(td.textContent);
  });
  var squares = Array.from(t.querySelectorAll('.rep-ap-chip:not(.rep-ap-chip--none)'))
    .map(function (c) {
      return [Math.round(c.getBoundingClientRect().width), getComputedStyle(c).backgroundColor];
    });
  return { squares: squares, sheet: sb ? { l: sb.left, r: sb.right, w: sb.width } : null,
           table: { l: tb.left, r: tb.right }, cols: cols, heads: heads,
           spills: spills, rows: t.querySelectorAll('tbody tr').length };
});
return { sheets: sheets, tables: tables };
"""


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class TheTablesSitOnASheet(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="wd-table-sheets-"))
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        cls.b64 = base64.b64encode(
            _write_esx(cls.tmp / "Sheet Sample.esx").read_bytes()).decode("ascii")
        _StubApi.report_settings = {}
        cls.httpd = _browsers.ExclusiveServer(
            ("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
        cls.addClassCleanup(_browsers.stop_server, cls.httpd)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d/report.html" % cls.httpd.server_address[1]

    def _measure(self, driver, report, selector):
        driver.execute_script("selectReport(arguments[0]); goStage('review');", report)
        deadline = time.time() + 20
        m = None
        while time.time() < deadline:
            m = driver.execute_script(MEASURE_JS, selector)
            # The tables are in the page before the sheets behind them are laid
            # out, so "tables found" is not "ready": a pass that measured at that
            # moment found no sheets and died on max() of an empty list. Wait for
            # the sheets, and for each table to have one.
            if (m and m["tables"] and m["sheets"]
                    and all(t["rows"] and t["sheet"] for t in m["tables"])):
                break
            time.sleep(0.25)
        return m

    def _check(self, kind, report, m, tables_expected):
        where = "%s, %s" % (kind, report)
        self.assertIsNotNone(m, where)
        self.assertEqual(len(m["tables"]), tables_expected, "%s: tables rendered" % where)
        widest = max(m["sheets"])
        self.assertLessEqual(widest, 961, "%s: a sheet is wider than a sheet" % where)
        for w in m["sheets"]:
            self.assertAlmostEqual(w, widest, delta=1.5,
                                   msg="%s: sheets of different widths %r" % (where, m["sheets"]))
        for t in m["tables"]:
            self.assertIsNotNone(t["sheet"], "%s: a table with no sheet behind it" % where)
            self.assertAlmostEqual(t["sheet"]["w"], widest, delta=1.5,
                                   msg="%s: the table's sheet is not a page width" % where)
            self.assertGreaterEqual(t["table"]["l"], t["sheet"]["l"] - 0.5, where)
            self.assertLessEqual(t["table"]["r"], t["sheet"]["r"] + 0.5,
                                 "%s: the table runs off its sheet" % where)
            self.assertEqual(t["spills"], [], "%s: values spill out of their cells" % where)
            # The columns on screen are the columns on paper.
            self.assertEqual(len(t["cols"]), len(t["heads"]), where)
            total = sum(t["cols"])
            for want, got in zip(t["cols"], t["heads"]):
                self.assertAlmostEqual(got, want * 100 / total, delta=1.0,
                                       msg="%s: column %r%% on screen, %r%% printed"
                                           % (where, round(got, 1), round(want * 100 / total, 1)))

    def test_both_tables_are_on_page_width_sheets(self):
        started = 0
        for kind, binary in _browsers.triple():
            driver = _first_sheet.EverySheetIsThePaperItsPageAskedFor._driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                with self.subTest(browser=kind):
                    driver.set_window_size(1500, 1000)
                    driver.get(self.url)
                    driver.set_script_timeout(60)
                    driver.execute_async_script(DROP_JS, self.b64, "Sheet Sample.esx")
                    # One table per floor.
                    location = self._measure(driver, "location", "table.rep-loc-table")
                    self._check(kind, "location", location, 2)
                    squares = [s for t in location["tables"] for s in t["squares"]]
                    self.assertEqual(len(squares), 4, "%s: colour squares" % kind)
                    for width, paint in squares:
                        self.assertGreaterEqual(width, 8, "%s: a square with no size" % kind)
                        self.assertEqual(paint, "rgb(255, 0, 0)", kind)
                    self._check(kind, "aim",
                                self._measure(driver, "aim", "table.rep-aim-table"), 1)
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("no browser here could be started")


if __name__ == "__main__":
    unittest.main()
