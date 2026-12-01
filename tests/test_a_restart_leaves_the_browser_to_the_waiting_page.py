"""A restart from the app opens no second browser tab.

The page that asked for the restart polls `/api/version` and reloads itself.
`server._open_browser` also opened a tab on every start, so each restart left
two copies of the app in the browser.

These drive the real `_open_browser` and the real `/api/version` route, with
the browser replaced. The launchers telling the server that a run follows a
restart is held in `test_launchers_only_stop_their_own_server.py`.
"""
from __future__ import annotations

import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tools import terminal_tab as tt  # noqa: E402

JOIN_S = 10


class TheBrowserAfterARestart(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        # WD_USER_DIR is read once, at import, so it has to be set before the
        # server is first imported - and the scratch directory removed after.
        cls._scratch = None
        if "WD_USER_DIR" not in os.environ:
            cls._scratch = tempfile.TemporaryDirectory(prefix="wd-restart-tab-")
            os.environ["WD_USER_DIR"] = cls._scratch.name
        import server
        cls.server = server

    @classmethod
    def tearDownClass(cls):
        if cls._scratch is not None:
            os.environ.pop("WD_USER_DIR", None)
            cls._scratch.cleanup()

    def setUp(self):
        self.server._page_asked.clear()
        self.addCleanup(self.server._page_asked.clear)
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(tt.RESTARTED_ENV, None)
        opened = patch.object(self.server.webbrowser, "open")
        self.opened = opened.start()
        self.addCleanup(opened.stop)

    def _page_asks(self):
        reply = self.server.app.test_client().get("/api/version")
        self.assertEqual(200, reply.status_code)

    def _open(self, wait=0.05):
        with patch.object(self.server, "RESTART_PAGE_WAIT_S", wait), \
                patch.object(self.server.time, "sleep"):
            self.server._open_browser()

    def _assert_opened_once(self):
        self.opened.assert_called_once_with(
            f"http://localhost:{self.server.PORT}/")

    def test_a_first_start_opens_the_app(self):
        self._open()
        self._assert_opened_once()

    def test_a_first_start_opens_it_even_if_an_old_page_is_asking(self):
        """Starting the launcher is asking to see the app."""
        self._page_asks()
        self._open()
        self._assert_opened_once()

    def test_after_a_restart_a_page_that_asks_gets_no_second_tab(self):
        os.environ[tt.RESTARTED_ENV] = "1"
        self._page_asks()
        self._open()
        self.opened.assert_not_called()

    def test_after_a_restart_a_page_is_waited_for(self):
        os.environ[tt.RESTARTED_ENV] = "1"
        with patch.object(self.server, "RESTART_PAGE_WAIT_S", JOIN_S * 3):
            waiting = threading.Thread(target=self.server._open_browser,
                                       daemon=True)
            waiting.start()
            waiting.join(0.2)
            self.assertTrue(waiting.is_alive(), "it did not wait for the page")
            self._page_asks()
            waiting.join(JOIN_S)
        self.assertFalse(waiting.is_alive())
        self.opened.assert_not_called()

    def test_after_a_restart_with_no_page_left_the_app_is_opened(self):
        os.environ[tt.RESTARTED_ENV] = "1"
        self._open()
        self._assert_opened_once()


if __name__ == "__main__":
    unittest.main()
