"""The compact Configure layout is off until chosen, and folds nothing away.

The Configure step shows every option of a report every time, though almost
all of them are set once and then left alone: the audience fixes the options,
and what changes between projects is how a large floor is cut into sections.
The compact layout is a second way to draw the same step:

* a report with **no saved defaults** is being set up, so its full editor is
  open and a button saves it as the setup;
* a report **with** saved defaults shows the layout controls and one line of
  what is on, and the other options are folded;
* "Edit options…" unfolds them.

It is a switch, off by default, so the layout in use does not change under
anyone who has not asked. What could go wrong:

* the switch is on by default, or the classic markup changes with it off;
* the folded options are *removed* rather than hidden, so "Chosen for this
  report" empties and a report built from the page differs from the one the
  options describe;
* "Save this as my setup" folds the options away over a save that failed, or
  never writes anything for someone who changed nothing;
* the layout controls are folded away with everything else, which is the one
  thing that has to stay in reach.

Each test loads the real ``report.js`` against the stub DOM of
``test_report_prints_what_the_design_holds``, renders the real markup and runs
the handler the markup declares.
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

from tests.test_report_prints_what_the_design_holds import ReportCase

sys.path.insert(0, str(Path(__file__).resolve().parent))
from delegated import DELEGATED_JS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "web" / "report.html"

# Reports with a layout group (sections and the grid), and one without.
WITH_LAYOUT = ['placement', 'location']
SETUP = DELEGATED_JS + "const PAGE = fs.readFileSync(" + json.dumps(str(PAGE)) + ", 'utf8');\n" + r"""
const REPORTS = E('REPORTS');
// A stub server that records what is saved and echoes it back the way the
// real one does, so the page's own bookkeeping sees a saved default.
let saved = null, failSave = false;
WD.api = async (path, body) => {
  if (failSave) return { ok: false, error: 'disk full' };
  if (path === 'settings/update') {
    saved = body.patch.report.report_defaults;
    return { ok: true, settings: { report: { report_defaults: saved } } };
  }
  return { ok: false };
};
function draw(id, defaults, compact) {
  localStorage.removeItem('wd-report-compact');
  if (compact) localStorage.setItem('wd-report-compact', '1');
  E('(function (id, d) { currentReportId = id; optsSeededFor = id; currentOpts = {};'
    + ' savedReportDefaults = d; settingsAvailable = true; compactOpenFor = null; })')(id, defaults);
  E('renderReportOpts()');
  return els.reportOptsSlot.innerHTML;
}
function rowIds(html) {
  return (html.match(/data-opt-row="[^"]*"/g) || []).map(s => s.slice(14, -1));
}
"""


class OffUntilChosen(ReportCase):

    def test_the_switch_is_off_by_default_and_the_markup_has_no_fold(self):
        self.run_block(SETUP + r"""
          open();
          localStorage.removeItem('wd-report-compact');
          ['placement', 'location', 'aim'].forEach(id => {
            const html = draw(id, { [id]: { summary: true } }, false);
            check(id + ': no compact bar', html.indexOf('rep-compact') < 0);
            check(id + ': no fold', html.indexOf('compactFold') < 0);
          });
        """)

    def test_the_page_declares_the_switch_and_it_flips_the_flag(self):
        self.run_block(SETUP + r"""
          open();
          const hit = delegated(PAGE, 'toggleCompactConfigure');
          check('the page declares toggleCompactConfigure', hit !== null);
          localStorage.removeItem('wd-report-compact');
          E('(function () { currentReportId = "placement"; optsSeededFor = "placement";'
            + ' savedReportDefaults = {}; compactOpenFor = null; })')();
          window[hit.fn].apply(null, hit.args);
          eq('on', localStorage.getItem('wd-report-compact'), '1');
          eq('the button says how to go back', els.compactToggle.textContent, 'Back to the full layout');
          window[hit.fn].apply(null, hit.args);
          eq('off', localStorage.getItem('wd-report-compact'), '0');
          eq('and how to try it', els.compactToggle.textContent, 'Try the compact layout');
        """)


class AReportBeingSetUp(ReportCase):

    def test_an_unsaved_report_opens_the_full_editor_with_a_save_button(self):
        self.run_block(SETUP + r"""
          open();
          ['placement', 'location', 'aim'].forEach(id => {
            const html = draw(id, {}, true);
            check(id + ': says it is being set up', html.indexOf('Set this report up once') >= 0);
            check(id + ': the fold is open', !/id="compactFold" hidden/.test(html));
            const hit = delegated(html, 'saveCompactSetup');
            check(id + ': the save button is declared', hit !== null);
            eq(id + ': every option is on screen', rowIds(html).sort(),
               REPORTS[id].sidebar.map(o => o.id)
                 .filter(i => ['clientName','confidential','preparedBy','projectRef','revision'].indexOf(i) < 0).sort());
          });
        """)

    def test_saving_writes_the_options_even_when_nothing_was_changed_and_folds(self):
        self.run_block(SETUP + r"""
          open();
          const html = draw('location', {}, true);
          const hit = delegated(html, 'saveCompactSetup');
          saved = null;
          window[hit.fn].apply(null, hit.args);
          await new Promise(r => setTimeout(r, 20));
          check('a save was sent', saved !== null);
          check('it holds this report\'s options', saved && typeof saved.location === 'object');
          check('the options include a real value', saved && 'specs' in saved.location);
          const after = els.reportOptsSlot.innerHTML;
          check('folded now', /id="compactFold" hidden/.test(after));
          check('the edit button is offered', delegated(after, 'toggleCompactEdit') !== null);
        """)

    def test_a_failed_save_leaves_the_editor_open(self):
        self.run_block(SETUP + r"""
          open();
          const html = draw('location', {}, true);
          const hit = delegated(html, 'saveCompactSetup');
          const toasts = [];
          E('(function (t) { showToast = function (m, kind) { t.push(kind); }; })')(toasts);
          failSave = true;
          window[hit.fn].apply(null, hit.args);
          await new Promise(r => setTimeout(r, 20));
          failSave = false;
          // Said out loud: a save that did nothing and said nothing would
          // look like a button that does not work.
          eq('an error was shown', toasts, ['error']);
          const after = els.reportOptsSlot.innerHTML;
          check('still the setup view', after.indexOf('Set this report up once') >= 0);
          check('still open', !/id="compactFold" hidden/.test(after));
        """)


class ASetUpReportIsBrief(ReportCase):

    def test_options_are_folded_but_every_row_is_still_in_the_page(self):
        self.run_block(SETUP + r"""
          open();
          ['placement', 'location', 'aim', 'summary', 'interference'].forEach(id => {
            const html = draw(id, { [id]: {} }, true);
            check(id + ': folded', /id="compactFold" hidden/.test(html));
            check(id + ': no setup banner', html.indexOf('Set this report up once') < 0);
            const classic = draw(id, { [id]: {} }, false);
            eq(id + ': the same rows as the full layout, none dropped',
               rowIds(html).sort(), rowIds(classic).sort());
          });
        """)

    def test_the_layout_controls_stay_outside_the_fold(self):
        self.run_block(SETUP + r"""
          open();
          WITH_LAYOUT.forEach(id => {
            const html = draw(id, { [id]: {} }, true);
            const fold = html.indexOf('id="compactFold"');
            check(id + ': has a fold', fold > 0);
            const before = html.slice(0, fold);
            ['segmented', 'segGranularity', '_gridConfig'].forEach(o => {
              check(id + ': ' + o + ' is above the fold', before.indexOf('data-opt-row="' + o + '"') >= 0);
              check(id + ': ' + o + ' is not also inside it',
                    html.slice(fold).indexOf('data-opt-row="' + o + '"') < 0);
            });
            check(id + ': the grid button reaches its handler',
                  delegated(before, 'openGridConfig') !== null);
          });
        """.replace('WITH_LAYOUT', json.dumps(WITH_LAYOUT)))

    def test_the_one_line_says_what_is_on_and_shows_all_of_it(self):
        self.run_block(SETUP + r"""
          open();
          draw('location', { location: {} }, true);
          // The stub DOM holds no live nodes, so give the summary the rows a
          // browser would: a long label, a ticked box, an unticked one, and a
          // dropdown. The line has to carry every one that is on, in full.
          const long = 'Add the column grid reference to each label on the floor plan sheets';
          const rowOf = (label, cb, sel) => ({
            querySelector(q) {
              if (q === '.rep-check-label') return { textContent: label };
              if (q === 'input[type="checkbox"][data-opt-id]') return cb || null;
              if (q === 'select[data-opt-id]') return sel || null;
              return null;
            } });
          const rows = [
            rowOf('Cover page notes', { checked: true, disabled: false }),
            rowOf('Not ticked', { checked: false, disabled: false }),
            rowOf(long, { checked: true, disabled: false }),
            rowOf('Measurement units', null, { selectedIndex: 0,
              options: [{ textContent: 'Feet \u2014 the default' }] }),
          ];
          document.querySelectorAll = sel => sel.indexOf('data-opt-row') >= 0 ? rows : [];
          const brief = mkEl('span');
          els.compactBrief = brief;
          E('renderOptsOnSummary()');
          const listed = (els.optsOnSummary.innerHTML.match(/<li>([^<]*)<\/li>/g) || [])
            .map(li => li.replace(/<\/?li>/g, ''));
          eq('the chosen list', listed, ['Cover page notes', long, 'Measurement units: Feet']);
          // The same items, whole: nothing cut off, no ellipsis standing in
          // for the rest.
          eq('every chosen item is in the line', brief.textContent, listed.join(' \u00b7 '));
          check('the long label is whole', brief.textContent.indexOf(long) >= 0);
          check('no ellipsis', brief.textContent.indexOf('\u2026') < 0 && brief.textContent.indexOf('...') < 0);
          check('no tooltip standing in for the text', !('title' in brief.attrs));
        """)

    def test_edit_options_unfolds_and_done_folds_again(self):
        self.run_block(SETUP + r"""
          open();
          const html = draw('location', { location: {} }, true);
          const edit = delegated(html, 'toggleCompactEdit');
          check('declared', edit !== null);
          window[edit.fn].apply(null, edit.args);
          let now = els.reportOptsSlot.innerHTML;
          check('open', !/id="compactFold" hidden/.test(now));
          check('aria says expanded', /aria-expanded="true"/.test(now));
          check('the reset link is back with the options', now.indexOf('rep-remembered-opts') >= 0);
          window[edit.fn].apply(null, edit.args);
          now = els.reportOptsSlot.innerHTML;
          check('folded again', /id="compactFold" hidden/.test(now));
          check('no reset link while folded', now.indexOf('rep-remembered-opts') < 0);
        """)

    def test_another_report_does_not_inherit_an_open_fold(self):
        self.run_block(SETUP + r"""
          open();
          const html = draw('location', { location: {}, aim: {} }, true);
          const edit = delegated(html, 'toggleCompactEdit');
          window[edit.fn].apply(null, edit.args);
          E('(function () { currentReportId = "aim"; optsSeededFor = "aim"; currentOpts = {}; })')();
          E('renderReportOpts()');
          check('aim is folded', /id="compactFold" hidden/.test(els.reportOptsSlot.innerHTML));
        """)


class TheNewViewStateIsRegistered(unittest.TestCase):

    def test_the_key_is_ui_state_in_the_registry(self):
        reg = json.loads((ROOT / "web" / "assets" / "settings-registry.json").read_text(encoding="utf-8"))
        keys = {k["key"]: k["category"] for k in reg["browser_only"]["keys"]}
        self.assertEqual(keys.get("wd-report-compact"), "ui-state")


if __name__ == "__main__":
    unittest.main()
