"""Report's header and stepper fit a phone, in every browser.

At 390px wide, with a project open, ``scrollWidth`` was 441 against a
``clientWidth`` of 390, so the page scrolled sideways. The elements past the
edge were the right-hand header group, the open-project chip and its name; the
"WD Report" title was drawn over the Home and menu buttons; and the stepper's
first label was cut off at the left. The compact Configure layout made no
difference - the header is the same in both.

What is measured here, on the real page over ``http.server`` with a stub API
(never ``server.py``), whose ``project/current`` names an invented project
with a very long file name:

* at 360, 390 and 430px, in the classic and the compact Configure layout,
  with and without an "Update" pill waiting: the page does not scroll
  sideways, no two header controls overlap, every stepper step is inside the
  window, and the chip's long name is cut with an ellipsis rather than
  widening the header;
* across the widths between a phone and a desktop the same holds, because
  the title overlapped the file name all the way up to 900px;
* every other tool page that carries the same project chip still has no
  sideways scroll at 390px. Their own headers are not changed here.

The page is shown in an iframe of the width under test, not in a resized
window: Chrome and Edge on Windows will not make a window narrower than about
500px, so a window-size test measured a 500px page and passed at "360px". Each
measurement asserts that the frame's ``innerWidth`` really is the width asked
for. A classic scrollbar inside the frame narrows ``clientWidth``, so the check
is stricter, not looser.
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
    HAVE_SELENIUM = True
except ImportError:  # pragma: no cover
    HAVE_SELENIUM = False

#: Invented. Long enough to need truncating at any width on a phone.
LONG_NAME = "Sample Distribution Annex Building Two Wireless Survey Final Revision.esx"

PHONES = (360, 390, 430)
#: The smallest window still in use (iPhone SE class); the header must fit it too.
SMALLEST = 320
#: A phone, the widths where the single-row header used to collide, a tablet,
#: and a desktop.
SWEEP = (360, 430, 520, 600, 720, 800, 900, 960, 961, 1000, 1280)

#: Every page that mounts the project chip other than Report.
OTHER_PAGES = ("home", "walls", "prep", "capacity", "plantrim", "ap-rename")


class _ProjectApi(_StubApi):
    """The stub API, with a current project whose name is far too long."""

    def do_POST(self):
        if self.path == "/api/project/current":
            self._json({"ok": True, "recent": [], "current": {
                "name": LONG_NAME, "path": "/sample/" + LONG_NAME,
                "dir": "/sample", "exists": True}})
            return
        super().do_POST()


#: Where each header control is, and which of them sit on top of another.
HEADER_JS = r"""
var de = document.documentElement, cw = de.clientWidth;
function rect(sel) {
  var e = document.querySelector(sel);
  if (!e || !e.getClientRects().length) return null;
  var r = e.getBoundingClientRect();
  return { sel: sel, l: r.left, r: r.right, t: r.top, b: r.bottom };
}
var parts = ['.report-wiz-topbar .home-btn', '.report-wiz-topbar .hamburger-btn',
  '#fileBadge', '.report-toolbar-center h1', '.report-wiz-topbar .wd-project-chip',
  '.report-wiz-topbar .wd-update-pill', '.report-wiz-topbar .theme-toggle']
  .map(rect).filter(Boolean);
var overlaps = [], outside = [];
parts.forEach(function (a, i) {
  if (a.r > cw + 0.5 || a.l < -0.5) outside.push(a.sel);
  parts.slice(i + 1).forEach(function (b) {
    if (Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1)
      overlaps.push(a.sel + ' x ' + b.sel);
  });
});
var steps = Array.from(document.querySelectorAll('.rep-step')).map(function (e) {
  var r = e.getBoundingClientRect();
  return { stage: e.dataset.stage, l: r.left, r: r.right, shown: !!e.getClientRects().length };
});
var nav = Array.from(document.querySelectorAll('.rep-stage-nav .btn')).filter(function (e) {
  return e.getClientRects().length; }).map(function (e) { return e.getBoundingClientRect().right; });
var name = document.querySelector('.report-wiz-topbar .wd-project-name');
return {
  iw: window.innerWidth, cw: cw, sw: de.scrollWidth,
  overlaps: overlaps, outside: outside, steps: steps, navRight: Math.max.apply(null, nav.concat([0])),
  name: name ? { text: name.textContent, clipped: name.scrollWidth > name.clientWidth + 1,
                 ellipsis: getComputedStyle(name).textOverflow } : null,
  chipRight: (rect('.report-wiz-topbar .wd-project-chip') || { r: 0 }).r,
};
"""

PILL_JS = """
document.querySelectorAll('.report-wiz-topbar .theme-toggle').forEach(function (t) {
  var b = document.createElement('button'); b.className = 'wd-update-pill'; b.type = 'button';
  b.textContent = 'Update'; t.parentNode.insertBefore(b, t); });
"""


#: Opens a page in an iframe `width` pixels wide. The frame's viewport is that
#: wide whatever the browser window is: Chrome and Edge on Windows will not
#: make a window narrower than about 500px, so sizing the window measured a
#: 500px page and called it 360px - and passed. Media queries follow the
#: frame's own viewport, and a classic scrollbar inside it narrows
#: ``clientWidth`` as in a real window.
FRAME_JS = """
var f = document.getElementById('phone');
if (!f) { f = document.createElement('iframe'); f.id = 'phone'; f.style.cssText =
  'border:0;display:block;height:800px'; document.body.appendChild(f); }
f.style.width = arguments[0] + 'px';
if (arguments[1] && f.getAttribute('src') !== arguments[1]) f.setAttribute('src', arguments[1]);
"""


def _make(kind, binary):
    @unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
    class _Case(unittest.TestCase):
        driver = None
        httpd = None

        @classmethod
        def setUpClass(cls):
            from tests.esx_factory import make_esx
            cls.tmp = Path(tempfile.mkdtemp(prefix="wd-header-"))
            cls.addClassCleanup(shutil.rmtree, cls.tmp, True)
            esx = make_esx(cls.tmp / "Sample.esx", floors=2, aps=70, placed=True)
            cls.b64 = base64.b64encode(esx.read_bytes()).decode("ascii")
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

        @staticmethod
        def _wait_for(d, js, what):
            deadline = time.time() + 20
            while time.time() < deadline:
                if d.execute_script(js):
                    return
                time.sleep(0.1)
            raise AssertionError("%s: %s" % (kind, what))

        def _frame(self, width, path, ready):
            """Switch into a frame `width` wide showing `path`, once `ready` is true there.

            A different page always gets a new frame, and `ready` is a fact only
            that page makes true. Reusing one frame and waiting for
            ``readyState`` raced: the page being left still answers "complete"
            and still has a project chip, so the script ran while the frame
            was navigating and Firefox answered ``None``.
            """
            d = self.driver
            url = self.base + path
            d.switch_to.default_content()
            d.execute_script("var f = document.getElementById('phone');"
                             "if (f && f.getAttribute('src') !== arguments[0]) f.remove();", url)
            d.execute_script(FRAME_JS, width, url)
            d.switch_to.frame(d.find_element("id", "phone"))
            self._wait_for(d, "return document.readyState === 'complete' && (function () { %s })();" % ready,
                           "%s did not load" % path)
            return d

        def _report(self, width):
            """Report, with the project dropped on it, in a frame `width` wide."""
            d = self._frame(width, "/report.html", "return typeof window.selectReport === 'function';")
            if not d.execute_script("return !!document.querySelector('.report-workspace.active')"):
                d.set_script_timeout(60)
                d.execute_async_script(DROP_JS, self.b64, "Sample.esx")
                self._wait_for(d, "var c = document.querySelector('.report-wiz-topbar .wd-project-chip.has-project');"
                                  "return !!c && c.textContent.indexOf('Sample Distribution') >= 0",
                               "the chip never named the project")
            return d

        def _measure(self, width, compact=False, pill=False):
            d = self._report(width)
            d.execute_script("localStorage.setItem('wd-report-compact', arguments[0]);", "1" if compact else "0")
            d.execute_script("document.querySelectorAll('.report-wiz-topbar .wd-update-pill').forEach(function (e) { e.remove(); });")
            d.execute_script("selectReport('placement'); goStage('configure'); window.scrollTo(0, 0);")
            if pill:
                d.execute_script(PILL_JS)
            self._wait_for(d, "return !document.getElementById('stageConfigure').hidden", "Configure did not open")
            time.sleep(0.15)
            m = d.execute_script(HEADER_JS)
            # A check that cannot measure is not a pass: the frame must really be this wide.
            self.assertEqual(m["iw"], width, "the frame is not %dpx wide" % width)
            return m

        def _assert_fits(self, m, what):
            self.assertLessEqual(m["sw"], m["cw"], "%s: page scrolls sideways (%d > %d)" % (what, m["sw"], m["cw"]))
            self.assertEqual(m["overlaps"], [], "%s: header controls overlap" % what)
            self.assertEqual(m["outside"], [], "%s: header controls outside the window" % what)
            for s in m["steps"]:
                self.assertTrue(s["shown"], "%s: step %s is not shown" % (what, s["stage"]))
                self.assertGreaterEqual(s["l"], -0.5, "%s: step %s is cut off at the left" % (what, s["stage"]))
                self.assertLessEqual(s["r"], m["cw"] + 0.5, "%s: step %s is cut off at the right" % (what, s["stage"]))
            self.assertLessEqual(m["navRight"], m["cw"] + 0.5, "%s: a stage button is past the edge" % what)

        def test_a_phone_header_fits_in_both_layouts_with_and_without_an_update_pill(self):
            for width in (SMALLEST,) + PHONES:
                for compact in (False, True):
                    for pill in (False, True):
                        what = "%dpx %s%s" % (width, "compact" if compact else "classic",
                                              " + update pill" if pill else "")
                        with self.subTest(what):
                            self._assert_fits(self._measure(width, compact, pill), what)

        def test_every_stage_of_every_report_fits_the_smallest_phone_and_the_usual_ones(self):
            """Template, Configure and Review & Print, for every report, in both layouts.

            At 320px the "What this report produces" row on Configure was 4px
            wider than its card and its section grid was a 280px minimum in a
            window with less than that to give, and Review & Print's four
            buttons were one 708px nowrap row at every phone width: each made
            the page scroll sideways.
            """
            for width in (SMALLEST,) + PHONES:
                d = self._report(width)
                ids = d.execute_script(
                    "return Array.from(new Set(Array.from(document.querySelectorAll('[data-fn=selectReport]'))"
                    ".map(function (e) { return e.dataset.arg; })));")
                self.assertGreaterEqual(len(ids), 5, "the report cards were not found")
                for compact in (False, True):
                    d.execute_script("localStorage.setItem('wd-report-compact', arguments[0]);", "1" if compact else "0")
                    for rid in ids:
                        for stage in ("template", "configure", "review"):
                            what = "%dpx %s %s %s" % (width, "compact" if compact else "classic", rid, stage)
                            with self.subTest(what):
                                d.execute_script("selectReport(arguments[0]); goStage(arguments[1]); window.scrollTo(0, 0);",
                                                 rid, stage)
                                self._wait_for(d, "return !document.getElementById('stage%s').hidden" % stage.title(),
                                               "%s did not open" % what)
                                time.sleep(0.05)
                                m = d.execute_script(
                                    "var de = document.documentElement; return { iw: window.innerWidth,"
                                    " cw: de.clientWidth, sw: de.scrollWidth };")
                                self.assertEqual(m["iw"], width, "the frame is not %dpx wide" % width)
                                self.assertLessEqual(m["sw"], m["cw"],
                                                     "%s: page scrolls sideways (%d > %d)" % (what, m["sw"], m["cw"]))

        def test_a_long_project_name_is_cut_with_an_ellipsis_inside_the_chip(self):
            for width in PHONES:
                with self.subTest(width=width):
                    m = self._measure(width)
                    self.assertIsNotNone(m["name"], "no project chip")
                    self.assertEqual(m["name"]["text"], LONG_NAME)
                    self.assertTrue(m["name"]["clipped"], "the long name is not being cut")
                    self.assertEqual(m["name"]["ellipsis"], "ellipsis")
                    self.assertLessEqual(m["chipRight"], m["cw"] + 0.5, "the chip is past the edge")

        def test_the_header_does_not_collide_between_a_phone_and_a_desktop(self):
            for width in SWEEP:
                for pill in (False, True):
                    what = "%dpx%s" % (width, " + update pill" if pill else "")
                    with self.subTest(what):
                        self._assert_fits(self._measure(width, pill=pill), what)

        def test_the_stepper_still_names_the_step_you_are_on_and_keeps_every_name_for_a_reader(self):
            d = self.driver
            self._measure(390)
            got = d.execute_script(
                "return Array.from(document.querySelectorAll('.rep-step')).map(function (e) {"
                "  var l = e.querySelector('.rep-step-label'); var r = l.getBoundingClientRect();"
                "  return { stage: e.dataset.stage, active: e.classList.contains('active'),"
                "           text: l.textContent.trim(), visible: r.width > 2 && r.height > 2 }; });")
            self.assertEqual([g["text"] for g in got], ["Template", "Configure", "Review & Print"],
                             "a step lost its name from the page")
            for g in got:
                self.assertEqual(g["visible"], g["active"], "only the current step shows its name: %s" % g)
            self.assertTrue(any(g["active"] for g in got))

        def test_home_and_the_theme_toggle_keep_their_names_when_they_become_icons(self):
            d = self.driver
            self._measure(390)
            got = d.execute_script(
                "var h = document.querySelector('.report-wiz-topbar .home-btn');"
                "var t = document.querySelector('.report-wiz-topbar .theme-toggle');"
                "function vis(e) { var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; }"
                "return { homeLabel: h.getAttribute('aria-label'), homeText: h.querySelector('span').textContent.trim(),"
                "  homeSpan: vis(h.querySelector('span')), toggleText: t.querySelector('.txt').textContent.trim(),"
                "  toggleTxt: vis(t.querySelector('.txt')) };")
            self.assertEqual(got["homeLabel"], "Home")
            self.assertEqual(got["homeText"], "Home")
            self.assertFalse(got["homeSpan"], "Home's word is still drawn on a phone")
            self.assertTrue(got["toggleText"], "the theme toggle lost its text")
            self.assertFalse(got["toggleTxt"], "the theme toggle's word is still drawn on a phone")
            self._measure(1280)
            wide = d.execute_script(
                "function vis(e) { var r = e.getBoundingClientRect(); return r.width > 2 && r.height > 2; }"
                "return [vis(document.querySelector('.report-wiz-topbar .home-btn span')),"
                " vis(document.querySelector('.report-wiz-topbar .theme-toggle .txt')),"
                " Array.from(document.querySelectorAll('.rep-step-label')).every(vis)];")
            self.assertEqual(wide, [True, True, True], "the desktop header lost its words")

        def test_the_other_pages_with_the_project_chip_do_not_scroll_sideways_on_a_phone(self):
            for page in OTHER_PAGES:
                for width in PHONES:
                    with self.subTest(page=page, width=width):
                        d = self._frame(width, "/%s.html" % page,
                                        "return !!document.querySelector('.wd-project-chip.has-project');")
                        m = d.execute_script(
                            "var de = document.documentElement; return [de.scrollWidth, de.clientWidth, innerWidth];")
                        self.assertEqual(m[2], width, "the frame is not %dpx wide" % width)
                        self.assertLessEqual(m[0], m[1], "%s scrolls sideways at %dpx" % (page, width))

    _Case.__name__ = _Case.__qualname__ = f"ReportHeaderFitsAPhoneIn{kind.title()}"
    return _Case


for _kind, _binary in _browsers.triple():
    _c = _make(_kind, _binary)
    globals()[_c.__name__] = _c
del _c


if __name__ == "__main__":
    unittest.main()
