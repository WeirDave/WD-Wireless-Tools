"""The shared tool header keeps its title off its own buttons, in every browser.

Quick Walls, Prep, Capacity, PlanTrim and AP Labeler (and Report's drop
screen) share one header: Home and the menu on the left, the title in the
middle, the open-project chip and the theme toggle on the right. The title was
``position: absolute; left: 50%``, which takes it out of the row, so nothing
made room for it. At 360px it was drawn over Home, the menu and the toggle;
and it overlapped the project chip at every width up to about 1000px, and up
to about 1200px with a pill beside the chip.

What is measured here, on the real pages over ``http.server`` with a stub API
whose ``project/current`` names an invented project with a very long file name,
at the width under test (a frame that wide - see
``test_report_header_fits_a_phone_browser``: Windows will not make a browser
window narrower than about 500px):

* on the drop screen and, for the pages that have one, in the editor's header,
  no two header controls overlap, none is past the window's edge, and the page
  does not scroll sideways - at 360, 390 and 430px and at widths up to 1300px,
  with the status pill quiet ("Up to date") and at its widest ("Update · Sign in");
* on a desktop-width window, where both sides fit, the title is still centred
  in the window, exactly as before;
* Home and the theme toggle keep their names when they become icons.

The editor's header is shown the way each page shows it after a project loads
(drop screen and bar hidden, ``#editor`` active, the file name in the badge);
the page's own loader is not run, so this measures the header, not the load.
"""
from __future__ import annotations

import time
import threading
import unittest
from functools import partial
from pathlib import Path

from tests import browsers as _browsers
from tests.test_report_header_fits_a_phone_browser import FRAME_JS, _ProjectApi

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

try:  # pragma: no cover - availability varies by machine
    import selenium  # noqa: F401  (run_tests finds browser modules by this)
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False

PHONES = (360, 390, 430)
WIDTHS = PHONES + (520, 600, 720, 800, 960, 961, 1100, 1300)

#: Every page on this header. Report has only its drop screen on it.
PAGES = ("walls", "prep", "capacity", "plantrim", "ap-rename", "report")

SHOW_EDITOR_JS = """
var ed = document.getElementById('editor');
if (!ed || !ed.querySelector('.header')) return false;
var dz = document.getElementById('dzTopbar'); if (dz) dz.style.display = 'none';
var dp = document.getElementById('dropzone'); if (dp) dp.style.display = 'none';
ed.classList.add('active');
var fb = document.getElementById('fileBadge');
if (fb) { fb.textContent = 'Sample.esx'; fb.style.display = 'inline'; }
var pc = document.getElementById('prepCheckBtn'); if (pc) pc.style.display = '';
return true;
"""

MEASURE_JS = r"""
var root = document.querySelector(arguments[0]);
var withPill = arguments[1];
var de = document.documentElement, cw = de.clientWidth;
root.querySelectorAll('.wd-status-pill').forEach(function (p) {
  p.className = 'wd-status-pill ' + (withPill ? 'is-attn' : 'is-ok');
  p.querySelector('.wd-status-label').textContent = withPill ? 'Update \u00b7 Sign in' : 'Up to date'; });
function shown(e) { return e.getClientRects().length > 0; }
var sel = '.home-btn, .hamburger-btn, .file-badge, h1, .wd-project-chip, .wd-status-pill,'
  + ' .theme-toggle, .header-actions .btn, #prepCheckBtn';
var parts = Array.from(root.querySelectorAll(sel)).filter(shown).map(function (e) {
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
var h1 = root.querySelector('h1').getBoundingClientRect();
function vis(e) { var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; }
var home = root.querySelector('.home-btn span'), txt = root.querySelector('.theme-toggle .txt');
return { iw: window.innerWidth, cw: cw, sw: de.scrollWidth, overlaps: overlaps, outside: outside,
         titleMid: (h1.left + h1.right) / 2, chip: !!root.querySelector('.wd-project-chip'),
         chips: root.querySelectorAll('.wd-project-chip').length, pills: root.querySelectorAll('.wd-status-pill').length,
         homeWord: home ? vis(home) : null, toggleWord: txt ? vis(txt) : null,
         homeText: home ? home.textContent.trim() : null, homeLabel: root.querySelector('.home-btn').getAttribute('aria-label') };
"""


def _make(kind, binary):
    @unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
    class _Case(unittest.TestCase):
        driver = None
        httpd = None

        @classmethod
        def setUpClass(cls):
            _ProjectApi.report_settings = {}
            cls.httpd = _browsers.ExclusiveServer(
                ("127.0.0.1", 0), partial(_ProjectApi, directory=str(WEB)))
            cls.addClassCleanup(_browsers.stop_server, cls.httpd)
            threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
            cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
            cls.driver = _browsers.make_driver(kind, binary)
            if cls.driver is None:
                raise unittest.SkipTest(f"{kind} is not available")
            cls.addClassCleanup(_browsers.shut_down, cls.driver)
            cls.driver.set_window_size(1100, 1000)
            cls.driver.get(cls.base + "/report.html")   # a page of ours to host the frame

        def _page(self, page, width, editor=False):
            """The page in a frame `width` wide, on its drop screen or editor header.

            Always a fresh load, so nothing one measurement does reaches the next.
            """
            d = self.driver
            d.switch_to.default_content()
            d.execute_script("var f = document.getElementById('phone'); if (f) f.remove();")
            d.execute_script(FRAME_JS, width, "%s/%s.html" % (self.base, page))
            d.switch_to.frame(d.find_element("id", "phone"))
            deadline = time.time() + 20
            while time.time() < deadline and not d.execute_script(
                    "return document.readyState === 'complete'"
                    " && !!document.querySelector('.wd-project-chip.has-project')"):
                time.sleep(0.1)
            if editor and not d.execute_script(SHOW_EDITOR_JS):
                return None
            time.sleep(0.15)
            return d

        def _measure(self, page, width, editor=False, pill=False):
            d = self._page(page, width, editor)
            if d is None:
                return None
            m = d.execute_script(MEASURE_JS, "#editor .header" if editor else "#dzTopbar", pill)
            # A check that cannot measure is not a pass.
            self.assertEqual(m["iw"], width, "the frame is not %dpx wide" % width)
            if not editor:    # only a header with a theme toggle gets the chip
                self.assertEqual(m["chips"], 1, "%s: not one project chip in the header" % page)
                self.assertEqual(m["pills"], 1, "%s: not one status pill in the header" % page)
            return m

        def _assert_clear(self, m, what):
            self.assertEqual(m["overlaps"], [], "%s: header controls overlap" % what)
            self.assertEqual(m["outside"], [], "%s: header controls outside the window" % what)
            self.assertLessEqual(m["sw"], m["cw"], "%s: page scrolls sideways (%d > %d)" % (what, m["sw"], m["cw"]))

        def test_a_phone_header_keeps_its_title_off_its_buttons(self):
            for page in PAGES:
                for width in PHONES:
                    for pill in (False, True):
                        what = "%s %dpx%s" % (page, width, " + widest pill" if pill else "")
                        with self.subTest(what):
                            self._assert_clear(self._measure(page, width, pill=pill), what)

        def test_the_editor_header_keeps_its_title_off_its_buttons(self):
            seen = 0
            for page in PAGES:
                for width in PHONES:
                    with self.subTest(page=page, width=width):
                        m = self._measure(page, width, editor=True)
                        if m is None:
                            continue
                        seen += 1
                        self._assert_clear(m, "%s editor %dpx" % (page, width))
            self.assertGreaterEqual(seen, 5 * len(PHONES), "the editor header was not measured")

        def test_the_header_does_not_collide_between_a_phone_and_a_desktop(self):
            for page in PAGES:
                for width in WIDTHS:
                    for pill in (False, True):
                        what = "%s %dpx%s" % (page, width, " + widest pill" if pill else "")
                        with self.subTest(what):
                            self._assert_clear(self._measure(page, width, pill=pill), what)

        def test_a_desktop_title_is_still_centred_when_both_sides_fit(self):
            for page in PAGES:
                with self.subTest(page=page):
                    m = self._measure(page, 1440)
                    self._assert_clear(m, "%s 1440px" % page)
                    self.assertAlmostEqual(m["titleMid"], m["cw"] / 2, delta=2.0,
                                           msg="%s: the title moved off centre on a desktop window" % page)

        def test_home_and_the_theme_toggle_keep_their_names_when_they_become_icons(self):
            for page in PAGES:
                with self.subTest(page=page):
                    phone = self._measure(page, 390)
                    self.assertEqual(phone["homeLabel"], "Home")
                    self.assertEqual(phone["homeText"], "Home", "Home lost its text")
                    self.assertFalse(phone["homeWord"], "Home's word is still drawn on a phone")
                    self.assertFalse(phone["toggleWord"], "the theme toggle's word is still drawn on a phone")
                    wide = self._measure(page, 1440)
                    self.assertTrue(wide["homeWord"], "%s: the desktop header lost Home's word" % page)
                    self.assertTrue(wide["toggleWord"], "%s: the desktop header lost the toggle's word" % page)

    _Case.__name__ = _Case.__qualname__ = f"ToolHeadersDoNotOverlapIn{kind.title()}"
    return _Case


for _kind, _binary in _browsers.triple():
    _c = _make(_kind, _binary)
    globals()[_c.__name__] = _c
del _c


if __name__ == "__main__":
    unittest.main()
