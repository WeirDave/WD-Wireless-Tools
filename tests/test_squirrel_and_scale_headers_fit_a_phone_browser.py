"""Organizer, Rename and Scale fit a phone-width window, in every browser.

Squirrel's two pages (Organizer and Rename) and Scale share a top bar: Home and
the menu on the left, the title with its tool and suite versions in the middle,
the theme button on the right. The title column was as wide as the title and
the two side columns could not shrink below their contents, so at 360px the bar
was 478px, 599px and 445px wide and the page scrolled sideways. Rename had a
second cause under the bar: its row of buttons (Load CSV, Gap Report, Profiles,
CSV Helper) and its three tabs did not wrap.

What is measured here, on the real pages over ``http.server`` with the stub API,
in a frame as wide as the window under test (see
``test_report_header_fits_a_phone_browser``: Windows will not make a browser
window narrower than about 500px, and a check that cannot measure is not a pass):

* the page does not scroll sideways, at 360, 390 and 430px (and 320px) and at
  every width up to a desktop window;
* no two controls in the bar overlap, and none is past the window's edge;
* on Rename, the buttons under the bar and the tabs are inside the window;
* Home and the theme button keep their names when they become icons;
* on a desktop-width window the bar is still one row with the title centred
  between its sides;
* Cloud Manager, Home and Settings share the same ``.topbar`` and are checked
  the same way, so a rule meant for the three cannot leak onto them.
"""
from __future__ import annotations

import time
import threading
import unittest
from functools import partial
from pathlib import Path

from tests import browsers as _browsers
from tests.test_report_filename_browser import _StubApi
from tests.test_report_header_fits_a_phone_browser import FRAME_JS

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False

PHONES = (360, 390, 430)
WIDTHS = (320,) + PHONES + (520, 521, 600, 640, 641, 700, 720, 721, 800, 960, 1100, 1300)

#: The three this fix is for, and the three that share ``.topbar`` and must not change.
FIXED = ("organizer", "rename", "scale")
UNCHANGED = ("cloud", "home", "settings")

MEASURE_JS = r"""
var widest = arguments[0];
document.querySelectorAll('.topbar .wd-status-pill').forEach(function (p) {
  p.className = 'wd-status-pill ' + (widest ? 'is-attn' : 'is-ok');
  p.querySelector('.wd-status-label').textContent = widest ? 'Update \u00b7 Sign in' : 'Up to date'; });
var de = document.documentElement, cw = de.clientWidth;
var bar = document.querySelector('.topbar');
function shown(e) { return e.getClientRects().length > 0; }
var sel = '.home-btn, .hamburger-btn, h1, .wd-status-pill, .theme-toggle';
var parts = Array.from(bar.querySelectorAll(sel)).filter(shown).map(function (e) {
  var r = e.getBoundingClientRect();
  return { n: (e.id || (typeof e.className === 'string' ? e.className : e.tagName)).split(' ')[0],
           l: r.left, r: r.right, t: r.top, b: r.bottom };
});
var overlaps = [], outside = [];
parts.forEach(function (a, i) {
  if (a.r > cw + 0.5 || a.l < -0.5) outside.push(a.n);
  parts.slice(i + 1).forEach(function (b) {
    if (Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1)
      overlaps.push(a.n + ' x ' + b.n);
  });
});
var under = [];   // Rename: what sits under the bar must be inside the window too
document.querySelectorAll('.sr-toolbar-right .btn, .sr-tab').forEach(function (e) {
  if (!shown(e)) return;
  var r = e.getBoundingClientRect();
  if (r.right > cw + 0.5 || r.left < -0.5) under.push(e.textContent.trim());
});
var h1 = (bar.querySelector('h1') || bar).getBoundingClientRect();
var br = bar.getBoundingClientRect();
function vis(e) { var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; }
var home = bar.querySelector('.home-btn span'), txt = bar.querySelector('.theme-toggle .txt');
return { iw: window.innerWidth, cw: cw, sw: de.scrollWidth, overlaps: overlaps, outside: outside,
         under: under, barH: br.height, barW: br.width, titleMid: (h1.left + h1.right) / 2,
         homeWord: home ? vis(home) : null, toggleWord: txt ? vis(txt) : null,
         homeText: home ? home.textContent.trim() : null,
         homeLabel: bar.querySelector('.home-btn') ? bar.querySelector('.home-btn').getAttribute('aria-label') : null };
"""


def _make(kind, binary):
    @unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
    class _Case(unittest.TestCase):
        driver = None
        httpd = None

        @classmethod
        def setUpClass(cls):
            _StubApi.report_settings = {}
            cls.httpd = _browsers.ExclusiveServer(
                ("127.0.0.1", 0), partial(_StubApi, directory=str(WEB)))
            cls.addClassCleanup(_browsers.stop_server, cls.httpd)
            threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
            cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
            cls.driver = _browsers.make_driver(kind, binary)
            if cls.driver is None:
                raise unittest.SkipTest(f"{kind} is not available")
            cls.addClassCleanup(_browsers.shut_down, cls.driver)
            cls.driver.set_window_size(1100, 1000)
            cls.driver.get(cls.base + "/report.html")   # a page of ours to host the frame

        def _measure(self, page, width, widest=False):
            """The page in a fresh frame `width` wide, measured once it is up."""
            d = self.driver
            d.switch_to.default_content()
            d.execute_script("var f = document.getElementById('phone'); if (f) f.remove();")
            d.execute_script(FRAME_JS, width, "%s/%s.html" % (self.base, page))
            d.switch_to.frame(d.find_element("id", "phone"))
            # The suite version is added by the page's script, and it widens the title.
            ready = ("return document.readyState === 'complete' && !!document.querySelector('.topbar')"
                     + (" && !!document.querySelector('.topbar .ver-suite')" if page in FIXED else ""))
            deadline = time.time() + 20
            while time.time() < deadline and not d.execute_script(ready):
                time.sleep(0.1)
            time.sleep(0.2)
            m = d.execute_script(MEASURE_JS, widest)
            # A check that cannot measure is not a pass.
            self.assertEqual(m["iw"], width, "the frame is not %dpx wide" % width)
            return m

        def _assert_fits(self, m, what):
            self.assertLessEqual(m["sw"], m["cw"], "%s: page scrolls sideways (%d > %d)" % (what, m["sw"], m["cw"]))
            self.assertEqual(m["overlaps"], [], "%s: header controls overlap" % what)
            self.assertEqual(m["outside"], [], "%s: header controls outside the window" % what)
            self.assertEqual(m["under"], [], "%s: controls under the header outside the window" % what)

        def test_the_bar_and_what_is_under_it_fit_a_phone(self):
            for page in FIXED:
                for width in PHONES:
                    what = "%s %dpx" % (page, width)
                    with self.subTest(what):
                        self._assert_fits(self._measure(page, width), what)

        def test_nothing_scrolls_sideways_at_any_width_from_a_small_phone_to_a_desktop(self):
            for page in FIXED + UNCHANGED:
                for width in WIDTHS:
                    for widest in (False, True):
                        what = "%s %dpx%s" % (page, width, " + widest pill" if widest else "")
                        with self.subTest(what):
                            self._assert_fits(self._measure(page, width, widest), what)

        def test_home_and_the_theme_button_keep_their_names_when_they_become_icons(self):
            for page in FIXED:
                with self.subTest(page=page):
                    phone = self._measure(page, 390)
                    self.assertEqual(phone["homeLabel"], "Home")
                    self.assertEqual(phone["homeText"], "Home", "Home lost its text")
                    self.assertFalse(phone["homeWord"], "Home's word is still drawn on a phone")
                    self.assertFalse(phone["toggleWord"], "the theme button's word is still drawn on a phone")
                    wide = self._measure(page, 1440)
                    self.assertTrue(wide["homeWord"], "%s: the desktop bar lost Home's word" % page)
                    self.assertTrue(wide["toggleWord"], "%s: the desktop bar lost the theme button's word" % page)

        def test_a_desktop_bar_is_still_one_row_with_its_title_in_the_middle(self):
            for page in FIXED:
                with self.subTest(page=page):
                    m = self._measure(page, 1440)
                    self._assert_fits(m, "%s 1440px" % page)
                    self.assertLessEqual(m["barH"], 80, "%s: the desktop bar wrapped" % page)
                    self.assertAlmostEqual(m["titleMid"], m["cw"] / 2, delta=2.0,
                                           msg="%s: the title moved off centre on a desktop window" % page)

        def test_the_pages_that_share_the_bar_are_not_changed(self):
            # One row at a phone width, as before: the wrap is for the three pages above.
            for page in UNCHANGED:
                with self.subTest(page=page):
                    m = self._measure(page, 390)
                    self.assertLessEqual(m["barH"], 80, "%s: its bar wrapped" % page)

    _Case.__name__ = _Case.__qualname__ = f"SquirrelAndScaleHeadersFitAPhoneIn{kind.title()}"
    return _Case


for _kind, _binary in _browsers.triple():
    _c = _make(_kind, _binary)
    globals()[_c.__name__] = _c
del _c


if __name__ == "__main__":
    unittest.main()
