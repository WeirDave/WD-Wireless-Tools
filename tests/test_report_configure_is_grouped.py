"""The Configure step groups every option, loses none, and its controls work.

The Configure step was one long page: the report's description open, every
floor and AP listed, and then every option with its explanation printed under
it, in the order the report happened to list them. Measured at 1440 x 900 on
an invented 70-AP, two-floor project, it ran 2.1 to 3.7 screens, the first
option sat 1,000 to 1,900 pixels down, and up to 480 words of explanation
were on screen at once.

It is now grouped under headings, with the floors and APs behind a one-line
summary and the explanations in a side panel. What could go wrong with that
is mostly invisible:

* an option that matches no heading would fall into "Other options", which
  is a heading nobody chose;
* an option left out of both the grouped card and the Cover & footer card
  would simply be gone - nothing renders an error for a control that is not
  there;
* a setup button ("Heat map images", "Set up column grid…") separated from
  the option it serves;
* a declared handler that is misnamed or takes the wrong argument - the
  explanation panel, the scope line's "Change…" and "Show every
  explanation" are all new.

Each test loads the real ``report.js`` against the stub DOM of
``test_report_prints_what_the_design_holds``, renders the real markup, and
calls a control's handler the way the markup declares it. The layout itself
is measured in ``test_report_configure_layout_browser.py``.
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

ALL = ['placement', 'summary', 'interference', 'bom', 'aim', 'design', 'audit',
       'coverage', 'location']

# Read by node from disk: the page is too long to pass on a command line.
SETUP = DELEGATED_JS + "const PAGE = fs.readFileSync(" + json.dumps(str(PAGE)) + ", 'utf8');\n" + r"""
const ALL = """ + json.dumps(ALL) + r""";
const REPORTS = E('REPORTS');
function draw(id) {
  E('(function (id) { currentReportId = id; optsSeededFor = id; currentOpts = {}; })')(id);
  E('renderReportOpts()');
  return { opts: els.reportOptsSlot.innerHTML, details: els.reportDetailsSlot.innerHTML };
}
// Every `data-opt-row="..."` in a piece of markup.
function rowIds(html) {
  return (html.match(/data-opt-row="[^"]*"/g) || []).map(s => s.slice(14, -1));
}
"""


class EveryOptionIsUnderAHeadingAndNoneIsLost(ReportCase):

    def test_no_option_falls_under_other_options(self):
        self.run_block(SETUP + r"""
          open();
          ALL.forEach(id => {
            E('groupedReportOptions')(REPORTS[id]).forEach(g => {
              check(id + ': ' + g.options.map(o => o.id).join(', ')
                    + ' fell under "Other options"', g.key !== 'other');
            });
          });
        """)

    def test_every_option_of_every_report_is_rendered_exactly_once(self):
        self.run_block(SETUP + r"""
          open();
          ALL.forEach(id => {
            const html = draw(id);
            const shown = rowIds(html.opts).concat(rowIds(html.details)).sort();
            const want = REPORTS[id].sidebar.map(o => o.id).sort();
            eq(id + ': the options on screen', shown, want);
          });
        """)

    def test_the_cover_and_footer_card_holds_the_cover_fields_and_the_footer(self):
        self.run_block(SETUP + r"""
          open();
          ALL.forEach(id => {
            const html = draw(id);
            eq(id + ': in Cover & footer', rowIds(html.details).sort(),
               ['clientName', 'confidential', 'preparedBy', 'projectRef', 'revision']);
            check(id + ': the cover page switch', html.details.indexOf('id="optCover"') >= 0);
            check(id + ': the cover image button',
                  delegated(html.details, 'openReportSettings') !== null);
          });
        """)

    def test_headings_come_in_one_order_on_every_report(self):
        self.run_block(SETUP + r"""
          open();
          const order = E('OPTION_GROUPS').map(g => g.key);
          ALL.forEach(id => {
            const keys = (draw(id).opts.match(/data-group="[^"]*"/g) || []).map(s => s.slice(12, -1));
            check(id + ': no headings', keys.length > 0);
            const idx = keys.map(k => order.indexOf(k));
            eq(id + ': headings in order', idx, idx.slice().sort((a, b) => a - b));
          });
        """)


class ASetupButtonStaysWithItsOption(ReportCase):

    def test_each_setup_button_is_in_one_block_with_the_option_before_it(self):
        self.run_block(SETUP + r"""
          open();
          let seen = 0;
          ALL.forEach(id => {
            const sb = REPORTS[id].sidebar;
            const html = draw(id).opts;
            sb.forEach((o, i) => {
              if (!/-button$/.test(o.type || '') || i === 0) return;
              seen++;
              const prev = sb[i - 1].id;
              // The block opens on the option's own row...
              const opens = new RegExp('<div class="rep-opt-pair"><(?:div|label) [^>]*data-opt-row="'
                                       + prev + '"');
              const m = opens.exec(html);
              const at = m ? m.index : -1;
              // ...and the button's row comes before the next block or heading.
              const from = m ? at + m[0].length : -1;
              const btn = from < 0 ? -1 : html.indexOf('data-opt-row="' + o.id + '"', from);
              const rest = html.slice(from, btn);
              check(id + ': ' + o.id + ' is not in one block with ' + prev,
                    at >= 0 && btn > from && rest.indexOf('rep-opt-pair') < 0
                    && rest.indexOf('</section>') < 0 && rest.indexOf('data-opt-row=') < 0);
            });
          });
          // Every report has "Heat map images" after "Heat map pages"; the
          // column grid's button is inside its option's own row.
          check('setup buttons checked: ' + seen, seen >= ALL.length);
        """)


class TheExplanationPanelIsReachedFromEveryRow(ReportCase):

    def test_focus_and_pointer_on_a_row_call_explainOpt_with_the_row(self):
        self.run_block(SETUP + r"""
          open();
          ALL.forEach(id => {
            const html = draw(id);
            const tags = (html.opts + html.details).match(/<(?:div|label)[^>]*data-opt-row="[^"]*"[^>]*>/g) || [];
            check(id + ': no option rows', tags.length > 0);
            tags.forEach(tag => {
              const what = id + ': ' + tag.slice(0, 80);
              check(what + ' - no focus action', /data-action-focus="call"/.test(tag));
              check(what + ' - no pointer action', /data-action-mouseenter="call"/.test(tag));
              check(what + ' - not explainOpt', /data-fn="explainOpt"/.test(tag));
              check(what + ' - row not passed', /data-arg-this="1"/.test(tag));
            });
          });
        """)

    def test_explainOpt_writes_the_rows_label_and_explanation_escaped(self):
        self.run_block(SETUP + r"""
          open();
          const row = {
            getAttribute: k => k === 'data-opt-row' ? 'heatmaps' : null,
            querySelector: s => s === '.rep-check-label' ? { textContent: 'Heat map <pages>' } : null,
            querySelectorAll: s => s === '.rep-check-desc'
              ? [{ textContent: ' Prints a heat map & more. ' }, { textContent: '' }] : [],
          };
          const hit = delegated(draw('placement').opts, 'explainOpt');
          check('a row declares explainOpt', hit !== null);
          window[hit.fn](row);
          const out = els.optHelp.innerHTML;
          check('the label: ' + out, out.indexOf('Heat map &lt;pages&gt;') >= 0);
          check('the explanation: ' + out, out.indexOf('<p class="rep-opt-help-text">Prints a heat map &amp; more.</p>') >= 0);
          eq('an empty explanation is not a paragraph', (out.match(/<p /g) || []).length, 1);
          eq('which option', els.optHelp.attrs['data-for'], 'heatmaps');
        """)

    def test_a_cover_field_with_no_explanation_says_where_it_prints(self):
        self.run_block(SETUP + r"""
          open();
          window.explainOpt({
            getAttribute: () => 'clientName',
            querySelector: () => ({ textContent: 'Client / company' }),
            querySelectorAll: () => [],
          });
          check(els.optHelp.innerHTML, /Printed on the cover/.test(els.optHelp.innerHTML));
        """)


class TheScopeLineAndTheExplanationSwitchWork(ReportCase):

    def test_change_opens_the_floor_and_ap_lists_and_done_closes_them(self):
        self.run_block(SETUP + r"""
          open();
          draw('placement');
          const hit = delegated(PAGE, 'toggleScope');
          check('the page declares toggleScope', hit !== null);
          eq('closed to start', els.scopeBody.hidden, true);
          window[hit.fn].apply(null, hit.args);
          eq('open', els.scopeBody.hidden, false);
          eq('the button says so', els.scopeToggle.textContent, 'Done');
          eq('remembered for this browser', localStorage.getItem('wd-report-scope-open'), '1');
          window[hit.fn].apply(null, hit.args);
          eq('closed again', els.scopeBody.hidden, true);
          eq('the button', els.scopeToggle.textContent, 'Change…');
          eq('aria', els.scopeToggle.attrs['aria-expanded'], 'false');
        """)

    def test_show_every_explanation_passes_its_tick_and_is_remembered(self):
        self.run_block(SETUP + r"""
          open();
          const tag = (PAGE.match(/<input[^>]*data-fn="setExplainAll"[^>]*>/) || [])[0];
          check('the page declares setExplainAll on a checkbox', !!tag && /type="checkbox"/.test(tag));
          check('it passes the tick, not "on"', /data-arg-checked="1"/.test(tag));
          check('on change', /data-action-change="call"/.test(tag));
          const toggled = [];
          document.getElementById('stageConfigure').classList = { toggle: (c, on) => toggled.push([c, on]) };
          window.setExplainAll(true);
          eq('remembered', localStorage.getItem('wd-report-explain'), '1');
          eq('the switch', els.explainAll.checked, true);
          eq('the stage class', toggled.pop(), ['rep-opts-explained', true]);
          window.setExplainAll(false);
          eq('off', toggled.pop(), ['rep-opts-explained', false]);
          // A redraw of the options keeps what was chosen.
          window.setExplainAll(true);
          draw('aim');
          eq('kept across a redraw', toggled.pop(), ['rep-opts-explained', true]);
        """)


class TheScopeLineTellsTheWholeTruth(ReportCase):

    def test_all_aps_then_one_unticked_then_some_left_out_by_type(self):
        self.run_block(SETUP + r"""
          open();
          draw('placement');
          E('(function () { currentOpts = { inclOmni: true, inclDirectional: true }; apDisabled = new Set(); floorOff = new Set(); })')();
          E('refreshScopeSummary()');
          const line = () => els.scopeSummary.innerHTML;
          check('all: ' + line(), line().indexOf('<b>All 11 APs</b> on <b>Ground Sample, Upper Sample</b>') >= 0);
          eq('shown', els.scopeCard.hidden, false);
          E('apDisabled.add("ap1")');
          E('refreshScopeSummary()');
          check('one unticked: ' + line(), line().indexOf('<b>10 of 11 APs</b>') >= 0);
          E('(function () { apDisabled = new Set(); currentOpts.inclOmni = false; })')();
          E('refreshScopeSummary()');
          check('omni left out: ' + line(), line().indexOf('<b>All 3 APs</b>') >= 0
                && line().indexOf('8 left out by the AP type options') >= 0);
          E('(function () { currentOpts.inclDirectional = false; })')();
          E('refreshScopeSummary()');
          check('none left: ' + line(), line().indexOf('<b>No APs</b>') >= 0
                && line().indexOf('11 left out by the AP type options') >= 0);
          E('(function () { currentOpts.inclDirectional = true; currentOpts.inclOmni = true; floorOff = new Set(["fB"]); })')();
          E('refreshScopeSummary()');
          check('one floor: ' + line(), line().indexOf('<b>All 6 APs</b> on <b>Ground Sample</b>') >= 0);
        """)

    def test_unticking_an_ap_in_the_list_updates_the_line(self):
        self.run_block(SETUP + r"""
          open();
          draw('placement');
          E('(function () { currentOpts = { inclOmni: true, inclDirectional: true }; apDisabled = new Set(); floorOff = new Set(); })')();
          E('renderApFilter()');
          const hit = delegated(els.apFilterList.innerHTML, 'toggleAp');
          check('an AP row declares toggleAp', hit !== null);
          const box = { checked: false, getAttribute: k => k === 'data-ap-id' ? 'ap5' : null };
          window[hit.fn](box);
          check(els.scopeSummary.innerHTML, els.scopeSummary.innerHTML.indexOf('10 of 11 APs') >= 0);
        """)

    def test_a_report_with_no_ap_list_names_its_floors_and_one_with_neither_hides_the_line(self):
        self.run_block(SETUP + r"""
          open();
          ALL.forEach(id => {
            const r = REPORTS[id];
            E('(function () { floorOff = new Set(); apDisabled = new Set(); })')();
            draw(id);
            const floors = E('floorScopeApplies')(r);
            if (!floors && r.noApFilter) {
              eq(id + ': nothing to choose, no line', els.scopeCard.hidden, true);
            } else if (r.noApFilter) {
              eq(id + ': floors only', els.scopeSummary.innerHTML, '<b>Ground Sample, Upper Sample</b>');
            } else {
              check(id + ': ' + els.scopeSummary.innerHTML, /APs<\/b>/.test(els.scopeSummary.innerHTML));
            }
          });
        """)


class TheNewViewStateIsRegistered(unittest.TestCase):
    """Two localStorage keys are new; the registry is where a browser-only key
    is declared, so a second store cannot appear by habit."""

    def test_both_keys_are_ui_state_in_the_registry(self):
        reg = json.loads((ROOT / "web" / "assets" / "settings-registry.json").read_text(encoding="utf-8"))
        keys = {k["key"]: k["category"] for k in reg["browser_only"]["keys"]}
        for key in ("wd-report-explain", "wd-report-scope-open"):
            self.assertEqual(keys.get(key), "ui-state", key)


if __name__ == "__main__":
    unittest.main()
