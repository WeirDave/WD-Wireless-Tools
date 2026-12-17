"""A pair is in step because its data was read, not because its dates agree.

Two copies sharing Ekahau's project id and a saved date were listed as in
step, and their site as "all in sync", with nothing having opened either one.
The access point heights in them differed. The one control that overwrites a
selection from the cloud was also greyed out for exactly that kind of pair.

Every name below is invented.
"""
from __future__ import annotations

import io
import json
import unittest
import zipfile

from tests import cloud_vm
from tools import cloud_manager
from tools.esx_compare import compare_esx

PROJECT = {"id": "proj-uuid", "name": "Invented Kilo",
           "history": {"modifiedAt": "2026-01-01T00:00:00Z"}}


def _esx(height=2.7, status="CREATED", image=True):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("version", "2.0")
        zf.writestr("project.json", json.dumps({"project": PROJECT}))
        zf.writestr("simulatedRadios.json", json.dumps({"simulatedRadios": [
            {"id": "r-1", "antennaHeight": height, "status": status}]}))
        if image:
            zf.writestr("images.json", json.dumps({"images": [{"id": "img-1"}]}))
            zf.writestr("image-img-1", b"PNG")
    return buf.getvalue()


class _Reply:
    def __init__(self, doc):
        self.doc = doc

    def json(self):
        return self.doc


class _BatchOnly:
    """Answers the batch request and fails anything that fetches a file."""

    def __init__(self, height):
        self.asked = []
        self.batch = {
            "project": PROJECT,
            "simulatedRadios": [{"id": "r-1", "antennaHeight": height,
                                 "status": "CREATED"}],
            "images": [{"id": "img-1"}],
        }

    def get(self, path):
        self.asked.append(path)
        return _Reply(self.batch)


def _data_only(height):
    api = _BatchOnly(height)
    got = cloud_manager.EkahauAPI.download_project(api, "p-1", data_only=True)
    return api, got


class TheDataIsComparedWithoutFetchingTheFiles(unittest.TestCase):

    def test_it_is_one_request(self):
        api, got = _data_only(2.7)
        self.assertNotIn("error", got)
        self.assertEqual(1, len(api.asked), api.asked)

    def test_a_different_height_is_found(self):
        _, got = _data_only(3.4)
        result = compare_esx(_esx(2.7), got["esx"], data_only=True)
        self.assertTrue(result["designDiffers"], result)
        self.assertEqual(["antennaHeight"], result["differences"][0]["fields"])

    def test_matching_data_is_not_reported_as_differing(self):
        _, got = _data_only(2.7)
        result = compare_esx(_esx(2.7), got["esx"], data_only=True)
        self.assertFalse(result["designDiffers"], result["differences"])
        self.assertTrue(result["identical"], result)

    def test_a_record_deleted_on_one_side_only_is_a_difference(self):
        result = compare_esx(_esx(status="DELETED"), _esx(status="CREATED"))
        self.assertTrue(result["designDiffers"], result)


class TheValuesAreShownSideBySideWhenAskedFor(unittest.TestCase):

    def test_each_copys_value_is_in_its_own_column(self):
        _, got = _data_only(3.4)
        rows = compare_esx(_esx(2.7), got["esx"], data_only=True,
                           with_values=True)["sideBySide"]
        self.assertEqual(
            [{"noun": "simulatedRadios", "field": "antennaHeight",
              "localItem": "", "cloudItem": "",
              "local": "2.7", "cloud": "3.4"}], rows)

    def test_no_value_is_returned_unless_asked_for(self):
        _, got = _data_only(3.4)
        result = compare_esx(_esx(2.7), got["esx"], data_only=True)
        self.assertNotIn("sideBySide", result)
        self.assertNotIn("3.4", json.dumps(result))


@unittest.skipUnless(cloud_vm.HAVE_NODE, "node is not installed")
class TheRowWritesEachCopysValuesUnderItsOwnSide(unittest.TestCase):

    PROBE = r"""
const rows = Array.from({ length: 12 }, (_, i) => ({ noun: 'accessPoints', field: 'name',
  cloudItem: '', localItem: '', cloud: 'Cloud <' + i + '>', local: 'Local ' + i }));
const r = { kind: 'projects', status: 'synced', matchType: 'id', staleness: null,
  cloud: { id: 'a', name: 'Invented a', mtime: 2, owner: '' },
  local: { path: 'C:/w/a.esx', name: 'Invented a', mtime: 2, size: 1 } };
const key = s._compareKey('a', 'C:/w/a.esx');
s.__get('_compareResults').set(key, { designDiffers: true, summary: 'differs',
  sideBySide: rows, sideBySideTotal: 12, _pass: 1 });
out({ html: s.rowDetailHtml(r, false) });
"""

    @classmethod
    def setUpClass(cls):
        cls.html = cloud_vm.run(cls.PROBE)["html"]

    def _lanes(self, side):
        return [chunk.split('</span></span>')[0] for chunk in
                self.html.split('<span class="rd-lane %s"><span class="rd-text">' % side)[1:]]

    def test_the_cloud_value_is_under_cloud_and_the_local_under_local(self):
        cloud, local = self._lanes("cloud"), self._lanes("local")
        self.assertEqual("<b>In the cloud</b>", cloud[0])
        self.assertEqual("<b>In your local file</b>", local[0])
        self.assertEqual("access point · name: <b>Cloud &lt;3&gt;</b>", cloud[4])
        self.assertEqual("access point · name: <b>Local 3</b>", local[4])

    def test_every_difference_is_there_without_opening_a_file(self):
        self.assertIn("Local 11", self.html)
        self.assertIn("Show the other 4 differences", self.html)


COMMON = r"""
const ME = 'pat@example.invalid';
const pair = (id, over) => Object.assign({ matchType: 'id', staleness: null,
  cloud: { id, name: 'Invented ' + id, owner: ME, mtime: 2 },
  local: { path: 'C:/w/Kilo/' + id + '.esx', name: 'Invented ' + id, size: 10, mtime: 2 } }, over || {});
const list = (pairs) => ({ currentUser: ME, matched: pairs, cloudOnly: [], localOnly: [] });
const site = (pairs) => ({ cloud: { children: { matched: pairs, cloudOnly: [], localOnly: [] } } });
s.renderRows = () => {};
const asked = [];
s.pyApi = async (m, ...args) => {
  asked.push([m, ...args]);
  const differs = args[1] === 'b';
  return { designDiffers: differs, identical: !differs,
           summary: differs ? 'Real changes: simulatedRadios (1 changed).' : '' };
};
const drain = async () => { for (let i = 0; i < 20; i++) await settle(); };
"""


@unittest.skipUnless(cloud_vm.HAVE_NODE, "node is not installed")
class TheListReadsEveryPairItWouldCallInStep(unittest.TestCase):

    PROBE = COMMON + r"""
const a = pair('a'), b = pair('b'), dated = pair('c', { staleness: 'cloud_newer' });
s.__set('currentTab', 'sites');
const digest = () => text(s.siteDigestHtml(site([a, b])));
const res = { before: digest(), badgeBefore: text(s.dataBadgeHtml(a)) };
s.verifyPairData(list([a, b, dated]));
await drain();
res.asked = asked.slice();
res.after = digest();
res.badges = [a, b].map(r => text(s.dataBadgeHtml(r)));
res.outOfSync = [a, b].map(r => s.isOutOfSync(r));
res.offered = s.rowDetailHtml(Object.assign({ kind: 'projects', status: 'synced' }, b), false);
// Asked for again, the same list is read again.
asked.length = 0;
s.verifyPairData(list([a]));
await drain();
res.again = asked.length;
s.restartDataVerify();
s.verifyPairData(list([a]));
await drain();
res.afterRefresh = asked.length;
out(res);
"""

    @classmethod
    def setUpClass(cls):
        cls.r = cloud_vm.run(cls.PROBE)

    def test_an_unread_pair_does_not_claim_to_be_in_step(self):
        self.assertNotIn("all in sync", self.r["before"])
        self.assertIn("checking 2", self.r["before"])
        self.assertEqual("Checking data", self.r["badgeBefore"])

    def test_each_pair_the_dates_call_fine_is_read_for_data_only(self):
        self.assertEqual(
            [["compare_with_cloud", "C:/w/Kilo/a.esx", "a", "", 2, True, True],
             ["compare_with_cloud", "C:/w/Kilo/b.esx", "b", "", 2, True, True]],
            self.r["asked"])

    def test_a_difference_shows_on_the_row_and_the_site(self):
        self.assertEqual(["Data matches", "Data differs"], self.r["badges"])
        self.assertEqual([False, True], self.r["outOfSync"])
        self.assertIn("1 needs a decision", self.r["after"])

    def test_both_directions_are_offered_on_the_row(self):
        self.assertIn('data-fn="replaceDifferingCloudWithLocal"', self.r["offered"])
        self.assertIn('data-fn="verifyReplaceLocal"', self.r["offered"])

    def test_it_reads_again_only_when_the_list_is_asked_for_again(self):
        self.assertEqual(0, self.r["again"])
        self.assertEqual(1, self.r["afterRefresh"])


@unittest.skipUnless(cloud_vm.HAVE_NODE, "node is not installed")
class OverwriteFromCloudTakesAProvenPair(unittest.TestCase):

    PROBE = COMMON + r"""
const res = {};
const sent = [];
s.pyApi = async (m, ...args) => {
  sent.push(args);
  return args[2] === true ? { ok: true } : { error: 'local_newer' };
};
for (const [label, matchType] of [['id', 'id'], ['guessed', 'fuzzy']]) {
  const d = list([pair('k', { matchType })]);
  s.__set('currentTab', 'projects'); s.__set('data', d); s.indexRowData();
  const sel = s.__get('selected'); sel.clear(); sel.add('s-c:k');
  s.updateBulkBar();
  sent.length = 0; s.confirms.length = 0;
  const on = !s.document.getElementById('bulkVerifyBtn').classList.contains('is-disabled');
  await s.bulkVerifyNameMatches();
  await drain();
  res[label] = { on, sent: sent.slice(), asked: s.confirms.map(c => String(c.body)) };
}
out(res);
"""

    @classmethod
    def setUpClass(cls):
        cls.r = cloud_vm.run(cls.PROBE)

    def test_a_pair_sharing_ekahaus_id_can_be_overwritten(self):
        got = self.r["id"]
        self.assertTrue(got["on"])
        self.assertEqual([["k", "C:/w/Kilo/k.esx"], ["k", "C:/w/Kilo/k.esx", True]],
                         got["sent"])

    def test_it_names_the_file_and_asks_again_when_local_is_newer(self):
        asked = self.r["id"]["asked"]
        self.assertEqual(2, len(asked), asked)
        self.assertIn("k.esx", asked[0])
        self.assertIn("local file has changes", asked[1])

    def test_a_guessed_pair_is_still_refused(self):
        self.assertFalse(self.r["guessed"]["on"])
        self.assertEqual([], self.r["guessed"]["sent"])


if __name__ == "__main__":
    unittest.main()
