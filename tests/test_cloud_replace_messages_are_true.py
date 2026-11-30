"""Two things Cloud Manager said about a replace that were not so.

After a successful replace it compared the local file with the project it had
just deleted, and ended the job on "Could not confirm the result". And a newer
local file paired with somebody else's project was reported as a guessed
pairing, with "Confirm this pair" as the remedy, which changes nothing.

The real functions, run in Node. Every project and path is invented.
"""
from __future__ import annotations

import shutil
import unittest

from tests.test_cloud_same_date_differences_can_be_replaced import node

FOLLOW_UP = r"""
  eval(fn('_enqueuePushLocalOverCloud').replace('function _enqueuePushLocalOverCloud',
                                                'function realPush'));
  const seen = [];
  globalThis._setRowBusy = (id, path, what) => seen.push(what ? 'busy' : 'cleared');
  globalThis._clearStaleness = () => {};
  globalThis._scheduleOpRefresh = () => {};
  globalThis.settlePair = async (id) => { seen.push('compared ' + id); };
  globalThis.pyApi = async () => RESULT;
  globalThis.opEnqueue = (op) => ({ promise: Promise.resolve().then(() => op.run('op-1')) });
  const handle = realPush('cloud-1', PATH, 'Example Hall', 'Example Hall');
  await handle.promise.catch(() => {});
  await new Promise(r => setImmediate(r));
  console.log(JSON.stringify(seen));
"""

#: One newer local file on somebody else's project, one on a guessed pairing.
TWO_REFUSED = r"""
  const theirs = serverPair({ staleness: 'local_newer', comparison: null },
                            { owner: 'other@example.com' });
  theirs.local = Object.assign({}, theirs.local, { name: 'Owned Elsewhere' });
  const guessed = serverPair({ staleness: 'local_newer', comparison: null,
                               matchType: 'fuzzy' }, { id: 'cloud-2' });
  guessed.local = { path: 'C:/Projects/B/Guessed.esx', name: 'Guessed', mtime: 5000 };
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class AfterAReplace(unittest.TestCase):

    def test_the_deleted_project_is_not_compared_against(self):
        got = node("const RESULT = { ok: true, deletedOld: true, newId: 'cloud-9' };"
                   + FOLLOW_UP)
        self.assertEqual([x for x in got if x.startswith("compared")], [])
        self.assertEqual(got[-1], "cleared")

    def test_when_the_old_project_is_still_there_it_is_checked(self):
        got = node("const RESULT = { ok: true, deletedOld: false };" + FOLLOW_UP)
        self.assertIn("compared cloud-1", got)


def paragraphs(body: str):
    return [p for p in body.split("<p ") if "not sent up" in p or "cannot move" in p]


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class ARefusedUploadSaysWhy(unittest.TestCase):

    def assertEachHasItsReason(self, body):
        found = paragraphs(body)
        theirs = [p for p in found if "Owned Elsewhere" in p]
        guessed = [p for p in found if "Guessed" in p]
        self.assertEqual((1, 1), (len(theirs), len(guessed)), found)
        self.assertIn("belongs to somebody else", theirs[0])
        self.assertNotIn("Confirm this pair", theirs[0])
        self.assertIn("Confirm this pair", guessed[0])

    def test_in_the_bulk_confirm(self):
        got = node(TWO_REFUSED + r"""
          const fine = serverPair({ staleness: 'local_newer', comparison: null },
                                  { id: 'cloud-3' });
          fine.local = { path: 'C:/Projects/C/Fine.esx', name: 'Fine', mtime: 6000 };
          data = { currentUser: 'me@example.com', cloudOnly: [], localOnly: [],
                   matched: [theirs, guessed, fine] };
          indexRowData();
          selected = new Set(['p:cloud-1', 'p:cloud-2', 'p:cloud-3']);
          answer = false;
          await bulkSync('to-cloud');
          console.log(JSON.stringify(confirmBody));
        """)
        self.assertEachHasItsReason(got)

    def test_in_sync_everything(self):
        got = node(TWO_REFUSED + r"""
          const fine = serverPair({ staleness: 'local_newer', comparison: null },
                                  { id: 'cloud-3' });
          fine.local = { path: 'C:/Projects/C/Fine.esx', name: 'Fine', mtime: 6000 };
          data = { currentUser: 'me@example.com', summary: {}, cloudOnly: [], localOnly: [],
                   matched: [theirs, guessed, fine] };
          eval(fn('syncEverything') + fn('_syncPushRowsHtml') + fn('_syncRowsHtml') + fn('_syncPickUpdate') + fn('_syncPickBoxes'));
          globalThis.document = { querySelectorAll: () => [], getElementById: () => null };
          answer = false;
          await syncEverything();
          console.log(JSON.stringify(confirmBody));
        """)
        self.assertEachHasItsReason(got)

    def test_only_somebody_elses_is_not_reported_as_waiting_or_as_a_match(self):
        got = node(TWO_REFUSED + r"""
          data = { currentUser: 'me@example.com', summary: {}, cloudOnly: [], localOnly: [],
                   matched: [theirs] };
          eval(fn('syncEverything'));
          await syncEverything();
          console.log(JSON.stringify(calls));
        """)
        self.assertEqual(len(got), 1, got)
        self.assertIn("somebody else owns", got[0][1])
        self.assertNotIn("Confirm", got[0][1])


if __name__ == "__main__":
    unittest.main()
