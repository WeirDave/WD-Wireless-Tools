"""An error stays until it is dismissed, and can be copied.

Every message left after four seconds and ignored the pointer, so a stack of
three was gone before it could be read. Driven in a real browser, because what
matters is whether the button can be clicked and the text selected.

The server is `http.server` over a temporary directory, never `server.py`.
"""
from __future__ import annotations

import os
import shutil
import tempfile
import time
import unittest
from pathlib import Path

from tests import browsers as _browsers

try:
    from selenium.webdriver.common.by import By
except ImportError:  # pragma: no cover
    By = None

ROOT = Path(__file__).resolve().parent.parent
LONG = "Could not confirm the result: " + "the cloud copy could not be fetched. " * 30

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="wd-tools.css"></head><body>
%s<script src="wd-shared.js"></script></body></html>"""

#: Cloud Manager has a toast container; the other tools mostly do not.
PAGES = {"with.html": '<div class="toast-container" id="toasts"></div>',
         "without.html": '<div class="toast" id="toast"></div>'}

CLICKABLE = """
return [...document.querySelectorAll('.toast.sticky button')].map(b => {
  const r = b.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { label: b.textContent, hit: hit === b,
           inside: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth };
});
"""


def _make(kind, binary):
    class _Case(unittest.TestCase):
        driver = None
        server = None

        @classmethod
        def setUpClass(cls):
            cls.driver = _browsers.make_driver(kind, binary)
            if cls.driver is None:
                raise unittest.SkipTest(f"{kind} is not available")
            cls.addClassCleanup(_browsers.shut_down, cls.driver)
            cls.dir = Path(tempfile.mkdtemp(prefix="wd-toast-"))
            cls.addClassCleanup(shutil.rmtree, str(cls.dir), ignore_errors=True)
            shutil.copy(ROOT / "web" / "assets" / "wd-tools.css", cls.dir)
            shutil.copy(ROOT / "web" / "assets" / "js" / "wd-shared.js", cls.dir)
            for name, body in PAGES.items():
                (cls.dir / name).write_text(PAGE % body, encoding="utf-8")
            cls.server = _browsers.serve_directory(cls.dir)
            cls.addClassCleanup(_browsers.stop_server, cls.server)

        def open(self, name):
            d = self.driver
            d.set_window_size(1100, 800)
            d.get(f"http://127.0.0.1:{self.server.server_address[1]}/{name}")
            deadline = time.time() + 10
            while time.time() < deadline and not d.execute_script(
                    "return !!(window.WD && WD.toast)"):
                time.sleep(0.05)
            d.execute_script(
                "WD.toast(arguments[0], 'error');"
                "WD.toast('The new copy does not carry the shares.', 'warn');"
                "WD.toast('The new copy does not carry the shares.', 'warn');"
                "WD.toast('Cloud copy replaced', 'success');", LONG)
            return d

        def texts(self):
            return self.driver.execute_script(
                "return [...document.querySelectorAll('.toast.sticky')]"
                ".map(t => t.getAttribute('data-message'))")

        def test_errors_and_warnings_outlast_the_good_news(self):
            for name in PAGES:
                with self.subTest(page=name):
                    d = self.open(name)
                    time.sleep(6.8)
                    self.assertEqual(
                        [LONG, "The new copy does not carry the shares."], self.texts())
                    gone = d.execute_script(
                        "return [...document.querySelectorAll('.toast')]"
                        ".filter(t => t.textContent === 'Cloud copy replaced' && "
                        "getComputedStyle(t).opacity !== '0').length")
                    self.assertEqual(0, gone)

        def test_every_button_can_be_clicked_and_the_text_selected(self):
            for name in PAGES:
                with self.subTest(page=name):
                    d = self.open(name)
                    time.sleep(0.5)
                    shot = os.environ.get("WD_TOAST_SHOTS")
                    if shot:
                        d.save_screenshot(str(Path(shot) / f"{kind}-{name}.png"))
                    buttons = d.execute_script(CLICKABLE)
                    self.assertEqual(["Copy", "Dismiss"] * 2,
                                     [b["label"] for b in buttons])
                    self.assertTrue(all(b["hit"] and b["inside"] for b in buttons),
                                    buttons)
                    style = d.execute_script(
                        "const s = getComputedStyle(document.querySelector("
                        "'.toast.sticky .toast-text'));"
                        "return [s.userSelect || s.webkitUserSelect, s.pointerEvents]")
                    self.assertNotEqual("none", style[0])
                    self.assertEqual("auto", style[1])

        def test_good_news_is_never_hidden_behind_an_error(self):
            for name in PAGES:
                with self.subTest(page=name):
                    d = self.open(name)
                    time.sleep(0.5)
                    overlap = d.execute_script(
                        "const all = [...document.querySelectorAll('.toast')]"
                        ".filter(t => t.textContent && getComputedStyle(t).opacity > 0);"
                        "const good = all.find(t => t.textContent === 'Cloud copy replaced');"
                        "if (!good) return 'not shown';"
                        "const g = good.getBoundingClientRect();"
                        "return all.filter(t => t !== good).some(t => {"
                        " const r = t.getBoundingClientRect();"
                        " return r.left < g.right && g.left < r.right"
                        "   && r.top < g.bottom && g.top < r.bottom; });")
                    self.assertIs(False, overlap)

        def test_about_offers_the_recent_log_and_shows_it_if_it_cannot_copy(self):
            d = self.driver
            d.set_window_size(1100, 800)
            d.get(f"http://127.0.0.1:{self.server.server_address[1]}/with.html")
            deadline = time.time() + 10
            while time.time() < deadline and not d.execute_script(
                    "return !!(window.WD && WD.openAbout)"):
                time.sleep(0.05)
            d.execute_script(
                "WD.api = () => Promise.resolve({ok: true, text: 'entry one'});"
                "Object.defineProperty(navigator, 'clipboard', {configurable: true,"
                " value: {writeText: () => Promise.reject(new Error('no'))}});"
                "window.fetch = u => Promise.resolve({json: () => Promise.resolve("
                " String(u).includes('version') ? {logPath: 'app.log'} : {})});"
                "WD.openAbout();")
            time.sleep(0.5)
            box = d.find_element(By.ID, "wdAboutLogText")
            self.assertFalse(box.is_displayed())
            d.find_element(By.ID, "wdAboutLogRecent").click()
            deadline = time.time() + 5
            while time.time() < deadline and not box.is_displayed():
                time.sleep(0.05)
            self.assertTrue(box.is_displayed())
            self.assertEqual("entry one", box.get_attribute("value"))
            shot = os.environ.get("WD_TOAST_SHOTS")
            if shot:
                d.save_screenshot(str(Path(shot) / f"{kind}-about.png"))

        def test_copy_answers_and_dismiss_removes_only_that_one(self):
            d = self.open("with.html")
            time.sleep(0.5)
            copy, dismiss = d.find_elements(By.CSS_SELECTOR, ".toast.sticky button")[:2]
            copy.click()
            deadline = time.time() + 5
            while time.time() < deadline and copy.text == "Copy":
                time.sleep(0.05)
            self.assertIn(copy.text, ("Copied", "Select the text to copy"))
            dismiss.click()
            self.assertEqual(["The new copy does not carry the shares."], self.texts())

    _Case.__name__ = _Case.__qualname__ = f"ErrorsStayIn{kind.title()}"
    return _Case


for _kind, _binary in _browsers.triple():
    _c = _make(_kind, _binary)
    globals()[_c.__name__] = _c
del _c


if __name__ == "__main__":
    unittest.main()
