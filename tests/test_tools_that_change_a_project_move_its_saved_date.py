"""A tool that changes a project says when, inside the file.

Cloud Manager reads which copy is newer from `project.history.modifiedAt`. No
tool moved it, so a labelled, trimmed or re-walled project read as the same age
as the file it was made from and was never marked newer.

Each writer is run for real over a small invented project, and the date is read
back through the function Cloud Manager reads it with.
"""
from __future__ import annotations

import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from tests.test_prep_pipeline import (  # noqa: E402
    Image, TEMPLATE, make_esx, wall_type)
from tools import (capacity_profiles, cloud_manager, esx_stamp,  # noqa: E402
                   esx_trimmer, prep_pipeline, wall_audit, wall_inject)

OLD = "2020-01-02T03:04:05.000Z"
OLD_SECONDS = int(datetime(2020, 1, 2, 3, 4, 5, tzinfo=timezone.utc).timestamp())
NODE_TIMEOUT_S = 120


def dated(path: Path, **kwargs) -> Path:
    """The Prep fixture, with the save history a real project carries."""
    make_esx(path, **kwargs)
    with zipfile.ZipFile(path) as z:
        members = [(n, z.read(n)) for n in z.namelist()]
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, raw in members:
            if name == "project.json":
                raw = json.dumps({"project": {
                    "name": "Fixture", "id": "invented-id",
                    "history": {"modifiedAt": OLD, "createdBy": "a@example.com"},
                }}).encode("utf-8")
            z.writestr(name, raw)
    return path


def history(path) -> dict:
    with zipfile.ZipFile(path) as z:
        return json.loads(z.read("project.json"))["project"]["history"]


def read_by_cloud_manager(path) -> int:
    path = Path(path)
    cloud_manager._ESX_META_CACHE.pop(str(path), None)
    return cloud_manager._esx_meta(path, int(path.stat().st_mtime))["internalMtime"]


class _Tmp(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wd-stamp-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def assertMoved(self, path):
        self.assertGreater(read_by_cloud_manager(path), OLD_SECONDS)
        self.assertEqual("a@example.com", history(path)["createdBy"],
                         "only the date moves")

    def assertKept(self, path):
        self.assertEqual(OLD, history(path)["modifiedAt"])


class TheStamp(_Tmp):

    def test_it_writes_utc_to_the_millisecond(self):
        when = datetime(2026, 5, 6, 7, 8, 9, 123456, tzinfo=timezone.utc)
        self.assertEqual("2026-05-06T07:08:09.123Z", esx_stamp.now_text(when))

    def test_a_project_with_nowhere_to_put_it_is_left_alone(self):
        for raw in (b"not json", b'{"project": {"name": "x"}}', b"[]",
                    b'{"project": {"history": null}}'):
            self.assertEqual(raw, esx_stamp.stamped(raw), raw)
        self.assertFalse(esx_stamp.mark(None))

    def test_a_replacement_is_offered_only_where_there_is_a_project(self):
        bare = self.tmp / "bare.esx"
        with zipfile.ZipFile(bare, "w") as z:
            z.writestr("wallTypes.json", "{}")
        self.assertEqual({}, esx_stamp.replacement(bare))
        got = esx_stamp.replacement(dated(self.tmp / "a.esx"))
        self.assertEqual(["project.json"], list(got))
        self.assertNotIn(OLD.encode(), got["project.json"])

    def test_a_stamped_file_reads_as_newer_than_the_cloud_copy_it_came_from(self):
        """The whole point: the row says Local newer without being checked."""
        path = dated(self.tmp / "a.esx")
        wall_inject.inject(path, [wall_type("Glass")])
        local = {"path": str(path), "name": "Fixture", "projectId": "invented-id",
                 "mtime": read_by_cloud_manager(path)}
        cloud = {"id": "invented-id", "name": "Fixture", "mtime": OLD_SECONDS}
        pairs = cloud_manager.build_matches([cloud], [local])["matched"]
        self.assertEqual("local_newer", pairs[0]["staleness"])


@unittest.skipIf(Image is None, "Pillow is not installed")
class EveryServerWriter(_Tmp):

    def test_adding_wall_types(self):
        src, out = dated(self.tmp / "a.esx"), self.tmp / "out.esx"
        self.assertTrue(wall_inject.inject(src, [wall_type("Glass")], dest=out)["written"])
        self.assertMoved(out)
        self.assertKept(src)

    def test_adding_wall_types_that_are_all_there_writes_nothing(self):
        src = dated(self.tmp / "a.esx")
        self.assertFalse(wall_inject.inject(src, [wall_type("Concrete", 30.0)])["written"])
        self.assertKept(src)

    def test_repairing_wall_heights(self):
        src = dated(self.tmp / "a.esx")
        self.assertTrue(wall_audit.repair_project(src, {"concrete": 3.0}).get("ok"))
        self.assertMoved(src)

    def test_writing_capacity_areas(self):
        src, out = dated(self.tmp / "a.esx"), self.tmp / "out.esx"
        report = capacity_profiles.apply_to(
            src, out, TEMPLATE, 20,
            floor_areas={"f1": [[{"x": 10, "y": 10}, {"x": 300, "y": 10},
                                 {"x": 300, "y": 300}]]})
        self.assertTrue(report.get("written"), report)
        self.assertMoved(out)

    def test_trimming_a_plan(self):
        src, out = dated(self.tmp / "a.esx", walls=True), self.tmp / "out.esx"
        report = esx_trimmer.trim(src, dest=out)
        self.assertEqual(1, report.trimmed_count)
        self.assertMoved(out)

    def test_a_trim_with_nothing_to_cut_keeps_the_date(self):
        src = dated(self.tmp / "a.esx", walls=True)
        once, twice = self.tmp / "once.esx", self.tmp / "twice.esx"
        esx_trimmer.trim(src, dest=once)
        before = history(once)["modifiedAt"]
        report = esx_trimmer.trim(once, dest=twice)
        self.assertEqual(0, report.trimmed_count)
        self.assertEqual(before, history(twice)["modifiedAt"])

    def test_the_whole_prep_pass(self):
        src, out = dated(self.tmp / "a.esx", walls=True), self.tmp / "out.esx"
        got = prep_pipeline.run(src, dest=out, steps=["walls"],
                                wall_types=[wall_type("Glass")])
        self.assertTrue(got.get("written"), got)
        self.assertMoved(out)


class TheCloudNameFixDoesNotMoveIt(_Tmp):
    """Taking the cloud's name brings a file into line with the cloud. Dating
    it now would make it read as newer than the copy it was just matched to."""

    def test_setting_the_name_inside_the_file(self):
        src = dated(self.tmp / "a.esx")
        out = cloud_manager._rewrite_project_json(
            src, lambda proj, doc: proj.update(name="Renamed") or True)
        self.assertTrue(out.get("ok"), out)
        self.assertKept(src)


#: The real functions from the real files, over a zip that records the order.
BROWSER = r"""
const fs = require('fs');
const [shared, labeler, walls] = process.argv.slice(1).map(p => fs.readFileSync(p, 'utf8'));
function cut(src, from) {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(from + ' moved');
  let b = a, depth = 0, seen = false;
  while (b < src.length && !(seen && depth === 0)) {
    if (src[b] === '{') { depth++; seen = true; }
    else if (src[b] === '}') depth--;
    b++;
  }
  return src.slice(a, b);
}
const WD = {};
eval(cut(shared, '  WD.stampEsxSaved = function') + ';');
function fakeZip(project) {
  const members = project === null ? {} : { 'project.json': project };
  const log = { built: null };
  return {
    members, log,
    file(name, body) {
      if (body !== undefined) { members[name] = body; return this; }
      return name in members ? { async: () => Promise.resolve(members[name]) } : null;
    },
    generateAsync() { log.built = Object.assign({}, members); return Promise.resolve('blob'); },
  };
}
const PROJECT = JSON.stringify({ project: { name: 'Fixture',
  history: { modifiedAt: '2020-01-02T03:04:05.000Z', createdBy: 'a@example.com' } } });
const dateIn = (m) => JSON.parse(m['project.json']).project.history.modifiedAt;
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheTwoBrowserSaves(unittest.TestCase):

    def run_node(self, body):
        program = BROWSER + "(async () => {" + body + "})().catch(e => {" \
            "console.error(e.stack || e); process.exit(1); });"
        r = subprocess.run(
            ["node", "-e", program,
             str(ROOT / "web" / "assets" / "js" / "wd-shared.js"),
             str(ROOT / "web" / "assets" / "js" / "ap-rename.js"),
             str(ROOT / "web" / "assets" / "js" / "walls.js")],
            capture_output=True, text=True, encoding="utf-8", timeout=NODE_TIMEOUT_S)
        if r.returncode != 0:
            raise AssertionError((r.stdout + r.stderr).strip())
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_the_shared_stamp(self):
        got = self.run_node(r"""
          const z = fakeZip(PROJECT);
          const done = await WD.stampEsxSaved(z, new Date(Date.UTC(2026, 4, 6, 7, 8, 9, 123)));
          const bare = fakeZip(null), odd = fakeZip('{"project":{}}');
          console.log(JSON.stringify({ done, date: dateIn(z.members),
            by: JSON.parse(z.members['project.json']).project.history.createdBy,
            bare: await WD.stampEsxSaved(bare), odd: await WD.stampEsxSaved(odd),
            oddText: odd.members['project.json'] }));
        """)
        self.assertEqual(got, {
            "done": True, "date": "2026-05-06T07:08:09.123Z", "by": "a@example.com",
            "bare": False, "odd": False, "oddText": '{"project":{}}'})

    def test_ap_labeler_downloads_a_file_dated_now(self):
        got = self.run_node(r"""
          const z = fakeZip(PROJECT);
          const S = { zip: z, file: { name: 'job.esx' }, rawAPs: [{ id: 'a', name: 'Old' }],
                      preview: [{ ap: { id: 'a' }, oldName: 'Old', newName: 'New' }] };
          const window = {}, btn = {};
          const $ = () => btn, toast = () => {};
          const stillSimulatedByFloor = () => [];
          const document = { createElement: () => ({ click() {}, remove() {} }),
                             body: { appendChild() {} } };
          const URL = { createObjectURL: () => 'u', revokeObjectURL() {} };
          const setTimeout = () => {};
          eval(cut(labeler, '  window.arDownload = function') + ';');
          window.arDownload();
          await new Promise(r => setImmediate(r));
          console.log(JSON.stringify({ date: dateIn(z.log.built) }));
        """)
        self.assertGreater(got["date"], OLD)

    def test_quick_walls_saves_a_file_dated_now(self):
        got = self.run_node(r"""
          const esxZip = fakeZip(PROJECT);
          const wallTypes = [], fileName = 'job.esx';
          const areaDirty = false, areaMember = null, areaDoc = null;
          const nativeSave = async () => 'saved', showToast = () => {}, revealSourceFolder = () => {};
          eval(cut(walls, 'async function saveEsx'));
          await saveEsx();
          console.log(JSON.stringify({ date: dateIn(esxZip.log.built) }));
        """)
        self.assertGreater(got["date"], OLD)


if __name__ == "__main__":
    unittest.main()
