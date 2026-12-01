"""Which browsers print every sheet the same way round: Firefox 158 to 160.

Runs the real rule against user agent strings. What a given Firefox actually
does is measured in `test_firefox_sheets_follow_the_dialog.py`.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

REPORT_JS = Path(__file__).resolve().parent.parent / "web" / "assets" / "js" / "report.js"

PROBE = r"""
const src = require('fs').readFileSync(process.argv[1], 'utf8');
const a = src.indexOf('  function sheetsFollowTheDialog() {');
if (a < 0) throw new Error('sheetsFollowTheDialog moved');
let b = a, depth = 0, seen = false;
while (b < src.length && !(seen && depth === 0)) {
  if (src[b] === '{') { depth++; seen = true; }
  else if (src[b] === '}') depth--;
  b++;
}
const out = JSON.parse(process.argv[2]).map(ua => {
  const window = {}, navigator = { userAgent: ua };
  eval(src.slice(a, b));
  return sheetsFollowTheDialog();
});
console.log(JSON.stringify(out));
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class OnlyTheAffectedVersions(unittest.TestCase):

    def test_the_range_is_closed_at_both_ends(self):
        agents = ["Mozilla/5.0 Gecko/20100101 Firefox/%d.0" % v
                  for v in (157, 158, 159, 160, 161, 175)]
        agents.append("Mozilla/5.0 AppleWebKit/537.36 Chrome/160.0 Safari/537.36")
        r = subprocess.run(["node", "-e", PROBE, str(REPORT_JS), json.dumps(agents)],
                           capture_output=True, text=True, encoding="utf-8",
                           timeout=120)
        self.assertEqual(0, r.returncode, r.stdout + r.stderr)
        self.assertEqual([False, True, True, True, False, False, False],
                         json.loads(r.stdout))


if __name__ == "__main__":
    unittest.main()
