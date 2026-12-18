"""A row's three-dot menu stays open while the list refreshes behind it.

Every refresh asks for the duplicate index too, and the answer used to redraw
the whole list - the first one after a page load, and every Live poll. A redraw
replaces the row, and the open menu with it, so the menu vanished while the
pointer was still travelling to "Rename".

Driven through the real cloud.js and the handler it registers on `toggle`.
Every name is invented.
"""
from __future__ import annotations

import unittest

from tests import cloud_vm

PROBE = r"""
s.__set('currentTab', 'projects');
const clusters = (n) => ({ clusters: [{ key: 'k' + n,
  items: [{ id: 'a' + n }, { id: 'b' + n }] }] });
let answer = clusters(1);
s.pyApi = async (m) => (m === 'get_duplicates' ? answer : { ok: true });
// The real renderRows, counted: it is what records which hints it drew.
s.onData('projects', JSON.stringify({ matched: [], cloudOnly: [], localOnly: [],
  orphans: { cloudOnly: [] }, currentUser: 'pat@example.invalid' }), { background: false });
let draws = 0;
const realRenderRows = s.renderRows;
s.renderRows = () => { draws++; realRenderRows(); };
let menuOpen = false;
s.document.querySelector = (sel) =>
  (menuOpen && sel.indexOf('row-menu') >= 0 ? { open: true } : null);
const scan = async () => { s.refreshDupIndex(); await settle(); await settle(); };
const toggled = () => (s.document.listeners.toggle || []).forEach(f => f({}));

// 1. The first scan after a page load finds hints: one redraw.
await scan();
const firstScan = draws;
// 2. Live polls that find the same hints redraw nothing.
await scan(); await scan(); await scan();
const sameHints = draws;
// 3. New hints arrive while a menu is open: nothing is redrawn under it...
answer = clusters(2); menuOpen = true;
await scan();
const whileOpen = draws;
// 4. ...and the menu closing owes the redraw, once.
menuOpen = false; toggled();
const afterClose = draws;
toggled();
const asked_again = draws;
// 5. A change held behind the "Ekahau Cloud has changed" bar is not drawn
// over it either: the duplicate index was never meant to draw the list.
s.__set('_pendingData', '{}'); answer = clusters(3);
await scan();
const behindTheBar = draws;
s.__set('_pendingData', null);
const wiredToToggle = (s.document.listeners.toggle || []).length;
out({ firstScan, sameHints, whileOpen, afterClose, asked_again, behindTheBar, wiredToToggle });
"""


@unittest.skipUnless(cloud_vm.HAVE_NODE, "node is not installed")
class AnOpenRowMenuIsNotRedrawnAwayTests(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.r = cloud_vm.run(PROBE)

    def test_the_first_scan_after_a_load_still_colours_the_hints(self):
        self.assertEqual(1, self.r["firstScan"])

    def test_a_scan_that_finds_nothing_new_redraws_nothing(self):
        self.assertEqual(1, self.r["sameHints"])

    def test_nothing_is_redrawn_under_an_open_menu(self):
        self.assertEqual(1, self.r["whileOpen"])

    def test_closing_the_menu_draws_what_was_held_back_once(self):
        self.assertEqual(2, self.r["afterClose"])
        self.assertEqual(2, self.r["asked_again"])

    def test_a_change_waiting_behind_the_refresh_bar_is_not_drawn_over_it(self):
        self.assertEqual(2, self.r["behindTheBar"])

    def test_the_page_listens_for_a_menu_closing(self):
        self.assertGreaterEqual(self.r["wiredToToggle"], 1)


if __name__ == "__main__":
    unittest.main()
