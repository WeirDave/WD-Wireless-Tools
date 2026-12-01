"""About names one installed version, not two.

The window says "Installed: v..." beside an Updates card that names the
installed version too. The first was written once, when the window was built on
the page, and the card was written from a fresh read of versions.json on every
check and again when an update finished. A page that stayed open across an
update therefore showed the old number on one side and the new one on the other.

The probe builds the real window, moves the version file on, and runs the real
update check and the real "update finished" screen against stubs.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

SHARED = Path(__file__).resolve().parent.parent / "web" / "assets" / "js" / "wd-shared.js"

PROBE = r"""
const src = require('fs').readFileSync(process.argv[1], 'utf8');
function cut(marker) {
  const a = src.indexOf(marker);
  if (a < 0) throw new Error('moved: ' + marker);
  let b = a, depth = 0, seen = false;
  while (b < src.length && !(seen && depth === 0)) {
    if (src[b] === '{') { depth++; seen = true; }
    else if (src[b] === '}') depth--;
    b++;
  }
  return src.slice(a, b) + ';\n';
}

var WD_ABOUT_ID = 'wdAboutModal';
var WD_RELEASES_URL = 'https://example.com/releases/latest';
var _scriptSrc = '/assets/js/wd-shared.js';
var _navigatingAway = false;
var WD = { esc: String, closeAbout() {}, applyVersions() {} };

/* The Installed element exists only if the window's own markup declares it. */
var mounted = null;
const installed = { textContent: '' };
const quiet = { addEventListener() {} };
var document = {
  createElement: () => ({ innerHTML: '', querySelector: () => quiet, addEventListener() {} }),
  body: { appendChild(el) { mounted = el; } },
  getElementById(id) {
    if (id === WD_ABOUT_ID) return mounted;
    if (mounted && mounted.innerHTML.includes('id="' + id + '"')) {
      if (id === 'wdAboutInstalled') return installed;
    }
    return null;
  },
};

let onDisk = '9.0.1', versionsAnswer = true, cache = null, card = null, errors = 0;
function fetch(url) {
  if (String(url).endsWith('versions.json')) {
    return Promise.resolve({ ok: versionsAnswer, json: () => Promise.resolve({ suite: onDisk }) });
  }
  if (url === '/api/update/status') {
    return Promise.resolve({ ok: true, json: () => Promise.resolve(
      { latest: { version: onDisk }, updateAvailable: false }) });
  }
  return Promise.reject(new Error('unexpected request ' + url));
}
const _readUpdateCache = () => cache;
const _writeUpdateCache = () => {};
const _setUpdateBusy = () => {};
const _renderUpdateError = () => { errors++; };
const _renderUpdateResult = (s) => { card = s.localVersion; };
const _maybeShowUpdatePill = () => {};
const _removeUpdatePill = () => {};
const _isAbortError = () => false;
const _cmpVer = () => 0;

var localStorage = { removeItem() {} };
var host = { querySelector: () => null }, state = {}, config = { releasesUrl: WD_RELEASES_URL };
const esc = String, escAttr = String, render = () => {}, wire = () => {};
const stepsHtml = () => '', changesHtml = () => '', fillChanges = () => {};
const installedHeadline = () => '', rememberInstalled = () => {}, doRestart = () => {};

eval(cut('  function _showInstalledVersion('));
eval(cut('  function _readInstalledVersion('));
eval(cut('  function _ensureAboutModal('));
eval(cut('  WD.checkForUpdates = function'));
eval(cut('    function renderDone('));

const settle = () => new Promise((r) => setTimeout(r, 20));

(async () => {
  const out = {};

  /* No window on this page yet: neither path may trip over its absence. */
  await WD.checkForUpdates({ force: true });
  renderDone({ ok: true, changed: true, newVersion: '9.0.1' }, 'zip');
  out.noWindowErrors = errors;

  _ensureAboutModal();
  installed.textContent = 'v9.0.1';          // as written when it was built

  onDisk = '9.0.4';
  await WD.checkForUpdates({ force: true });
  out.checked = { installed: installed.textContent, card: card, errors: errors };

  for (const [name, mode, changed] of [['updated', 'zip', true],
                                       ['pulled', 'dev_pull', true],
                                       ['alreadyCurrent', 'git', false],
                                       ['converted', 'convert', true]]) {
    installed.textContent = 'v9.0.1';
    renderDone({ ok: true, changed: changed, previousVersion: '9.0.1',
                 newVersion: '9.0.4' }, mode);
    out[name] = installed.textContent;
  }

  /* GitHub is rate-limiting, so no check is made; the file is still read. */
  installed.textContent = 'v9.0.1';
  onDisk = '9.0.5';
  cache = { error: true, kind: 'ratelimit', resetAt: Date.now() + 60000 };
  await WD.checkForUpdates({ force: true });
  await settle();
  out.rateLimited = installed.textContent;
  cache = null;

  versionsAnswer = false;
  installed.textContent = 'v9.0.5';
  await WD.checkForUpdates({ force: true });
  out.unreadable = installed.textContent;

  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
"""


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class AboutNamesOneInstalledVersion(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        run = subprocess.run(["node", "-e", PROBE, str(SHARED)], capture_output=True,
                             text=True, encoding="utf-8", timeout=60)
        if run.returncode != 0:
            raise AssertionError((run.stdout + run.stderr).strip())
        cls.seen = json.loads(run.stdout)

    def test_a_check_brings_both_halves_of_the_window_up_to_date(self):
        self.assertEqual(self.seen["checked"],
                         {"installed": "v9.0.4", "card": "9.0.4", "errors": 0})

    def test_a_finished_update_names_the_new_version_before_the_restart(self):
        for outcome in ("updated", "pulled", "alreadyCurrent", "converted"):
            with self.subTest(outcome=outcome):
                self.assertEqual(self.seen[outcome], "v9.0.4")

    def test_a_rate_limited_check_still_reads_the_installed_version(self):
        self.assertEqual(self.seen["rateLimited"], "v9.0.5")

    def test_an_unreadable_version_file_leaves_the_line_alone(self):
        self.assertEqual(self.seen["unreadable"], "v9.0.5")

    def test_a_page_without_the_window_is_unaffected(self):
        self.assertEqual(self.seen["noWindowErrors"], 0)


if __name__ == "__main__":
    unittest.main()
