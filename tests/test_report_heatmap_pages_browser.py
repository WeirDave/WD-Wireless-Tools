"""A heat map page prints on one sheet, the image whole, in every browser.

The page is the AP Installation report's own plan page with Ekahau's exported
PNG in it, so it is sized and turned by the same code as a floor map. What
could still go wrong only shows on paper: an image laid out larger than the
sheet spills onto a second one, or is cut at the edge. So this drops an
invented project on the real page, lets the page fetch a heat map from a stub
server the way it would from the real one, prints, and requires

* exactly one sheet per page - a spill would add one;
* the heat map image inside its page's box, loaded and not zero-sized;
* where the browser prints CSS paper sizes, each sheet the way its page asks.

Safari is checked on screen only: safaridriver has no Print Page command.

The server is ``http.server`` over ``web/``, never ``server.py``.
"""
from __future__ import annotations

from tests import browsers as _browsers

import base64
import shutil
import struct
import tempfile
import threading
import time
import unittest
import zlib
from functools import partial
from pathlib import Path

from tests.pdf_sheets import orientations
from tests.test_report_filename_browser import DROP_JS, _StubApi
from tests import test_report_first_sheet_orientation_browser as _first_sheet

#: Its driver and its paper-size probe, reached through the module so that its
#: test class is not collected a second time from this one.
def _sheets():
    return _first_sheet.EverySheetIsThePaperItsPageAskedFor

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    from selenium.webdriver.common.print_page_options import PrintOptions
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False


def _png(width: int, height: int) -> bytes:
    """A wide striped PNG, written by hand so no imaging library is needed."""
    rows = bytearray()
    for y in range(height):
        rows.append(0)
        band = (y * 6) // height
        colour = [(0, 160, 0), (120, 200, 0), (230, 220, 0),
                  (240, 140, 0), (220, 40, 0), (60, 60, 60)][band]
        rows.extend(bytes(colour) * width)

    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(rows), 9))
            + chunk(b"IEND", b""))


HEAT = _png(1800, 1000)


class _HeatmapApi(_StubApi):
    """The stub server, also answering the three heat map routes the page uses."""

    def do_POST(self):
        if self.path == "/api/report/heatmaps/image":
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(HEAT)))
            self.end_headers()
            self.wfile.write(HEAT)
            return
        if self.path == "/api/report/heatmaps/get":
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            self._json({"ok": True, "floors": {"floor-0": ["Floor 1 - Signal.png"]}})
            return
        super().do_POST()


#: Every heat map image and the page box it sits in, in CSS pixels.
MEASURE_JS = """
return Array.from(document.querySelectorAll('#reportCanvas .rep-heatmap-plan img')).map(function (img) {
  var page = img.closest('[data-page-key]').getBoundingClientRect();
  var r = img.getBoundingClientRect();
  return { complete: img.complete, natural: img.naturalWidth,
           w: r.width, h: r.height,
           inside: r.left >= page.left - 1 && r.right <= page.right + 1
                   && r.top >= page.top - 1 && r.bottom <= page.bottom + 1 };
});
"""


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class TheHeatMapPagePrintsOnOneSheet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from tests.esx_factory import make_esx
        cls.tmp = Path(tempfile.mkdtemp(prefix="wd-heatmap-"))
        cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
        esx = make_esx(cls.tmp / "Sample.esx", floors=2, aps=6, placed=True)
        cls.b64 = base64.b64encode(esx.read_bytes()).decode("ascii")
        _HeatmapApi.report_settings = {}
        cls.httpd = _browsers.ExclusiveServer(
            ("127.0.0.1", 0), partial(_HeatmapApi, directory=str(WEB)))
        cls.addClassCleanup(_browsers.stop_server, cls.httpd)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d/report.html" % cls.httpd.server_address[1]

    def _render(self, driver, heatmaps, report):
        driver.get(self.url)
        driver.set_script_timeout(60)
        driver.execute_async_script(DROP_JS, self.b64, "Sample.esx")
        driver.execute_script(
            "window.repSheetsFollowDialog = false; markSheetPolicy();"
            "selectReport(arguments[1]);"
            "var box = document.querySelector('input[data-opt-id=\"heatmaps\"]');"
            "if (box.checked !== arguments[0]) box.click();"
            "goStage('review');", heatmaps, report)
        deadline = time.time() + 30
        shots = []
        while heatmaps and time.time() < deadline:
            shots = driver.execute_script(MEASURE_JS)
            if shots and all(s["complete"] and s["natural"] for s in shots):
                break
            time.sleep(0.25)
        time.sleep(0.8)
        shots = driver.execute_script(MEASURE_JS)
        if driver.capabilities.get("browserName", "").lower() == "safari":
            return shots, None
        return shots, orientations(base64.b64decode(driver.print_page(PrintOptions())))

    def test_the_heat_map_page_is_one_whole_sheet(self):
        """Several of a report's keyed pages share a sheet, so the measure is
        the difference: the same report with the heat map turned on prints
        exactly one more sheet, and it is the one the page asked for.

        AP Installation fits its plan pages itself; the Site Summary Sheet
        prints no plan of its own, so its heat map page is fitted by the
        render that every report shares."""
        started = 0
        for kind, binary in _browsers.triple():
            driver = _sheets()._driver(kind, binary)
            if driver is None:
                continue
            started += 1
            try:
                for report in ("location", "summary"):
                  with self.subTest(browser=kind, report=report):
                      none, before = self._render(driver, False, report)
                      self.assertEqual(none, [], "nothing prints with the option off")
                      shots, after = self._render(driver, True, report)
                      self.assertEqual(len(shots), 1, "one floor carries one heat map: %r" % shots)
                      shot = shots[0]
                      self.assertTrue(shot["complete"] and shot["natural"] == 1800, shot)
                      self.assertGreater(shot["w"], 200, shot)
                      self.assertTrue(shot["inside"], "the image overflows its page: %r" % shot)
                      if after is not None:
                          self.assertEqual(
                              len(after), len(before) + 1,
                              "%s printed %s without and %s with one heat map page"
                              % (kind, before, after))
                      asked = driver.execute_script(
                          "var p = document.querySelector('#reportCanvas [data-page-key^=\"heatmap-\"]');"
                          "return p && p.classList.contains('is-landscape') ? 'L' : 'P';")
                      self.assertEqual(asked, "L", "a wide heat map asks for a landscape sheet")
                      if after is not None and _sheets()._honours_css_page_size(driver):
                          added = [after[:i] + after[i + 1:] for i in range(len(after))
                                   if after[i] == "L"]
                          self.assertIn(before, added,
                                        "%s: the added sheet is not a landscape one (%s -> %s)"
                                        % (kind, before, after))
            finally:
                _browsers.shut_down(driver)
        if not started:
            self.skipTest("no browser here could be started")

if __name__ == "__main__":
    unittest.main()
