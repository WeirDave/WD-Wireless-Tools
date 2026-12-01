"""A file renamed in Explorer or Finder can have its name copied to the cloud.

Renaming inside Cloud Manager changes both sides. Renaming the file on disk
leaves a name mismatch, and the only bulk control was `Local -> Cloud`, which is
about contents: it skips a pair whose cloud date is later, and a renamed file
with no shared Ekahau id pairs by similarity only, which it refuses. The button
was greyed out with a sentence about checking differences.

Ekahau moves a project's modified date on a rename, and that date is how the
tool reads which copy is newer. A rename that left it at that took three more
presses to settle: check what differs, make them match, and so on. One press has
to finish. So the server half is driven over real files and the real listing
builder, and what is asserted is what the row still asks for afterwards.
The page half runs the real functions in Node from the buttons in `cloud.html`
to the calls they send. Every project and path here is invented.
"""
from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from tools import cloud_manager as cm
from tools import sync_state

ROOT = Path(__file__).resolve().parent.parent
CLOUD_JS = ROOT / "web" / "assets" / "js" / "cloud.js"
CLOUD_HTML = ROOT / "web" / "cloud.html"
NODE_TIMEOUT_S = 120

ME = "pat@example.invalid"
OLD = "Example Hall North Draft"
NEW = "Example Hall North Wing"
BEFORE = "2026-01-02T03:04:05Z"
EARLIER = "2025-12-01T00:00:00Z"
LATER = "2026-02-01T00:00:00Z"
RENAMED_AT = "2026-03-04T05:06:07Z"


def _archive(name, saved, project_id, aps=()):
    members = {"project.json": json.dumps({"project": {
        "id": project_id, "name": name, "title": name,
        "history": {"createdBy": ME, "modifiedAt": saved}}}),
        "accessPoints.json": json.dumps({"accessPoints": [
            {"id": a, "name": a} for a in aps]})}
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for member, body in members.items():
            z.writestr(member, body)
    return buf.getvalue()


def _esx(path, name, saved, project_id="local-only-id"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(_archive(name, saved, project_id))


def _project(path):
    with zipfile.ZipFile(path) as z:
        return json.loads(z.read("project.json"))["project"]


class _Api:
    """Renames as Ekahau does: the name changes and so does the date."""

    user_email = ME

    def __init__(self, saved=BEFORE, name=OLD, refuse="", aps=(),
                 unreachable=False, meanwhile=None):
        self.record = {"id": "cloud-1", "name": name,
                       "history": {"createdBy": ME, "modifiedAt": saved}}
        self.renames = []
        self.downloads = 0
        self.refuse = refuse
        #: Access points only the cloud copy has, so the designs differ.
        self.aps = aps
        self.unreachable = unreachable
        self.meanwhile = meanwhile

    def download_project(self, pid, progress_cb=None):
        self.downloads += 1
        if self.unreachable:
            raise RuntimeError("Ekahau did not answer")
        if self.meanwhile:
            self.meanwhile()
        return {"esx": _archive(self.record["name"],
                                self.record["history"]["modifiedAt"],
                                pid, self.aps)}

    def get_sites(self):
        return []

    def get_dataset_listing(self):
        return [{"id": "cloud-1", "type": "SIMULATED_PROJECT",
                 "datasetUsers": [{"username": ME, "role": "OWNER"}]}]

    def get_projects(self):
        return [json.loads(json.dumps(self.record))]

    def rename_project(self, pid, name):
        if self.refuse:
            raise RuntimeError(self.refuse)
        self.renames.append((pid, name))
        self.record["name"] = name
        self.record["history"]["modifiedAt"] = RENAMED_AT
        return {"ok": True}


class _Manager(cm.CloudManager):
    _LISTING_BACKOFF_S = (0.0,)

    def __init__(self, root, api):
        self.config = {"output_dir": str(root)}
        self.api = api

    def _ensure(self):
        return True


class _Disk(unittest.TestCase):

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="wd-copy-names-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        patch = mock.patch.object(sync_state, "STATE_FILE",
                                  self.root / "state" / "sync_state.json")
        patch.start()
        self.addCleanup(patch.stop)
        cm.save_manual_matches([])
        cm.save_not_matches([])
        cm._ESX_META_CACHE.clear()
        #: Renamed on disk: the file carries the new name, the inside the old.
        self.esx = self.root / "Example Hall" / (NEW + ".esx")

    def make(self, local=BEFORE, cloud=BEFORE, project_id="local-only-id", **kw):
        _esx(self.esx, OLD, local, project_id)
        self.api = _Api(saved=cloud, **kw)
        self.cm = _Manager(self.root, self.api)

    def row(self):
        cm._ESX_META_CACHE.clear()
        data = cm.build_projects_data(self.api, str(self.root))
        self.assertEqual(1, len(data["matched"]), data)
        return data["matched"][0]

    def copy(self):
        return self.cm.copy_name_to_cloud(str(self.esx), "cloud-1")


class OnePressFinishesIt(_Disk):
    """Whichever date was later, the same design ends in step."""

    def assertSettled(self):
        after = self.row()
        self.assertFalse(after["namesDiffer"])
        self.assertIsNone(after["staleness"], after)
        inside = _project(self.esx)
        self.assertEqual((NEW, NEW), (inside["name"], inside["title"]))
        self.assertEqual(RENAMED_AT, inside["history"]["modifiedAt"])
        return after

    def run_it(self, **kw):
        self.make(**kw)
        self.assertTrue(self.row()["namesDiffer"])
        got = self.copy()
        self.assertTrue(got.get("ok"), got)
        self.assertNotIn("warning", got)
        self.assertEqual([("cloud-1", NEW)], self.api.renames)
        return self.assertSettled()

    def test_the_dates_agreed(self):
        after = self.run_it()
        self.assertTrue(after["comparison"]["identical"], after)
        self.assertEqual(sync_state.IN_SYNC, after["divergence"])

    def test_the_cloud_date_was_later(self):
        self.run_it(local=EARLIER, cloud=BEFORE)

    def test_the_local_date_was_later(self):
        self.run_it(local=LATER, cloud=BEFORE)

    def test_an_in_step_pair_sharing_the_id_is_not_downloaded(self):
        self.run_it(project_id="cloud-1")
        self.assertEqual(0, self.api.downloads)

    def test_a_pair_recorded_as_the_same_is_still_recorded_so(self):
        self.make(project_id="cloud-1")
        when = cm._parse_cloud_mtime(self.api.record)
        sync_state.record("cloud-1", str(self.esx), when, when,
                          local_size=self.esx.stat().st_size)
        self.assertTrue(self.copy().get("ok"))
        self.assertEqual(sync_state.IN_SYNC, self.row()["divergence"])

    def test_a_difference_found_earlier_is_still_on_the_row(self):
        self.make(project_id="cloud-1")
        when = cm._parse_cloud_mtime(self.api.record)
        sync_state.record_comparison(
            "cloud-1", str(self.esx), when, when,
            {"designDiffers": True, "summary": "Real changes."},
            local_size=self.esx.stat().st_size)
        self.assertTrue(self.copy().get("ok"))
        kept = self.row()["comparison"]
        self.assertTrue(kept and kept["designDiffers"], kept)

    @unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
    def test_the_row_it_leaves_asks_for_nothing(self):
        for kw in ({}, {"local": EARLIER}, {"local": LATER}):
            with self.subTest(**kw):
                cm._ESX_META_CACHE.clear()
                after = self.run_it(**kw)
                row = dict(after, kind="projects", status="synced")
                got = node(BAND + """
                  console.log(JSON.stringify(buttons(%s)));
                """ % json.dumps(row))
                self.assertEqual([], [b for b in got if b != "Re-check"], got)
                sync_state.forget("cloud-1")


class WhereTheDesignsDiffer(_Disk):

    def test_cloud_newer_is_renamed_and_the_row_shows_what_differs(self):
        self.make(local=EARLIER, cloud=BEFORE, aps=("ap-1",))
        self.assertTrue(self.copy().get("ok"))
        after = self.row()
        self.assertEqual("cloud_newer", after["staleness"])
        self.assertTrue(after["comparison"]["designDiffers"], after)
        inside = _project(self.esx)
        self.assertEqual(NEW, inside["name"])
        self.assertEqual(EARLIER, inside["history"]["modifiedAt"])

    def test_local_newer_is_refused_with_nothing_changed(self):
        self.make(local=LATER, cloud=BEFORE, aps=("ap-1",))
        held = self.esx.read_bytes()
        got = self.copy()
        self.assertIn("Local newer", got.get("error", ""), got)
        self.assertEqual([], self.api.renames)
        self.assertEqual(held, self.esx.read_bytes())
        after = self.row()
        self.assertEqual("local_newer", after["staleness"])
        self.assertTrue(after["comparison"]["designDiffers"], after)

    def test_an_edit_that_left_the_date_alone_is_refused_too(self):
        self.make(aps=("ap-1",))
        when = cm._parse_cloud_mtime(self.api.record)
        sync_state.record("cloud-1", str(self.esx), when, when,
                          local_size=self.esx.stat().st_size + 7)
        self.assertIn("error", self.copy())
        self.assertEqual([], self.api.renames)

    def test_local_newer_is_refused_when_the_cloud_copy_cannot_be_fetched(self):
        self.make(local=LATER, cloud=BEFORE, unreachable=True)
        self.assertIn("could not be fetched", self.copy().get("error", ""))
        self.assertEqual([], self.api.renames)

    def test_cloud_newer_that_cannot_be_checked_says_so(self):
        self.make(local=EARLIER, cloud=BEFORE, unreachable=True)
        got = self.copy()
        self.assertIn("could not be fetched", got.get("warning", ""), got)
        self.assertEqual("cloud_newer", self.row()["staleness"])
        self.assertEqual(EARLIER, _project(self.esx)["history"]["modifiedAt"])

    def test_a_save_during_the_download_stops_it(self):
        self.make(local=EARLIER, cloud=BEFORE)
        self.api.meanwhile = lambda: _esx(self.esx, "Saved again", LATER)
        self.assertIn("saved while", self.copy().get("error", ""))
        self.assertEqual([], self.api.renames)
        self.assertEqual("Saved again", _project(self.esx)["name"])


class WhatItWillNotDo(_Disk):

    def test_a_cloud_name_that_already_agrees_is_not_sent(self):
        self.make(name=NEW)
        self.assertTrue(self.copy().get("ok"))
        self.assertEqual([], self.api.renames)
        self.assertEqual(NEW, _project(self.esx)["name"])
        self.assertIsNone(self.row()["staleness"])

    def test_a_refusal_from_ekahau_leaves_the_file_alone(self):
        self.make(refuse="403 Forbidden")
        held = self.esx.read_bytes()
        self.assertIn("error", self.copy())
        self.assertEqual(held, self.esx.read_bytes())

    def test_a_file_outside_the_project_folder_is_refused(self):
        self.make()
        outside = Path(tempfile.mkdtemp(prefix="wd-outside-"))
        self.addCleanup(shutil.rmtree, outside, ignore_errors=True)
        _esx(outside / "Elsewhere.esx", OLD, BEFORE)
        got = self.cm.copy_name_to_cloud(str(outside / "Elsewhere.esx"), "cloud-1")
        self.assertIn("error", got)
        self.assertEqual([], self.api.renames)

    def test_a_project_no_longer_listed_is_refused(self):
        self.make()
        got = self.cm.copy_name_to_cloud(str(self.esx), "cloud-gone")
        self.assertIn("error", got)
        self.assertEqual([], self.api.renames)

    def test_the_route_hands_over_the_path_and_the_id(self):
        import server
        with mock.patch.object(server.cm, "copy_name_to_cloud",
                               return_value={"ok": True}) as spy:
            server.CLOUD_ACTIONS["copy_name_to_cloud"](
                {"path": "a.esx", "cloudId": "cloud-1"})
        self.assertEqual(("a.esx", "cloud-1"), spy.call_args.args[:2])
        self.assertIsNone(spy.call_args.args[2])
        with mock.patch.object(server.cm, "copy_name_to_cloud",
                               return_value={"ok": True}) as spy:
            server.CLOUD_ACTIONS["copy_name_to_cloud"](
                {"path": "a.esx", "cloudId": "cloud-1", "opId": "op-1"})
        self.assertTrue(callable(spy.call_args.args[2]))


class FixingTheNameInsideIsNotAnEdit(_Disk):
    """The rewrite changes the file's size and not its date, which is what an
    unsaved-to-cloud edit looks like. A pair in step read "local newer" after
    `Fix names inside files`."""

    def record(self, size_off=0):
        when = cm._parse_cloud_mtime(self.api.record)
        sync_state.record("cloud-1", str(self.esx), when, when,
                          local_size=self.esx.stat().st_size + size_off)

    def fix(self):
        got = self.cm.set_internal_project_name(
            str(self.esx), "A considerably longer name than the file had")
        self.assertTrue(got.get("ok"), got)

    def test_a_pair_in_step_stays_in_step(self):
        self.make()
        self.record()
        self.fix()
        row = self.row()
        self.assertIsNone(row["staleness"])
        self.assertEqual(sync_state.IN_SYNC, row["divergence"])

    def test_a_file_already_edited_stays_flagged(self):
        self.make()
        self.record(size_off=7)
        self.fix()
        self.assertEqual("local_newer", self.row()["staleness"])

    def test_only_what_a_name_cannot_change_is_carried_over(self):
        """A found design difference survives a name write. Any other finding
        may have been about the name, so its size is left to retire it."""
        for cid, differs in (("differs", True), ("same", False)):
            sync_state.record_comparison(
                cid, "C:/Projects/%s.esx" % cid, 100, 100,
                {"designDiffers": differs}, local_size=500)
            sync_state.note_name_write("C:/Projects/%s.esx" % cid, 500, 512)
        pairs = sync_state.load()
        self.assertEqual(512, pairs["differs"]["comparison"]["localSize"])
        self.assertEqual(500, pairs["same"]["comparison"]["localSize"])

    def test_another_files_record_is_not_touched(self):
        sync_state.record("one", "C:/Projects/one.esx", 100, 100, local_size=500)
        sync_state.note_name_write("C:/Projects/two.esx", 500, 512)
        self.assertEqual(500, sync_state.load()["one"]["localSize"])


PRELUDE = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
function slice(from, to) {
  const a = src.indexOf(from);
  if (a < 0) throw new Error('not found: ' + from);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error('no end for: ' + from);
  return src.slice(a, b);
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
function e(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
var currentTab = 'projects';
var data = { currentUser: 'me@example.invalid', summary: {} };
var rowData = {};
var selected = new Set();
eval(slice('function ownershipBlock(', '\nfunction _isExternal('));
eval(slice('const PULLABLE_MATCH_TYPES', 'function canPushToCloud(')
     .replace(/^const /gm, 'var '));
eval(fn('isProjectSyncItem') + fn('selectedSyncItems') + fn('indexRowData'));
eval(fn('nameCopyPlan') + fn('_nameCopyRefusals') + fn('_copyNameToCloud')
   + fn('_copyNameToLocal') + fn('_alignInternalName') + fn('_nameCopyRowsHtml')
   + fn('_namePickUpdate') + fn('_namePickAll') + fn('_syncPickBoxes')
   + fn('_syncPicked') + fn('bulkCopyNames') + fn('syncRow'));

const calls = [], toasts = [], waits = [];
let reply = () => ({ ok: true });
globalThis.pyApi = async (...args) => { calls.push(args); return reply(...args); };
globalThis.toast = (m) => toasts.push(m);
globalThis.clearSelection = () => {};
globalThis._scheduleOpRefresh = () => {};
const polled = [], marks = [];
globalThis._setRowBusy = (c, l, label) => marks.push(label ? 'busy' : 'clear');
globalThis.compareResultFor = (r) => r.comparison || null;
globalThis.opEnqueue = (op) => {
  polled.push(!!op.pollBackend);
  const promise = Promise.resolve().then(() => op.run('op-1'));
  waits.push(promise.catch(() => {}));
  return { promise };
};

/* Enough of a dialog: the checkboxes are read out of the markup the real code
   built, and the OK button keeps the listener it was given. */
let boxes = [], body = '', title = '', answer = true, tickAll = false;
let okListener = null;
const okButton = { textContent: '', disabled: false,
  addEventListener: (t, f) => { okListener = f; },
  removeEventListener: () => {} };
const head = { checked: false, indeterminate: false };
globalThis.document = {
  getElementById: (id) => id === 'confirmActionOkBtn' ? okButton
    : id === 'nameAll' ? head : null,
  querySelectorAll: () => boxes,
};
globalThis.showConfirmModal = (t, html) => {
  title = t; body = html;
  boxes = [...html.matchAll(/<input[^>]*data-kind="name"[^>]*>/g)].map(m => ({
    checked: / checked/.test(m[0]),
    getAttribute: (n) => (m[0].match(new RegExp(n + '="([^"]*)"')) || [])[1],
  }));
  return Promise.resolve().then(() => {
    if (tickAll) _namePickAll(true);
    if (answer && okListener) okListener();
    return answer;
  });
};

const FOLDER = 'C:/Projects/Example Hall/';
function pair(id, extra, cloudExtra) {
  return Object.assign({
    matchType: 'code', staleness: 'cloud_newer', namesDiffer: true,
    cloud: Object.assign({ id: id, name: 'Old ' + id, mtime: 5000,
                           owner: 'me@example.invalid' }, cloudExtra || {}),
    local: { path: FOLDER + 'New ' + id + '.esx', name: 'New ' + id,
             mtime: 1000, isDir: false },
  }, extra || {});
}
function load(pairs) {
  data = { currentUser: 'me@example.invalid', summary: {}, matched: pairs,
           cloudOnly: [], localOnly: [] };
  indexRowData();
  selected = new Set(pairs.map(p => 's-l:' + p.local.path));
}
/* Press the button as it is written in the page. */
const html = fs.readFileSync(process.argv[2], 'utf8');
async function press(id) {
  const tag = html.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
  if (!tag) throw new Error('no button ' + id);
  const get = (n) => (tag[0].match(new RegExp(n + '="([^"]*)"')) || [])[1];
  if (get('data-action') !== 'call') throw new Error('not a call');
  await eval(get('data-fn'))(get('data-arg'));
  await Promise.all(waits);
}
const out = () => console.log(JSON.stringify(
  { calls, toasts, body, title, polled, marks, button: okButton.textContent }));
"""


def node(script: str):
    program = PRELUDE + "(async () => {" + script + "})().catch(err => {" \
        "console.error(err.stack || err); process.exit(1); });"
    r = subprocess.run(["node", "-e", program, str(CLOUD_JS), str(CLOUD_HTML)],
                       capture_output=True, text=True, encoding="utf-8",
                       timeout=NODE_TIMEOUT_S)
    if r.returncode != 0:
        raise AssertionError((r.stdout + r.stderr).strip())
    return json.loads(r.stdout.strip().splitlines()[-1])


def sent(cid):
    return ["copy_name_to_cloud",
            "C:/Projects/Example Hall/New %s.esx" % cid, cid, "op-1"]


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheSelectionCanBeRenamedOnTheCloud(unittest.TestCase):

    def test_guessed_and_cloud_newer_pairs_are_all_offered(self):
        got = node(r"""
          load([pair('a'), pair('b', { matchType: 'id', staleness: null })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([sent("a"), sent("b")], got["calls"])
        self.assertIn("Old a", got["body"])
        self.assertIn("New a", got["body"])
        self.assertEqual("Rename 2", got["button"])

    def test_a_pairing_on_similar_wording_waits_to_be_ticked(self):
        got = node(r"""
          load([pair('a'), pair('b', { matchType: 'fuzzy' })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([sent("a")], got["calls"])
        self.assertIn("paired on similar wording", got["body"])

    def test_the_all_box_ticks_it(self):
        got = node(r"""
          tickAll = true;
          load([pair('a', { matchType: 'fuzzy' }), pair('b', { matchType: 'fuzzy' })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([sent("a"), sent("b")], got["calls"])

    def test_cancel_sends_nothing(self):
        got = node(r"""
          answer = false; load([pair('a')]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([], got["calls"])

    def test_a_newer_local_file_is_sent_for_the_server_to_check(self):
        got = node(r"""
          load([pair('c', { staleness: 'local_newer' })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([sent("c")], got["calls"])
        self.assertEqual([True], got["polled"])

    def test_what_cannot_be_renamed_is_named_and_not_sent(self):
        got = node(r"""
          load([pair('a'),
                pair('b', {}, { owner: 'other@example.invalid' }),
                pair('c', { staleness: 'local_newer',
                            comparison: { designDiffers: true } })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([sent("a")], got["calls"])
        self.assertIn("belongs to somebody else", got["body"])
        self.assertIn("New b", got["body"])
        self.assertIn("local copy is newer", got["body"])
        self.assertIn("New c", got["body"])

    def test_nothing_eligible_says_why_and_opens_no_dialog(self):
        got = node(r"""
          load([pair('c', { staleness: 'local_newer',
                            comparison: { designDiffers: true } })]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([], got["calls"])
        self.assertEqual("", got["title"])
        self.assertIn("local copy is newer", got["toasts"][0])

    def test_a_site_folder_is_renamed_through_the_site_call(self):
        got = node(r"""
          load([{ matchType: 'code', namesDiffer: true,
                  cloud: { id: 'site-1', name: 'Old Site' },
                  local: { path: 'C:/Projects/New Site', name: 'New Site',
                           isDir: true } }]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual([["rename_cloud", "sites", "site-1", "New Site"]],
                         got["calls"])

    def test_the_other_direction_renames_the_file_and_the_name_inside(self):
        got = node(r"""
          reply = (m) => m === 'rename_local'
            ? { ok: true, newPath: FOLDER + 'Old a.esx' } : { ok: true };
          load([pair('a')]);
          await press('bulkNamesToLocalBtn'); out();
        """)
        folder = "C:/Projects/Example Hall/"
        self.assertEqual(
            [["rename_local", folder + "New a.esx", "Old a"],
             ["set_internal_project_name", folder + "Old a.esx", "Old a"]],
            got["calls"])

    def test_files_are_renamed_before_the_folder_that_holds_them(self):
        got = node(r"""
          const site = { matchType: 'code', namesDiffer: true,
            cloud: { id: 'site-1', name: 'Old Site' },
            local: { path: 'C:/Projects/New Site', name: 'New Site', isDir: true } };
          load([site, pair('a')]);
          reply = (m, p) => ({ ok: true, newPath: p });
          await press('bulkNamesToLocalBtn'); out();
        """)
        self.assertEqual(
            ["C:/Projects/Example Hall/New a.esx",
             "C:/Projects/New Site"],
            [c[1] for c in got["calls"] if c[0] == "rename_local"])

    def test_the_row_button_goes_the_same_way(self):
        got = node(r"""
          syncRow('to-cloud', 'a', 'New a', FOLDER + 'New a.esx', 'projects');
          await Promise.all(waits); await 0; out();
        """)
        self.assertEqual([sent("a")], got["calls"])
        self.assertEqual(["busy", "clear"], got["marks"])
        self.assertEqual([True], got["polled"])

    def test_a_warning_from_the_server_is_shown(self):
        got = node(r"""
          reply = () => ({ ok: true, warning: 'date not read' });
          load([pair('a')]);
          await press('bulkNamesToCloudBtn'); out();
        """)
        self.assertEqual(["date not read"], got["toasts"])


BAND = r"""
function a(s) { return e(s); }
function ic() { return ''; }
function np(s) { return String(s == null ? '' : s).replace(/\\/g, '/'); }
function checkedWhen() { return ''; }
globalThis.locationBand = () => null;
globalThis.rowIsBusy = () => null;
eval(fn('canPushToCloud') + fn('canPullFromCloud') + fn('rdAction')
   + fn('_rdSplitBySide') + fn('rdUnavailable') + fn('rdConfirmPair')
   + fn('comparisonIsSettled') + fn('stalenessBadgeHtml')
   + fn('sameDateChoiceHtml') + fn('compareDetailsHtml') + fn('rowDetailHtml'));
function found(row) {
  return [...rowDetailHtml(row).matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .map(m => ({ label: m[2].replace(/<[^>]*>/g, '').trim(),
                 on: !/aria-disabled="true"/.test(m[1]) }));
}
function buttons(row) { return found(row).map(b => b.label); }
function toCloud(p) {
  return found(Object.assign({ kind: 'projects', status: 'mismatch' }, p))
    .filter(b => b.label === 'Local → Cloud').map(b => b.on);
}
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheRowOffersTheRenameOnlyWhereItWorks(unittest.TestCase):

    def test_it_is_on_whichever_date_is_later_until_a_difference_is_known(self):
        got = node(BAND + r"""
          console.log(JSON.stringify(['cloud_newer', null, 'local_newer'].map(
            s => toCloud(pair('a', { staleness: s, matchType: 'id' })))));
        """)
        self.assertEqual([[True], [True], [True]], got)

    def test_it_is_off_when_a_newer_local_file_is_known_to_differ(self):
        got = node(BAND + r"""
          console.log(JSON.stringify(['id', 'code'].map(m =>
            toCloud(pair('a', { staleness: 'local_newer', matchType: m,
              comparison: { designDiffers: true, summary: 'x' } })))));
        """)
        self.assertEqual([[False], [False]], got)


if __name__ == "__main__":
    unittest.main()
