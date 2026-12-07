"""The Configure step fits, explains on demand, and works, in every browser.

Before the redesign, at 1440 x 900 on an invented 70-AP, two-floor project,
the Configure step ran 2.1 to 3.7 screens. The first option of seven of the
nine reports was more than a screen down - the report's description was open
above it, then every floor, then all 70 APs - and up to 480 words of
explanation were printed under the options at once.

What is measured here, on the real page over ``http.server`` with a stub API
(never ``server.py``), for each of the nine reports:

* the first option and the Generate button are on the first screen, and the
  page is at most 2.4 screens;
* no explanation shows under an option until asked, and "Show every
  explanation" brings them all back;
* the side panel sits beside the options and stays in view while they
  scroll, and pointing at or tabbing to an option explains it there;
* "Change…" opens the floor and AP lists, and unticking an AP changes the
  one-line summary;
* the text of the new parts is legible in both themes;
* on a narrow window the panel goes under the options and an option explains
  itself in place while it has the focus.

Nothing here prints; the reports themselves are measured elsewhere.
"""
from __future__ import annotations

import base64
import shutil
import tempfile
import threading
import time
import unittest
from functools import partial
from pathlib import Path

from tests import browsers as _browsers
from tests.test_report_filename_browser import DROP_JS, _StubApi

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    from selenium.webdriver.common.action_chains import ActionChains
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False

ALL = ['placement', 'summary', 'interference', 'bom', 'aim', 'design', 'audit',
       'coverage', 'location']

MEASURE_JS = r"""
function box(el) { var r = el.getBoundingClientRect();
  return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }; }
function shown(el) { return !!(el.offsetParent || el.getClientRects().length); }
var main = document.querySelector('.rep-config-main');
var side = document.getElementById('configSide');
var rows = Array.from(document.querySelectorAll('#reportOptsSlot [data-opt-row]'));
var gen = side.querySelector('.rep-side-generate');
var descs = Array.from(document.querySelectorAll('.rep-config-main .rep-check-desc'))
  .filter(function (d) { return !d.classList.contains('rep-check-note') && shown(d); });
var boxes = rows.filter(shown).map(box);
var overlaps = 0;
for (var i = 0; i < boxes.length; i++) for (var j = i + 1; j < boxes.length; j++) {
  var a = boxes[i], b = boxes[j];
  if (Math.min(a.r, b.r) - Math.max(a.l, b.l) > 2 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 2) overlaps++;
}
return {
  vh: window.innerHeight, page: document.documentElement.scrollHeight,
  sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  firstRow: rows.length ? box(rows[0]) : null, rows: rows.length,
  gen: box(gen), main: box(main), side: box(side),
  descsShown: descs.length, overlaps: overlaps,
  groups: Array.from(document.querySelectorAll('.rep-opt-group')).map(function (g) { return g.dataset.group; }),
};
"""

#: WCAG contrast of an element's text against the first opaque background
#: behind it.
CONTRAST_JS = r"""
function rgb(s) { var m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null;
  var p = m[1].split(',').map(parseFloat); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; }
function lum(c) { return [c.r, c.g, c.b].map(function (v) { v /= 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); })
  .reduce(function (s, v, i) { return s + v * [0.2126, 0.7152, 0.0722][i]; }, 0); }
function bg(el) { for (; el; el = el.parentElement) { var c = rgb(getComputedStyle(el).backgroundColor);
  if (c && c.a > 0.9) return c; } return { r: 255, g: 255, b: 255, a: 1 }; }
return arguments[0].map(function (sel) {
  var el = document.querySelector(sel);
  if (!el) return [sel, null];
  var a = lum(rgb(getComputedStyle(el).color)), b = lum(bg(el));
  return [sel, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)];
});
"""

#: How much of the compact layout's one-line summary is cut off. 0 is none: the
#: element is as tall as its text. A line clamped to a few lines with an
#: ellipsis, or `overflow: hidden` on a box too short for it, shows here as a
#: positive number - which no stub-DOM test can see, because it has no layout.
CLIP_JS = r"""
var el = document.getElementById('compactBrief');
if (!el) return null;
var cs = getComputedStyle(el);
return { clipped: el.scrollHeight - el.clientHeight, text: el.textContent,
         overflow: cs.overflowY, clamp: cs.webkitLineClamp };
"""

LEGIBLE = ['.rep-opt-help-title', '.rep-opt-help-text', '.rep-opts-on li',
           '.rep-opt-group-title', '.rep-side-head', '.rep-scope-summary b',
           '.rep-scope-title', '.rep-preview-title', '.rep-preview-summary .rep-preview-desc',
           '.rep-explain-toggle span', '#reportOptsSlot .rep-check-label']


def _make(kind, binary):
    @unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
    class _Case(unittest.TestCase):
        driver = None
        httpd = None

        @classmethod
        def setUpClass(cls):
            from tests.esx_factory import make_esx
            cls.tmp = Path(tempfile.mkdtemp(prefix="wd-configure-"))
            cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
            esx = make_esx(cls.tmp / "Sample.esx", floors=2, aps=70, placed=True)
            cls.b64 = base64.b64encode(esx.read_bytes()).decode("ascii")
            _StubApi.report_settings = {}
            cls.httpd = _browsers.ExclusiveServer(
                ("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
            cls.addClassCleanup(_browsers.stop_server, cls.httpd)
            threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
            cls.driver = _browsers.make_driver(kind, binary)
            if cls.driver is None:
                raise unittest.SkipTest(f"{kind} is not available")
            cls.addClassCleanup(_browsers.shut_down, cls.driver)
            d = cls.driver
            d.set_window_size(1440, 900)
            d.get("http://127.0.0.1:%d/report.html" % cls.httpd.server_address[1])
            deadline = time.time() + 15
            while time.time() < deadline and not d.execute_script(
                    "return document.readyState === 'complete' && typeof window.selectReport === 'function'"):
                time.sleep(0.1)
            d.set_script_timeout(60)
            d.execute_async_script(DROP_JS, cls.b64, "Sample.esx")

        def setUp(self):
            d = self.driver
            d.set_window_size(1440, 900)
            d.execute_script(
                "localStorage.removeItem('wd-report-explain');"
                "localStorage.removeItem('wd-report-scope-open');"
                "localStorage.removeItem('wd-report-compact');"
                "document.documentElement.setAttribute('data-theme', 'dark');")

        def _open(self, report):
            d = self.driver
            d.execute_script("selectReport(arguments[0]); goStage('configure'); window.scrollTo(0, 0);", report)
            deadline = time.time() + 10
            while time.time() < deadline and not d.execute_script(
                    "var s = document.getElementById('stageConfigure');"
                    "return !s.hidden && document.querySelectorAll('#reportOptsSlot [data-opt-row]').length > 0"):
                time.sleep(0.05)
            return d.execute_script(MEASURE_JS)

        def _wait(self, js, what, *args):
            deadline = time.time() + 5
            while time.time() < deadline:
                v = self.driver.execute_script(js, *args)
                if v:
                    return v
                time.sleep(0.05)
            self.fail("%s: %s" % (kind, what))

        def test_every_report_starts_its_options_and_generate_on_the_first_screen(self):
            for report in ALL:
                with self.subTest(report=report):
                    m = self._open(report)
                    self.assertTrue(m["rows"], "no options rendered")
                    self.assertLess(m["firstRow"]["b"], m["vh"], "first option below the first screen")
                    self.assertLess(m["gen"]["b"], m["vh"], "Generate below the first screen")
                    self.assertLessEqual(m["page"] / m["vh"], 2.4, "page is %.2f screens" % (m["page"] / m["vh"]))
                    self.assertEqual(m["descsShown"], 0, "explanations shown before asked")
                    self.assertGreaterEqual(m["side"]["l"], m["main"]["r"] - 1, "side panel not beside the options")
                    self.assertEqual(m["overlaps"], 0, "option rows overlap")
                    self.assertFalse(m["sideways"], "page scrolls sideways")
                    self.assertNotIn("other", m["groups"])

        def test_the_side_panel_stays_in_view_while_the_options_scroll(self):
            d = self.driver
            d.set_window_size(1440, 640)
            self._open("location")
            d.execute_script("document.getElementById('reportDetailsSlot').scrollIntoView({block: 'end'});")
            time.sleep(0.2)
            m = d.execute_script(MEASURE_JS)
            self.assertGreater(d.execute_script("return window.scrollY"), 200, "did not scroll")
            self.assertGreaterEqual(m["side"]["t"], 0, "side panel scrolled away")
            self.assertLessEqual(m["gen"]["b"], m["vh"], "Generate scrolled away")

        def test_pointing_at_or_tabbing_to_an_option_explains_it_beside_the_options(self):
            d = self.driver
            self._open("placement")
            row = d.find_element("css selector", '#reportOptsSlot [data-opt-row="heatmaps"]')
            want = d.execute_script("return arguments[0].querySelector('.rep-check-desc').textContent.trim()", row)
            self.assertTrue(want)
            d.execute_script("arguments[0].scrollIntoView({block: 'center'})", row)
            ActionChains(d).move_to_element(row).perform()
            self._wait("var h = document.getElementById('optHelp');"
                       "return h.dataset.for === 'heatmaps' && h.textContent.indexOf(arguments[0]) >= 0",
                       "pointer did not explain heatmaps", want[:40])
            box = d.find_element("css selector", '#reportOptsSlot input[data-opt-id="summary"]')
            d.execute_script("arguments[0].focus()", box)
            self._wait("return document.getElementById('optHelp').dataset.for === 'summary'",
                       "focus did not explain the summary strip")
            self.assertIn("Summary strip", d.find_element("id", "optHelp").text)

        def test_show_every_explanation_brings_them_back_and_is_remembered(self):
            d = self.driver
            self._open("aim")
            d.find_element("id", "explainAll").click()
            self._wait("return document.querySelectorAll('.rep-config-main .rep-check-desc').length > 0 &&"
                       " Array.from(document.querySelectorAll('.rep-config-main .rep-check-desc'))"
                       ".every(function (e) { return e.offsetParent; })", "explanations did not come back")
            self.assertEqual(d.execute_script("return localStorage.getItem('wd-report-explain')"), "1")
            m = self._open("design")       # another report keeps the choice
            self.assertGreater(m["descsShown"], 0)
            d.find_element("id", "explainAll").click()
            self.assertEqual(d.execute_script(MEASURE_JS)["descsShown"], 0)

        def test_change_opens_the_lists_and_unticking_an_ap_changes_the_summary(self):
            d = self.driver
            self._open("placement")
            summary = d.find_element("id", "scopeSummary")
            self.assertIn("All 70 APs", summary.text)
            self.assertFalse(d.find_element("id", "apFilterList").is_displayed())
            d.find_element("id", "scopeToggle").click()
            self._wait("return !!document.getElementById('apFilterList').offsetParent", "lists did not open")
            boxes = d.find_elements("css selector", "#apFilterList input[data-ap-id]")
            self.assertEqual(len(boxes), 70)
            boxes[0].click()
            self._wait("return document.getElementById('scopeSummary').textContent.indexOf('69 of 70 APs') >= 0",
                       "summary did not follow the AP list")
            boxes[0].click()
            self._wait("return document.getElementById('scopeSummary').textContent.indexOf('All 70 APs') >= 0",
                       "summary did not follow the re-tick")
            d.find_element("id", "scopeToggle").click()
            self._wait("return !document.getElementById('apFilterList').offsetParent", "lists did not close")

        def test_ticking_an_option_lists_it_beside_the_options(self):
            d = self.driver
            self._open("placement")
            on = lambda: d.find_element("id", "optsOnSummary").text  # noqa: E731
            self.assertNotIn("Summary strip", on())
            box = d.find_element("css selector", '#reportOptsSlot input[data-opt-id="summary"]')
            box.click()
            self._wait("return document.getElementById('optsOnSummary').textContent.indexOf('Summary strip') >= 0",
                       "the ticked option is not listed")
            box.click()
            self._wait("return document.getElementById('optsOnSummary').textContent.indexOf('Summary strip') < 0",
                       "the unticked option is still listed")

        def test_the_compact_summary_shows_every_item_and_cuts_none_off(self):
            """The compact layout's one line lists what is on. It was clamped to
            three lines with an ellipsis, which hid the very option someone
            was looking for; it now wraps as far as it takes."""
            d = self.driver
            d.execute_script("localStorage.setItem('wd-report-compact', '1');")
            for width in (1440, 390):
                with self.subTest(width=width):
                    d.set_window_size(width, 900)
                    self._open('location')
                    # A template not yet saved shows the editor; saving it is
                    # what folds it, so do that if the button is there.
                    if d.execute_script("return !!document.querySelector('[data-fn=\"saveCompactSetup\"]');"):
                        d.execute_script("saveCompactSetup();")
                    m = self._wait(
                        "var b = document.getElementById('compactBrief');"
                        "return b && b.textContent.length > 20 ? true : false;",
                        "the one-line summary") and d.execute_script(CLIP_JS)
                    self.assertIsNotNone(m, "no summary line")
                    self.assertLessEqual(m["clipped"], 1, "the summary is cut off by %spx (overflow %s, clamp %s)"
                                         % (m["clipped"], m["overflow"], m["clamp"]))
                    self.assertNotIn("\u2026", m["text"])
                    self.assertNotIn("...", m["text"])

        def test_the_new_parts_are_legible_in_both_themes(self):
            d = self.driver
            self._open("placement")
            d.execute_script("document.getElementById('optHelp').scrollIntoView();")
            for theme in ("dark", "light"):
                d.execute_script("document.documentElement.setAttribute('data-theme', arguments[0])", theme)
                time.sleep(0.15)
                for sel, ratio in d.execute_script(CONTRAST_JS, LEGIBLE):
                    with self.subTest(theme=theme, part=sel):
                        self.assertIsNotNone(ratio, "not on the page")
                        self.assertGreaterEqual(ratio, 4.5, "contrast %.2f" % ratio)

        def test_a_narrow_window_puts_the_panel_under_and_explains_in_place(self):
            d = self.driver
            d.set_window_size(820, 900)
            m = self._open("placement")
            self.assertGreaterEqual(m["side"]["t"], m["main"]["b"] - 1, "panel not under the options")
            self.assertFalse(m["sideways"], "page scrolls sideways")
            box = d.find_element("css selector", '#reportOptsSlot input[data-opt-id="labelModel"]')
            d.execute_script("arguments[0].focus()", box)
            self._wait("var r = document.querySelector('#reportOptsSlot [data-opt-row=\"labelModel\"] .rep-check-desc');"
                       "return r && !!r.offsetParent", "the focused option did not explain itself")

    _Case.__name__ = _Case.__qualname__ = f"ConfigureLayoutIn{kind.title()}"
    return _Case


for _kind, _binary in _browsers.triple():
    _c = _make(_kind, _binary)
    globals()[_c.__name__] = _c
del _c


if __name__ == "__main__":
    unittest.main()
