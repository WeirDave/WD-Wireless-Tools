"""The Select menu says what is selected, and every way out of a selection works.

"Select cloud side" left the "Everything on this tab" checkbox unticked over a
list full of ticks, so the one control that reads as "select all / deselect
all" could not deselect: the first press selected *everything* (local rows
included). The side buttons set the selection and never reported it, and
unticking Everything only walked the rows currently drawn, so a tick inside a
collapsed site stayed selected and kept being acted on.

This evaluates the whole of `cloud.js` against the real `cloud.html` elements
and drives the real handlers over rows the real renderer drew. Every project
and path is invented.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLOUD_JS = ROOT / "web" / "assets" / "js" / "cloud.js"
CLOUD_HTML = ROOT / "web" / "cloud.html"
NODE_TIMEOUT_S = 120

NODE_SCRIPT = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
const html = fs.readFileSync(process.argv[2], 'utf8');

function mkEl(tag, attrs) {
  attrs = attrs || {};
  const classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
  const el = {
    tagName: (tag || 'div').toUpperCase(), id: attrs.id || '',
    dataset: {}, hidden: false, textContent: '', innerHTML: '', value: '',
    disabled: false, checked: false, style: {}, children: [], _classes: classes,
    _attrs: attrs,
    classList: { add: c => classes.add(c), remove: c => classes.delete(c),
      contains: c => classes.has(c),
      toggle: (c, on) => { if (on === undefined) on = !classes.has(c);
        if (on) classes.add(c); else classes.delete(c); } },
    setAttribute: (k, v) => { el._attrs[k] = v; },
    getAttribute: k => (k in el._attrs ? el._attrs[k] : null),
    removeAttribute: k => { delete el._attrs[k]; },
    addEventListener: () => {}, removeEventListener: () => {},
    appendChild: c => { el.children.push(c); return c; },
    removeChild: () => {}, remove: () => {}, focus: () => {}, blur: () => {},
    click: () => {}, closest: () => null, contains: () => false,
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({top:0,left:0,width:0,height:0,bottom:0,right:0}),
    querySelector: () => null, querySelectorAll: () => [],
    insertAdjacentHTML: () => {},
  };
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) el.dataset[k.slice(5)] = v;
  }
  return el;
}

const ELS = [];
const tagRe = /<(button|span|div|input|details|summary|label|select|option|textarea|section|p|a|h1|h2|h3|ul|li|nav|header|footer)\b([^>]*)>/g;
let m;
while ((m = tagRe.exec(html)) !== null) {
  const attrs = {};
  let am; const aRe = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:="([^"]*)")?/g;
  while ((am = aRe.exec(m[2])) !== null) attrs[am[1]] = am[2] === undefined ? '' : am[2];
  ELS.push(mkEl(m[1], attrs));
}
const byId = new Map(ELS.filter(e => e.id).map(e => [e.id, e]));
function matches(el, sel) {
  sel = sel.trim();
  if (!sel) return false;
  const x = /^\[data-filter="([^"]+)"\]$/.exec(sel);
  if (x) return el.dataset.filter === x[1];
  if (sel === '[data-filter]') return !!el.dataset.filter;
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) {
    return sel.slice(1).split(/[.\s]/).filter(Boolean).every(c => el._classes.has(c));
  }
  return el.tagName === sel.toUpperCase();
}
globalThis.document = {
  getElementById: id => byId.get(id) || null,
  querySelectorAll: sel => ELS.filter(e => sel.split(',').some(s => matches(e, s))),
  querySelector: sel => ELS.find(e => sel.split(',').some(s => matches(e, s))) || null,
  createElement: t => mkEl(t),
  addEventListener: () => {}, removeEventListener: () => {},
  body: mkEl('body'), documentElement: mkEl('html'),
  scrollingElement: Object.assign(mkEl('html'), { scrollTop: 0 }),
};
const store = {};
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
globalThis.navigator = { platform: 'Win32' };
globalThis.location = { href: 'http://localhost/cloud.html', search: '' };
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
const BS = String.fromCharCode(92);
const WD = {
  esc: s => String(s == null ? '' : s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
  toast: () => {}, api: async () => ({}), toggleMenu: () => {},
};
WD.escAttr = WD.esc;
WD.escJsStr = s => String(s == null ? '' : s)
  .split(BS).join(BS + BS).split("'").join(BS + "'");
globalThis.WD = WD;
globalThis.toast = () => {};
globalThis.showModal = () => {};
globalThis.hideModal = () => {};
globalThis.window = globalThis;

const tail = `
;globalThis.__set = (k, v) => {
  switch (k) {
    case 'data': data = v; break;
    case 'currentTab': currentTab = v; break;
    case 'activeFilter': activeFilter = v; break;
    case 'selected': selected = v; break;
    case 'rowData': rowData = v; break;
    default: throw new Error('no setter for ' + k);
  }
};
globalThis.__rowData = () => rowData;
globalThis.__selected = () => selected;
`;
(0, eval)(src + tail);
// --- the probe -----------------------------------------------------------
const ME = 'me@example.invalid';
const cloudOnly = { id: 'c-2', name: 'Alpha Survey', mtime: 100, owner: ME, siteName: 'Alpha', hasSite: true };
const localOnly = { name: 'Bravo Survey', mtime: 100, isDir: false, path: 'D:/Projects/Alpha/Bravo Survey.esx' };
const cloud = { id: 'c-1', name: 'Charlie Survey', mtime: 200, owner: ME, siteName: 'Alpha', hasSite: true };
const local = { name: 'Charlie Survey', mtime: 200, isDir: false, path: 'D:/Projects/Alpha/Charlie Survey.esx' };
__set('data', { currentUser: ME, summary: { matched: 1 },
  matched: [{ cloud, local, matchType: 'id', namesDiffer: false, staleness: null, status: 'synced' }],
  cloudOnly: [cloudOnly], localOnly: [localOnly], orphans: { cloudOnly: [cloudOnly] } });
__set('currentTab', 'projects');
__set('activeFilter', 'all');
indexRowData();

// The real rows, turned into real checkbox elements, so the page's own
// querySelectorAll('.rowchk') walks what the render drew.
const markup = renderLedger(() => true);
const boxes = [...markup.matchAll(/<input[^>]*class="rowchk"[^>]*>/g)].map(x => {
  const k = /data-k="([^"]*)"/.exec(x[0])[1];
  const b = mkEl('input', { class: 'rowchk', 'data-k': k });
  b.dataset.k = k;
  return b;
});
const realQsa = document.querySelectorAll;
document.querySelectorAll = sel => sel === '.rowchk' ? boxes : realQsa(sel);
const rd = __rowData();
const sync = () => boxes.forEach(b => { b.checked = selected_.has(b.dataset.k); });
let selected_ = null;
function setSel(keys) { selected_ = new Set(keys); __set('selected', selected_); }
function snap() {
  const sa = byId.get('selAll');
  const side = id => ({ active: byId.get(id)._classes.has('is-active'),
    pressed: byId.get(id)._attrs['aria-pressed'], disabled: byId.get(id)._classes.has('is-disabled') });
  return {
    held: [...__selected()].sort(),
    selAllChecked: sa.checked, selAllIndeterminate: !!sa.indeterminate,
    cloud: side('selSideCloud'), local: side('selSideLocal'),
    noneDisabled: byId.get('selNone')._classes.has('is-disabled'),
    ticked: boxes.filter(b => b.checked).map(b => b.dataset.k).sort(),
    kinds: [...__selected()].map(k => (rd[k] || {}).kind).sort(),
  };
}
const out = { keys: boxes.map(b => b.dataset.k), kindsDrawn: boxes.map(b => (rd[b.dataset.k] || {}).kind).sort() };

setSel([]); updateBulkBar();
out.empty = snap();

selectAllSide('cloud');
out.afterCloud = snap();
selectAllSide('cloud');
out.afterCloudAgain = snap();

selectAllSide('local');
out.afterLocal = snap();

// Everything, the way the checkbox does it: the click flips `checked`, then
// the handler reads it.
setSel([]); updateBulkBar();
byId.get('selAll').checked = true; toggleSelectAll();
out.afterEverything = snap();
byId.get('selAll').checked = false; toggleSelectAll();
out.afterEverythingOff = snap();

// A tick the list does not draw (a row inside a collapsed site).
setSel(['ct:hidden-1']); updateBulkBar();
out.hiddenOnly = snap();
selectAllSide('cloud');
out.cloudReplacesHidden = snap();
setSel(['ct:hidden-1', ...boxes.map(b => b.dataset.k)]); updateBulkBar();
out.everythingPlusHidden = snap();
byId.get('selAll').checked = false; toggleSelectAll();
out.hiddenClearedByUntick = snap();

// One hand-picked row
setSel([boxes[0].dataset.k]); updateBulkBar();
out.onePicked = snap();

clearSelection();
out.afterNone = snap();

process.stdout.write(JSON.stringify(out));
process.exit(0);
"""

_PROBE = {}


def probe():
    if not _PROBE:
        proc = subprocess.run(
            ["node", "-e", NODE_SCRIPT, str(CLOUD_JS), str(CLOUD_HTML)],
            capture_output=True, text=True, encoding="utf-8",
            timeout=NODE_TIMEOUT_S)
        if proc.returncode != 0:
            raise AssertionError("node failed:\n" + proc.stderr)
        _PROBE.update(json.loads(proc.stdout))
    return _PROBE


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class TheSelectMenuFollowsTheSelection(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.out = probe()

    def test_the_fixture_draws_both_sides(self):
        """A probe over rows of one side proves nothing about the other."""
        kinds = self.out["kindsDrawn"]
        self.assertIn("cloud", kinds)
        self.assertIn("local", kinds)

    def test_nothing_selected_reads_as_nothing(self):
        s = self.out["empty"]
        self.assertFalse(s["selAllChecked"])
        self.assertFalse(s["selAllIndeterminate"])
        self.assertTrue(s["noneDisabled"])

    def test_cloud_side_selects_only_cloud_rows_and_says_so(self):
        s = self.out["afterCloud"]
        self.assertTrue(s["held"])
        self.assertEqual({"cloud"}, set(s["kinds"]))
        self.assertTrue(s["cloud"]["active"])
        self.assertEqual("true", s["cloud"]["pressed"])
        self.assertFalse(s["local"]["active"])

    def test_everything_is_not_ticked_over_a_one_sided_selection(self):
        """The dash, never an empty box over a list that has ticks in it."""
        s = self.out["afterCloud"]
        self.assertFalse(s["selAllChecked"])
        self.assertTrue(s["selAllIndeterminate"])

    def test_pressing_the_active_side_again_clears_it(self):
        s = self.out["afterCloudAgain"]
        self.assertEqual([], s["held"])
        self.assertEqual([], s["ticked"], "boxes stayed ticked on screen")
        self.assertFalse(s["cloud"]["active"])
        self.assertFalse(s["selAllIndeterminate"])

    def test_switching_side_replaces_the_selection(self):
        s = self.out["afterLocal"]
        self.assertEqual({"local"}, set(s["kinds"]))
        self.assertTrue(s["local"]["active"])
        self.assertFalse(s["cloud"]["active"])

    def test_everything_ticks_every_row_and_unticking_clears_them(self):
        on, off = self.out["afterEverything"], self.out["afterEverythingOff"]
        self.assertEqual(sorted(self.out["keys"]), on["held"])
        self.assertTrue(on["selAllChecked"])
        self.assertFalse(on["selAllIndeterminate"])
        self.assertEqual([], off["held"])
        self.assertEqual([], off["ticked"])
        self.assertFalse(off["selAllChecked"])

    def test_a_tick_that_is_not_drawn_is_not_everything_or_a_side(self):
        s = self.out["hiddenOnly"]
        self.assertEqual(["ct:hidden-1"], s["held"])
        self.assertFalse(s["selAllChecked"])
        self.assertTrue(s["selAllIndeterminate"])
        self.assertFalse(s["cloud"]["active"])
        self.assertFalse(s["local"]["active"])

    def test_a_side_replaces_ticks_that_are_not_drawn(self):
        s = self.out["cloudReplacesHidden"]
        self.assertNotIn("ct:hidden-1", s["held"])
        self.assertEqual({"cloud"}, set(s["kinds"]))
        self.assertTrue(s["cloud"]["active"])

    def test_unticking_everything_clears_ticks_that_are_not_drawn(self):
        before = self.out["everythingPlusHidden"]
        self.assertIn("ct:hidden-1", before["held"])
        self.assertFalse(before["selAllChecked"], "a hidden tick is extra")
        after = self.out["hiddenClearedByUntick"]
        self.assertEqual([], after["held"])

    def test_a_hand_picked_row_shows_the_dash_and_enables_select_none(self):
        s = self.out["onePicked"]
        self.assertEqual(1, len(s["held"]))
        self.assertTrue(s["selAllIndeterminate"])
        self.assertFalse(s["noneDisabled"])

    def test_select_none_empties_everything(self):
        s = self.out["afterNone"]
        self.assertEqual([], s["held"])
        self.assertEqual([], s["ticked"])
        self.assertTrue(s["noneDisabled"])


if __name__ == "__main__":
    unittest.main()
