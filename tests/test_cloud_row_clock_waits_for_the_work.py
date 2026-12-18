"""The row's "taking longer than expected" clock and a large project.

Replacing a large project uploads the file and then waits for Ekahau to
process it, which takes minutes by design. The row's 30 second clock fired
over that work anyway, announcing a problem while the Working panel beside it
showed progress.

The clock is for a row with nothing behind it. While an operation that marks
the row is queued, or is running and still reporting, it re-arms and says
nothing; it speaks only when a running operation has gone quiet for five
minutes. Run here in Node against the real `_setRowBusy`, with a fake clock.
Every name is invented.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLOUD_JS = ROOT / "web" / "assets" / "js" / "cloud.js"

PROGRAM = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
function cut(start) {
  const a = src.indexOf(start);
  if (a < 0) throw new Error('moved: ' + start);
  let b = a, depth = 0, seen = false;
  while (b < src.length && !(seen && depth === 0)) {
    if (src[b] === '{') { depth++; seen = true; }
    else if (src[b] === '}') depth--;
    b++;
  }
  return src.slice(a, b);
}
const mode = process.argv[2];

// A clock the probe owns: nothing fires until it says so.
let now = 1000000;
const timers = [];
globalThis.Date = { now: () => now };
globalThis.setTimeout = (fn, ms) => { const t = { fn, at: now + ms }; timers.push(t); return t; };
globalThis.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
function advance(ms) {
  const end = now + ms;
  for (;;) {
    timers.sort((x, y) => x.at - y.at);
    if (!timers.length || timers[0].at > end) break;
    const t = timers.shift();
    now = t.at;
    t.fn();
  }
  now = end;
}

const toasts = [];
globalThis.toast = (m, k) => toasts.push([k, m]);
globalThis.renderRows = () => {};

const _ops = new Map();
const _opOrder = [];
eval([
  'const _rowBusy = new Map();',
  cut('function _compareKey'),
  cut('function _rowKey'),
  'const ROW_BUSY_CEILING_MS = 30000; const ROW_BUSY_OP_SILENCE_MS = 300000;',
  'const _rowBusyTimers = new Map();',
  cut('function _setRowBusy'),
  'globalThis.__t = { _setRowBusy, _rowKey, busy: () => [..._rowBusy.keys()] };',
].join('\n'));

const key = __t._rowKey('c-1', 'C:/invented/one.esx');
function addOp(status) {
  const op = { id: 'op-1', status, busyKey: key, startedAt: now, lastSignalAt: now };
  _ops.set(op.id, op); _opOrder.push(op.id);
  return op;
}
const LABEL = 'Uploading your local copy and replacing the cloud project…';
__t._setRowBusy('c-1', 'C:/invented/one.esx', LABEL);

if (mode === 'no-operation') {
  advance(31000);
} else if (mode === 'reporting-operation') {
  const op = addOp('running');
  // Ten minutes, with the backend reporting something every minute.
  for (let i = 0; i < 10; i++) { advance(60000); op.lastSignalAt = now; }
} else if (mode === 'queued-operation') {
  addOp('queued');
  advance(240000);
} else if (mode === 'silent-operation') {
  addOp('running');
  advance(400000);
}
console.log(JSON.stringify({ toasts, stillMarked: __t.busy().length }));
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class TheRowClockWaitsForTheWorkTests(unittest.TestCase):

    def run_mode(self, mode):
        r = subprocess.run(["node", "-e", PROGRAM, str(CLOUD_JS), mode],
                           capture_output=True, encoding="utf-8", timeout=60)
        if r.returncode != 0:
            raise AssertionError((r.stdout + r.stderr).strip())
        return json.loads(r.stdout.strip().splitlines()[-1])

    def test_a_row_nothing_is_working_on_still_gives_up_at_thirty_seconds(self):
        out = self.run_mode("no-operation")
        self.assertEqual(1, len(out["toasts"]), out)
        self.assertEqual(0, out["stillMarked"])

    def test_a_running_operation_that_keeps_reporting_is_never_called_slow(self):
        out = self.run_mode("reporting-operation")
        self.assertEqual([], out["toasts"], out)
        self.assertEqual(1, out["stillMarked"])

    def test_an_operation_waiting_its_turn_is_not_called_slow(self):
        out = self.run_mode("queued-operation")
        self.assertEqual([], out["toasts"], out)
        self.assertEqual(1, out["stillMarked"])

    def test_an_operation_that_went_quiet_is_reported_after_five_minutes(self):
        out = self.run_mode("silent-operation")
        self.assertEqual(1, len(out["toasts"]), out)
        self.assertIn("5 minutes", out["toasts"][0][1])
        self.assertEqual(0, out["stillMarked"])


if __name__ == "__main__":
    unittest.main()
