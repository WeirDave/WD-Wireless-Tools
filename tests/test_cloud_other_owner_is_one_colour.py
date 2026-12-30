"""Somebody else's project is drawn in one colour, controls included.

"if the cloud manager is going to use a different color to indicate other
people's projects then it needs to use that color throughout including the
buttons and such."

It was two colours. The name and the owner address on a colleague's row were
violet; the ownership dot in front of the name and the Others button above the
list were orange - and orange already meant "not shared" on the summary row.
The buttons on the row were the app's blue whoever owned it.

So everything that says "somebody else's" now reads one pair of tokens,
`--owner-other` for marks and text and `--owner-other-fill` for a filled
control, and the row and the band under it remap the accent to that pair so
the recommended button, the tick box and the row menu follow without a rule
per control.

Everything is read off the rendered page in both themes - the computed colour
of each element, compared with the colour the token resolves to - because a
rule that does not reach its element is exactly what left the dot orange while
the name beside it was violet.

Every project and address here is invented; the server is a stub.
"""
from __future__ import annotations

import contextlib
import json
import threading
import time
import unittest
from functools import partial
from pathlib import Path

from tests import browsers as _browsers                        # noqa: E402
from tests.test_cloud_shows_who_owns_a_project import (       # noqa: E402
    HAVE_SELENIUM, ME, MATE, WEB, _Stub, _driver)

BROWSERS = _browsers.triple()


def _row(cid, name, owner):
    #: Cloud newer and never compared, so each row has a band underneath
    #: with a recommended (filled) button in it - the control in question.
    return {
        "cloud": {"id": cid, "name": name, "owner": owner, "mtime": 3000,
                  "sharedWith": [ME] if owner != ME else [],
                  "meta": "1 hr ago", "hasSite": True},
        "local": {"path": "D:\\E\\%s.esx" % name, "name": name,
                  "folder": "Surveys", "mtime": 1000, "meta": "3 hr ago"},
        "matchType": "id", "staleness": "cloud_newer", "namesDiffer": False,
        "comparison": None,
    }


def _data():
    matched = [_row("c-mine", "Riverside Survey", ME),
               _row("c-theirs", "Harbor Survey", MATE)]
    return {"currentUser": ME, "summary": {"matched": len(matched)},
            "matched": matched, "cloudOnly": [], "localOnly": [],
            "orphans": {"cloudOnly": [], "localOnly": []}}


class _TwoOwners(_Stub):
    #: Every API request and how it ended, for the failure message.
    answers: list = []
    #: What the page asked to have saved.
    saved: list = []
    #: Hang up on the list, for a page that never gets one.
    drop_list = False

    def _send(self, payload):
        try:
            super()._send(payload)
        except OSError as err:
            self.answers.append("%s: could not answer, %s: %s" % (
                self.path, type(err).__name__, err))
            raise
        self.answers.append("%s: answered" % self.path)

    def do_GET(self):
        if self.path != "/__why.js":
            return super().do_GET()
        body = WATCH.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        body = b""
        with contextlib.suppress(Exception):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path.endswith("/settings/update"):
            self.saved.append(json.loads(body))
        if self.drop_list and self.path.endswith("/get_data"):
            self.answers.append("%s: hung up on purpose" % self.path)
            self.close_connection = True
            return None
        if self.path.endswith("/get_data"):
            return self._send(_data())
        if self.path.endswith("/get_duplicates"):
            return self._send({"clusters": []})
        return self._send({"ok": True})


#: Every colour that says whose a project is, plus what the tokens resolve
#: to, in the theme currently on the page.
PROBE = """
const kill = document.createElement('style');
kill.textContent = '*, *::before { transition: none !important; }';
document.head.appendChild(kill);
//: A token resolved through a real element, so `#7c3aed` and
//: `rgb(124, 58, 237)` compare equal.
function rgb(v) {
  const s = document.createElement('span');
  s.style.color = v;
  document.body.appendChild(s);
  const c = getComputedStyle(s).color;
  s.remove();
  return c;
}
const root = getComputedStyle(document.documentElement);
const tok = n => rgb(root.getPropertyValue(n).trim());
function row(name) {
  return Array.prototype.find.call(
    document.querySelectorAll('.ledger-row'), function (r) {
      const n = r.querySelector('.lr-cell.cloud .cell-name');
      return n && n.textContent.indexOf(name) === 0;
    });
}
function marks(name) {
  const r = row(name);
  if (!r) return null;
  const cell = r.querySelector('.lr-cell.cloud');
  const det = r.nextElementSibling;
  const band = det && det.classList.contains('row-detail') ? det : null;
  const btn = band && band.querySelector('.rd-btn.primary');
  const tag = cell.querySelector('.owner-tag.other');
  const chk = cell.querySelector('.rowchk');
  return {
    dot: getComputedStyle(cell.querySelector('.own-dot')).backgroundColor,
    name: getComputedStyle(cell.querySelector('.cell-name')).color,
    tag: tag ? getComputedStyle(tag).color : null,
    chk: chk ? getComputedStyle(chk).accentColor : null,
    band: !!band,
    btn: btn ? getComputedStyle(btn).backgroundColor : null,
  };
}
function toggle(which, active) {
  const b = document.querySelector('.owner-btn[data-owner="' + which + '"]');
  const was = b.classList.contains('active');
  b.classList.toggle('active', active);
  const out = active ? getComputedStyle(b).backgroundColor
                     : getComputedStyle(b, '::before').backgroundColor;
  b.classList.toggle('active', was);
  return out;
}
const out = {
  other: tok('--owner-other'), fill: tok('--owner-other-fill'),
  mine: tok('--owner-mine'), orange: tok('--orange'),
  theirs: marks('Harbor'), yours: marks('Riverside'),
  othersDot: toggle('others', false), othersOn: toggle('others', true),
  mineDot: toggle('mine', false),
};
kill.remove();
return JSON.stringify(out);
"""


#: Loaded by the page before the list is asked for, so a list that never comes
#: leaves a reason. The page shows a failed load as a toast and the test used
#: to discard anything it threw, so a CI failure said only that there were no
#: rows - in Chrome, once, on a commit that passed everywhere else.
#:
#: Served as a file and not sent through `execute_script`: Firefox runs that in
#: a sandbox, where a replaced `fetch` throws on every call and the page's own
#: `let` variables do not exist.
WATCH = """
window.__why = { requests: [], threw: [] };
(function () {
  const real = window.fetch;
  window.fetch = function (url) {
    const seen = { url: String(url && url.url || url), outcome: 'no answer yet' };
    const t0 = performance.now();
    const after = s => s + ' after ' + Math.round(performance.now() - t0) + ' ms';
    window.__why.requests.push(seen);
    const p = real.apply(window, arguments);
    p.then(r => { seen.outcome = after('HTTP ' + r.status); },
           e => { seen.outcome = after('failed, ' + e); });
    return p;
  };
})();
window.addEventListener('error', e => window.__why.threw.push(e.message));
window.addEventListener('unhandledrejection',
  e => window.__why.threw.push(String(e.reason)));

// What the page was doing when the wait ran out. Each value is read on its
// own, so one that has been renamed says so instead of losing the rest.
window.__whyNow = function () {
  const get = f => { try { return f(); } catch (e) { return 'unreadable: ' + e; } };
  const text = s => Array.from(document.querySelectorAll(s))
    .map(n => n.textContent.trim()).join(' | ').slice(0, 300);
  return JSON.stringify({
    requests: window.__why.requests,
    threw: window.__why.threw,
    list_says: get(() => text('#rowsContainer')),
    messages: get(() => text('.toast-text')),
    rows: get(() => document.querySelectorAll('.ledger-row').length),
    tab: get(() => currentTab),
    owner_filter: get(() => _ownerFilterState),
    matched_in_data: get(() => data ? data.matched.length : null),
    lists_asked: get(() => _dataSeq),
    lists_applied: get(() => _dataSeqApplied),
  });
};
"""

LOAD_WATCH = """
const done = arguments[arguments.length - 1];
const s = document.createElement('script');
s.src = '/__why.js';
s.onload = () => done(true);
s.onerror = () => done(false);
document.head.appendChild(s);
"""


class OtherOwnerIsOneColour(unittest.TestCase):

    kind = None
    binary = None
    server = None
    driver = None

    @classmethod
    def setUpClass(cls):
        if cls.kind is None:
            raise unittest.SkipTest("base class")
        if not HAVE_SELENIUM:
            raise unittest.SkipTest("selenium is not installed")
        if not Path(cls.binary).exists():
            raise unittest.SkipTest("%s is not installed here" % cls.kind)
        cls.server = _browsers.ExclusiveServer(
            ("127.0.0.1", 0), partial(_TwoOwners, directory=str(WEB)))
        cls.port = cls.server.server_address[1]
        cls.addClassCleanup(cls._stop_server)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.driver = _driver(cls.kind, cls.binary)
        if cls.driver is None:
            raise unittest.SkipTest("%s would not start" % cls.kind)
        cls.addClassCleanup(cls._stop_driver)
        cls.driver.set_page_load_timeout(60)

    @classmethod
    def _stop_driver(cls):
        _browsers.shut_down(cls.driver)
        cls.driver = None

    @classmethod
    def _stop_server(cls):
        _browsers.stop_server(cls.server)
        cls.server = None

    def setUp(self):
        got = self._open(45)
        self.assertTrue(got and got["theirs"] and got["yours"],
                        "the two rows never finished drawing: %r\n%s"
                        % (got, self._why()))

    def _open(self, seconds):
        """Open the page, ask for the list, and return the last reading."""
        url = "http://127.0.0.1:%d/cloud.html" % self.port
        self.driver.get(url)
        with contextlib.suppress(Exception):
            self.driver.execute_script("localStorage.clear()")
        self.driver.get(url)
        _TwoOwners.answers.clear()
        self.assertTrue(self.driver.execute_async_script(LOAD_WATCH),
                        "the watcher script did not load")
        self.driver.execute_script("""
          const a = document.getElementById('appScreen');
          if (a) a.style.display = 'flex';
          const l = document.getElementById('loginScreen');
          if (l) l.style.display = 'none';
          const note = (what, e) => window.__why.threw.push(what + ': ' + e);
          try { switchTab('projects'); } catch (e) { note('switchTab', e); }
          try { setOwnerFilterUI('all'); } catch (e) { note('setOwnerFilterUI', e); }
          try { refreshData(false); } catch (e) { note('refreshData', e); }
        """)
        #: Both rows and both bands, bounded and loud - a later refresh can
        #: replace the first render, so wait for the finished shape.
        deadline = time.monotonic() + seconds
        got = None
        while time.monotonic() < deadline:
            got = json.loads(self.driver.execute_script(PROBE))
            if (got["theirs"] and got["yours"] and got["theirs"]["btn"]
                    and got["yours"]["btn"]):
                break
            time.sleep(0.25)
        return got

    def _why(self):
        """Both ends of it: what the page asked for and got, and what the
        stub server answered."""
        try:
            page = json.loads(self.driver.execute_script(
                "return window.__whyNow();"))
        except Exception as err:  # the browser itself may be what went
            page = {"page": "could not be read, %s: %s" % (
                type(err).__name__, err)}
        page["server"] = list(_TwoOwners.answers)
        return "Why:\n" + json.dumps(page, indent=2)

    def test_a_list_that_never_comes_says_why(self):
        """The failure message is only read when something is already wrong,
        so it is made to happen here: the server hangs up on the list."""
        _TwoOwners.drop_list = True
        try:
            got = self._open(3)
            why = json.loads(self._why().split("\n", 1)[1])
        finally:
            _TwoOwners.drop_list = False
        self.assertIsNone(got["theirs"], "the list came anyway: %r" % got)
        lists = [r for r in why["requests"] if r["url"].endswith("/get_data")]
        self.assertTrue(lists, why)
        for r in lists:
            self.assertIn("failed", r["outcome"], why)
        self.assertIn("/api/cloud/get_data: hung up on purpose", why["server"])
        self.assertIn("Load failed", why["messages"], why)
        self.assertEqual("projects", why["tab"], why)
        self.assertNotIn("unreadable", json.dumps(why))

    def test_the_toolbar_works_before_there_is_a_list(self):
        """Mine, and a search, pressed on a page whose list has not come."""
        _TwoOwners.drop_list = True
        try:
            self._open(2)
            _TwoOwners.saved.clear()
            self.driver.execute_script("window.__why.threw.length = 0;")
            self.driver.find_element(
                "css selector", '.owner-btn[data-owner="mine"]').click()
            box = self.driver.find_element("id", "searchBox")
            box.send_keys("survey")
            want = {"patch": {"cloud": {"default_owner_filter": "mine"}}}
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and want not in _TwoOwners.saved:
                time.sleep(0.1)
            why = json.loads(self._why().split("\n", 1)[1])
        finally:
            _TwoOwners.drop_list = False
        self.assertEqual([], why["threw"], why)
        self.assertEqual("mine", why["owner_filter"], why)
        self.assertIn(want, _TwoOwners.saved)
        #: And the list, when it does come, obeys what was pressed.
        self.driver.execute_script("refreshData(true, { background: false });")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            got = json.loads(self.driver.execute_script(PROBE))
            if got["yours"]:
                break
            time.sleep(0.25)
        self.assertTrue(got["yours"], self._why())
        self.assertIsNone(got["theirs"], got)

    def _read(self, theme):
        self.driver.execute_script(
            "document.documentElement.setAttribute('data-theme', arguments[0]);",
            theme)
        return json.loads(self.driver.execute_script(PROBE))

    def test_everything_on_a_colleagues_row_is_the_other_owner_colour(self):
        for theme in ("dark", "light"):
            with self.subTest(theme=theme):
                g = self._read(theme)
                t = g["theirs"]
                for what in ("dot", "name", "tag", "chk"):
                    self.assertEqual(
                        g["other"], t[what],
                        "the %s on somebody else's row is not the other-owner "
                        "colour in the %s theme: %r" % (what, theme, g))
                self.assertTrue(t["band"], "the row lost its action band")
                self.assertEqual(
                    g["fill"], t["btn"],
                    "the recommended button on somebody else's row is not in "
                    "their colour in the %s theme: %r" % (theme, g))

    def test_the_owner_toggle_uses_the_same_colours_as_the_rows(self):
        for theme in ("dark", "light"):
            with self.subTest(theme=theme):
                g = self._read(theme)
                self.assertEqual(g["other"], g["othersDot"], g)
                self.assertEqual(g["fill"], g["othersOn"], g)
                self.assertEqual(g["mine"], g["mineDot"], g)

    def test_your_own_row_keeps_your_colour(self):
        """The remap is scoped to the colleague's row. A rule that leaked
        would paint every button violet and the colour would mean nothing."""
        for theme in ("dark", "light"):
            with self.subTest(theme=theme):
                g = self._read(theme)
                y = g["yours"]
                self.assertEqual(g["mine"], y["dot"], g)
                self.assertNotEqual(g["other"], g["mine"], g)
                self.assertTrue(y["btn"], "your row lost its button: %r" % g)
                self.assertNotEqual(
                    g["fill"], y["btn"],
                    "your own row's button is in the other-owner colour: %r" % g)

    def test_orange_is_not_an_ownership_colour(self):
        """Orange is the Not-shared card's colour; it was also the dot and
        the Others button, which is the split this file exists for."""
        for theme in ("dark", "light"):
            with self.subTest(theme=theme):
                g = self._read(theme)
                for v in (g["theirs"]["dot"], g["othersDot"], g["othersOn"],
                          g["theirs"]["tag"]):
                    self.assertNotEqual(g["orange"], v, g)

    def test_the_others_filter_notice_is_the_other_owner_colour(self):
        self.driver.execute_script("setOwnerFilterUI('others');")
        deadline = time.monotonic() + 20
        colour = None
        while time.monotonic() < deadline:
            colour = self.driver.execute_script("""
              const n = document.getElementById('ownerFilterNotice');
              if (!n || n.hidden || !n.classList.contains('is-others')) return null;
              const s = document.createElement('span');
              s.style.color = getComputedStyle(document.documentElement)
                .getPropertyValue('--owner-other').trim();
              document.body.appendChild(s);
              const want = getComputedStyle(s).color;
              s.remove();
              return [getComputedStyle(n).borderLeftColor, want];
            """)
            if colour:
                break
            time.sleep(0.25)
        self.assertTrue(colour, "the Others notice never appeared")
        self.assertEqual(colour[1], colour[0])


def _case(kind, binary):
    return type("%sOtherOwnerIsOneColourTests" % kind.capitalize(),
                (OtherOwnerIsOneColour,), {"kind": kind, "binary": binary})


FirefoxOtherOwnerIsOneColourTests = _case(*BROWSERS[0])
ChromeOtherOwnerIsOneColourTests = _case(*BROWSERS[1])
EdgeOtherOwnerIsOneColourTests = _case(*BROWSERS[2])
SafariOtherOwnerIsOneColourTests = _case(*BROWSERS[3]) if len(BROWSERS) > 3 else None

del OtherOwnerIsOneColour


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
