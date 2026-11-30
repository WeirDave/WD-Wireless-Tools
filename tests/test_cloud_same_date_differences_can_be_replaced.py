"""A pair whose saved dates agree and whose contents differ can be replaced.

A tool that renames access points and leaves the saved date alone produces
this pair. The row named the difference and offered nothing: neither side was
"newer", so neither replace button was drawn, bulk `Local → Cloud` was off,
bulk `Cloud → Local` was on for a rename to the name the file already had, and
the site above it read "all in sync".

These run the real functions in Node, from the rows the server sends through to
the call that would upload. Every project and path here is invented.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLOUD_JS = ROOT / "web" / "assets" / "js" / "cloud.js"
SHARED_JS = ROOT / "web" / "assets" / "js" / "wd-shared.js"
NODE_TIMEOUT_S = 120

PRELUDE = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
const shared = fs.readFileSync(process.argv[2], 'utf8');
function slice(text, from, to) {
  const a = text.indexOf(from);
  if (a < 0) throw new Error('not found: ' + from);
  const b = text.indexOf(to, a);
  if (b < 0) throw new Error('no end for: ' + from);
  return text.slice(a, b);
}
function fn(name) {
  let a = src.indexOf('\nfunction ' + name + '(');
  if (a < 0) a = src.indexOf('\nasync function ' + name + '(');
  if (a < 0) throw new Error(name + ' moved');
  let b = a, depth = 0, seen = false;
  while (b < src.length && !(seen && depth === 0)) {
    if (src[b] === '{') { depth++; seen = true; }
    else if (src[b] === '}') depth--;
    b++;
  }
  return src.slice(a, b);
}
const WD = {};
eval(slice(shared, '  WD.esc = function', '  WD.applyVersions'));
globalThis.WD = WD;
// `WD.esc` builds a DOM node; Node has none, and the same four characters do.
function e(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function a(s) { return WD.escAttr(s); }
function np(s) { return String(s == null ? '' : s).replace(/\\/g, '/'); }
function ic() { return ''; }
var currentTab = 'projects';
var data = { currentUser: 'me@example.com' };
var rowData = {};
var selected = new Set();

eval(slice(src, 'function ownershipBlock(', '\nfunction _isExternal('));
eval(slice(src, 'const PULLABLE_MATCH_TYPES', 'function canPushToCloud(')
     .replace(/^const /gm, 'var '));
eval(fn('canPushToCloud') + fn('canPullFromCloud'));
eval(slice(src, 'const _compareResults = new Map();', 'function _pairMtimes(')
     .replace('const _compareResults', 'var _compareResults'));
eval(fn('_compareStillApplies') + fn('compareResultFor') + fn('checkedWhen'));
eval(fn('comparisonIsSettled') + fn('isOutOfSync'));
eval(fn('rdAction') + fn('_rdSplitBySide') + fn('rdUnavailable') + fn('rdConfirmPair'));
eval(fn('stalenessBadgeHtml') + fn('sameDateChoiceHtml'));
eval(fn('compareDetailsHtml') + fn('rowDetailHtml'));
eval(fn('isProjectSyncItem') + fn('isFilePairItem') + fn('selectedSyncItems'));
eval(fn('indexRowData') + fn('syncPlan') + fn('_whyNothingToCopy') + fn('bulkSync'));
eval(fn('syncEverythingPlan'));
eval(fn('replaceDifferingCloudWithLocal') + fn('verifyReplaceLocal'));

globalThis.locationBand = () => null;
globalThis.rowIsBusy = () => null;

const calls = [];
let answer = true;
let confirmBody = '';
globalThis.showConfirmModal = async (title, body) => { confirmBody = body; return answer; };
globalThis.confirm = (text) => { confirmBody = text; return false; };
globalThis.staleWhen = () => 'a date';
globalThis.fmtRelDate = () => 'a date';
globalThis.clearSelection = () => {};
globalThis.toast = (m) => calls.push(['toast', m]);
globalThis._blockedRenamesSentence = () => '';
globalThis._enqueuePushLocalOverCloud = (...args) => calls.push(['push', ...args]);
globalThis.opEnqueue = (op) => { calls.push(['op', op.title]); return { promise: Promise.resolve() }; };

const PATH = 'C:/Projects/Example Hall/Example Hall - PD.esx';
const DIFFERS = { identical: false, designDiffers: true, renamedOnly: false,
                  summary: 'Real changes: accessPoints (23 changed).', nameState: 'same' };
const SAME = { identical: true, designDiffers: false, renamedOnly: false,
               summary: 'Identical.', nameState: 'same' };

function serverPair(extra, cloudExtra) {
  return Object.assign({
    matchType: 'id', staleness: null, namesDiffer: false, comparison: DIFFERS,
    cloud: Object.assign({ id: 'cloud-1', name: 'Example Hall - PD',
                           owner: 'me@example.com', mtime: 5000 }, cloudExtra || {}),
    local: { path: PATH, name: 'Example Hall - PD', mtime: 5000, isDir: false },
  }, extra || {});
}
function row(p) {
  return Object.assign({ kind: 'projects', status: 'synced' }, p);
}
function load(p) {
  data = { currentUser: 'me@example.com', matched: [p], cloudOnly: [], localOnly: [] };
  indexRowData();
}
function unattr(v) {
  return String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
function buttons(html) {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(m => {
    const pick = (n) => { const h = m[1].match(new RegExp(n + '="([^"]*)"')); return h ? unattr(h[1]) : null; };
    return { label: m[2].replace(/<[^>]*>/g, '').trim(), fn: pick('data-fn'),
             args: JSON.parse(pick('data-args-json') || '[]'),
             writes: pick('data-writes'), title: pick('title'),
             off: /aria-disabled="true"/.test(m[1]) };
  });
}
const HANDLERS = { replaceDifferingCloudWithLocal, verifyReplaceLocal };
"""


def node(body: str):
    program = PRELUDE + "(async () => {" + body + "})().catch(err => {" \
        "console.error(err.stack || err); process.exit(1); });"
    r = subprocess.run(["node", "-e", program, str(CLOUD_JS), str(SHARED_JS)],
                       capture_output=True, text=True, encoding="utf-8",
                       timeout=NODE_TIMEOUT_S)
    if r.returncode != 0:
        raise AssertionError((r.stdout + r.stderr).strip())
    return json.loads(r.stdout.strip().splitlines()[-1])


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheBulkButtonSendsTheLocalFileUp(unittest.TestCase):

    def test_ticking_the_local_file_and_pressing_local_to_cloud_replaces_the_cloud_copy(self):
        got = node(r"""
          load(serverPair());
          selected = new Set(['s-l:' + PATH]);
          const total = syncPlan(selectedSyncItems(), 'to-cloud').total;
          await bulkSync('to-cloud');
          console.log(JSON.stringify({ total, calls, body: confirmBody }));
        """)
        self.assertEqual(got["total"], 1, "the button is on only when this is not 0")
        self.assertEqual(got["calls"], [[
            "push", "cloud-1", "C:/Projects/Example Hall/Example Hall - PD.esx",
            "Example Hall - PD", "Example Hall - PD"]])
        self.assertIn("same date, contents differ", got["body"])
        self.assertNotIn("newer local", got["body"])

    def test_saying_no_to_the_confirm_uploads_nothing(self):
        got = node(r"""
          load(serverPair()); selected = new Set(['s-l:' + PATH]); answer = false;
          await bulkSync('to-cloud');
          console.log(JSON.stringify(calls));
        """)
        self.assertEqual(got, [])

    def test_the_nested_row_under_a_site_does_the_same(self):
        got = node(r"""
          data = { currentUser: 'me@example.com', cloudOnly: [], localOnly: [], matched: [{
            matchType: 'exact', cloud: { id: 'site-1', name: 'Example Hall', mtime: 0,
              children: { matched: [serverPair()] } },
            local: { path: 'C:/Projects/Example Hall', name: 'Example Hall', isDir: true } }] };
          indexRowData();
          selected = new Set(['ct-l:' + PATH]);
          console.log(JSON.stringify(syncPlan(selectedSyncItems(), 'to-cloud').contentPushes.length));
        """)
        self.assertEqual(got, 1)

    def test_cloud_to_local_replaces_content_rather_than_renaming_to_the_same_name(self):
        got = node(r"""
          load(serverPair()); selected = new Set(['s-l:' + PATH]);
          const p = syncPlan(selectedSyncItems(), 'to-local');
          console.log(JSON.stringify({ pulls: p.contentPulls.length, renames: p.pairs.length }));
        """)
        self.assertEqual(got, {"pulls": 1, "renames": 0})

    def test_an_unchecked_pair_is_off_in_both_directions_and_says_what_to_press(self):
        got = node(r"""
          load(serverPair({ comparison: null })); selected = new Set(['s-l:' + PATH]);
          const items = selectedSyncItems();
          console.log(JSON.stringify(['to-cloud', 'to-local'].map(d =>
            ({ total: syncPlan(items, d).total, why: _whyNothingToCopy(items, d) }))));
        """)
        for direction in got:
            self.assertEqual(direction["total"], 0)
            self.assertIn("Check differences", direction["why"])

    def test_an_identical_pair_moves_nothing(self):
        got = node(r"""
          load(serverPair({ comparison: SAME })); selected = new Set(['s-l:' + PATH]);
          const items = selectedSyncItems();
          console.log(JSON.stringify({ up: syncPlan(items, 'to-cloud').total,
                                       why: _whyNothingToCopy(items, 'to-cloud') }));
        """)
        self.assertEqual(got["up"], 0)
        self.assertIn("contents match", got["why"])

    def test_somebody_elses_project_and_a_guessed_pair_are_not_uploaded(self):
        got = node(r"""
          const out = [];
          for (const p of [serverPair({}, { owner: 'other@example.com' }),
                           serverPair({ matchType: 'fuzzy' })]) {
            load(p); selected = new Set(['s-l:' + PATH]);
            out.push(syncPlan(selectedSyncItems(), 'to-cloud').contentPushes.length);
          }
          console.log(JSON.stringify(out));
        """)
        self.assertEqual(got, [0, 0])


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheRowOffersBothDirections(unittest.TestCase):

    def test_both_buttons_are_drawn_on_the_side_each_writes(self):
        got = node(r"""
          console.log(JSON.stringify(buttons(rowDetailHtml(row(serverPair({ matchType: 'exact' })), false))
            .map(b => [b.label, b.writes, b.off])));
        """)
        writes = [x for x in got if x[1]]
        self.assertEqual(sorted(writes), [
            ["Replace cloud with local…", "cloud", False],
            ["Replace local with cloud…", "local", False]])

    def test_replace_cloud_asks_then_uploads_without_overriding_the_server(self):
        got = node(r"""
          const b = buttons(stalenessBadgeHtml(row(serverPair())))
            .find(x => x.writes === 'cloud');
          answer = false; await HANDLERS[b.fn](...b.args);
          const refused = calls.slice();
          answer = true; await HANDLERS[b.fn](...b.args);
          console.log(JSON.stringify({ refused, calls, body: confirmBody }));
        """)
        self.assertEqual(got["refused"], [])
        self.assertEqual(got["calls"], [[
            "push", "cloud-1", "C:/Projects/Example Hall/Example Hall - PD.esx",
            "Example Hall - PD", "Example Hall - PD"]])
        self.assertIn("Example Hall - PD", got["body"])

    def test_replace_local_warns_that_local_changes_are_lost(self):
        got = node(r"""
          const b = buttons(stalenessBadgeHtml(row(serverPair())))
            .find(x => x.writes === 'local');
          await HANDLERS[b.fn](...b.args);
          console.log(JSON.stringify({ body: confirmBody, calls }));
        """)
        self.assertIn("Anything changed only in your local file is lost", got["body"])
        self.assertNotIn("nothing is changed", got["body"])
        self.assertEqual(got["calls"], [], "declined, so nothing is queued")

    def test_the_upload_is_unavailable_on_somebody_elses_project(self):
        got = node(r"""
          console.log(JSON.stringify(buttons(stalenessBadgeHtml(
            row(serverPair({}, { owner: 'other@example.com' }))))
            .map(b => [b.writes, b.off])));
        """)
        self.assertEqual(got, [["cloud", True], ["local", False]])

    def test_an_identical_or_unchecked_pair_draws_neither(self):
        got = node(r"""
          console.log(JSON.stringify([SAME, null].map(c =>
            stalenessBadgeHtml(row(serverPair({ comparison: c }))))));
        """)
        self.assertEqual(got, ["", ""])


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheListDoesNotCallItInSync(unittest.TestCase):

    def test_it_counts_as_out_of_sync(self):
        got = node(r"""
          console.log(JSON.stringify([DIFFERS, SAME, null].map(c =>
            isOutOfSync(row(serverPair({ comparison: c }))))));
        """)
        self.assertEqual(got, [True, False, False])

    def test_sync_everything_names_it_instead_of_counting_it_as_matching(self):
        got = node(r"""
          load(serverPair());
          const p = syncEverythingPlan();
          console.log(JSON.stringify({ same: p.sameDate.length, ok: p.inSync.length,
                                       moved: p.up.length + p.down.length }));
        """)
        self.assertEqual(got, {"same": 1, "ok": 0, "moved": 0})


if __name__ == "__main__":
    unittest.main()
