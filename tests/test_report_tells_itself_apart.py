"""A report can be told from the other eight, on the cover and on every sheet.

The nine covers were the same page: the project's name as the headline, the
same client block, the same "70 access points / 2 floor plans" and the same
model list, told apart only by a line of small rose capitals above the
headline. Inside, most sheets never named the report at all - a Change /
Audit printed its name on its cover and nowhere else in nine sheets, so a
table taken out of a binder could not be put back.

* **The report is the headline**, the project the line beneath it, on the
  cover and on the header strip that replaces it.
* **Each report leads with its own figure**: the Design Review its findings,
  Change / Audit its changes, the Bill of Materials its external antennas,
  the Aim Sheet the directional APs when omni ones are included.
* **Every sheet carries a running line** - report, project, revision, and
  "Confidential" when the notice is on - which the page margin prints in
  Chromium and a fixed-position copy prints in Firefox. Whether it lands on
  every sheet is measured by
  tests/test_report_plan_overlay_prints_on_its_plan_browser.py; here, that
  the render writes both with the right text.

Each test renders the real report from the real ``report.js``.
"""
from __future__ import annotations

from tests.test_report_every_report_agrees import NUMBERED
from tests.test_report_prints_what_the_design_holds import ReportCase

#: Records what the render writes to the root's style, which the harness's
#: element does not otherwise keep.
ROOT_STYLE = r"""
const rootSet = {};
document.documentElement.style.setProperty = function (k, v) { rootSet[k] = v; };
document.documentElement.style.removeProperty = function (k) { delete rootSet[k]; };
function coverOn(on) { document.getElementById('optCover').checked = on; }
function lastRunningLine() {
  const kids = els.reportCanvas.children.filter(c => c.className === 'rep-running-line');
  return kids[kids.length - 1] || null;
}
function coverStat(html, label) {
  const m = html.match(new RegExp('<div class="rep-cover-stat rep-cover-stat--lead"><b>([^<]*)</b><span>'
    + label + '</span>([\\s\\S]*?)</div>'));
  if (!m) return null;
  const parts = [];
  (m[2].match(/<tr>[\s\S]*?<\/tr>/g) || []).forEach(function (tr) {
    const c = tr.match(/rep-cover-model">([^<]*)<[\s\S]*rep-cover-model-n">([^<]*)</);
    if (c) parts.push([c[1], Number(c[2])]);
  });
  return { n: Number(m[1]), parts: parts };
}
"""


class TheReportIsTheHeadline(ReportCase):

    def test_every_cover_and_header_strip_leads_with_the_report_then_the_project(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          openNumbered();
          const REPORTS = E('REPORTS');
          const site = E('siteName')();
          ALL.forEach(function (id) {
            coverOn(true); let html = render(id, { inclOmni: true, inclDirectional: true });
            eq(id + ' cover headline', (html.match(/rep-cover-title">([^<]*)/) || [])[1], REPORTS[id].docName);
            eq(id + ' cover project', (html.match(/rep-cover-project">([^<]*)/) || [])[1], site);
            check(id + ': the report comes before the project',
                  html.indexOf('rep-cover-title') < html.indexOf('rep-cover-project'));
            coverOn(false); html = render(id, { inclOmni: true, inclDirectional: true });
            eq(id + ' header strip headline', (html.match(/rep-doc-title">([^<]*)/) || [])[1], REPORTS[id].docName);
            check(id + ': the header strip names the project',
                  html.indexOf('<b>Project:</b> ' + site) >= 0);
          });
          // Nine headlines, nine names: no two reports share one.
          const names = ALL.map(id => REPORTS[id].docName);
          eq('distinct headlines', new Set(names).size, names.length);
        """)


class EachReportLeadsWithItsOwnFigure(ReportCase):

    def test_the_design_review_leads_with_the_findings_it_lists(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          openNumbered();
          coverOn(true); let html = render('design', { inclOmni: true, inclDirectional: true });
          // The Result tiles in the same report are what the cover must agree with.
          const tile = k => Number((html.match(new RegExp('<b>(\\d+)</b><span>' + k + '</span>')) || [])[1]);
          const want = { Fix: tile('Fix'), Check: tile('Check'), Note: tile('Note') };
          check('the fixture has findings: ' + JSON.stringify(want), want.Fix + want.Check + want.Note > 0);
          const lead = coverStat(html, 'Findings');
          check('a Findings figure', !!lead);
          eq('its parts', lead && lead.parts, [['Fix', want.Fix], ['Check', want.Check], ['Note', want.Note]]);
          eq('its total', lead && lead.n, want.Fix + want.Check + want.Note);
          check('it comes before the AP total',
                html.indexOf('rep-cover-stat--lead') < html.indexOf('rep-cover-stat--aps'));
          // Notes switched off leave the report, and the cover's count with them.
          coverOn(true); html = render('design', { inclOmni: true, inclDirectional: true, showNotes: false });
          const off = coverStat(html, 'Findings');
          eq('without notes', off && off.parts.map(p => p[0]), ['Fix', 'Check']);
          eq('without notes, the total', off && off.n, want.Fix + want.Check);
          coverOn(false); html = render('design', { inclOmni: true, inclDirectional: true });
          check('the header strip says it too',
                html.indexOf('<b>Findings:</b> ' + (want.Fix + want.Check + want.Note)) >= 0);
        """)

    def test_change_audit_leads_with_what_changed(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          const before = numbered();
          before.accessPoints.splice(0, 1);                       // ap1 is new
          before.radios = before.radios.filter(r => r.accessPointId !== 'ap1');
          before.radios.forEach(r => { if (r.accessPointId === 'ap5') r.antennaHeight = 5; });
          open(numbered());
          E('(function (b) { baseline = b; baselineName = "Before.esx"; })')(before);
          coverOn(true); const html = render('audit', {});
          const lead = coverStat(html, 'Changes');
          eq('added, removed, changed', lead && lead.parts,
             [['APs added', 1], ['APs removed', 0], ['APs changed', 1]]);
          eq('the total', lead && lead.n, 2);
        """)

    def test_the_bill_of_materials_leads_with_the_antennas_ordered_apart_from_the_ap(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          openNumbered();
          coverOn(true); let html = render('bom', {});
          const lead = coverStat(html, 'External antennas');
          // Three directional APs carry the external part; the eight omni ones
          // have it built in, which is not a separate order.
          eq('one line per part, and the total', lead, { n: 3, parts: [[LONG_ANT, 3]] });
          // A project with no external antenna has no such figure to lead with.
          const p = numbered();
          p.radios.forEach(r => { r.antennaTypeId = 'omni1'; });
          open(p);
          coverOn(true); html = render('bom', {});
          check('no external antennas, no figure', html.indexOf('rep-cover-stat--lead') < 0);
        """)

    def test_the_aim_sheet_counts_what_there_is_to_aim(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          openNumbered();
          coverOn(true); let html = render('aim', { inclOmni: true, inclDirectional: true });
          eq('with omni APs in, the directional ones lead',
             coverStat(html, 'Directional APs to aim'), { n: 3, parts: [] });
          check('and the total is called what it is',
                /<b>11<\/b><span>Access points<\/span>/.test(html));
          coverOn(true); html = render('aim', { inclOmni: false, inclDirectional: true });
          check('directional only: the total is the number to aim, and nothing repeats it',
                html.indexOf('rep-cover-stat--lead') < 0
                && /<b>3<\/b><span>Access points to aim<\/span>/.test(html));
        """)


class EverySheetNamesItsReport(ReportCase):

    def test_the_running_line_names_report_project_revision_and_the_notice(self):
        self.run_block(NUMBERED + ROOT_STYLE + r"""
          openNumbered();
          const REPORTS = E('REPORTS');
          const site = E('siteName')();
          ALL.forEach(function (id) {
            render(id, { inclOmni: true, inclDirectional: true, revision: 'C', confidential: true });
            const line = lastRunningLine();
            const doc = REPORTS[id].docName;
            check(id + ': a running line is written', !!line);
            eq(id + ' running line', line && line.innerHTML,
               '<span>' + doc + ' · ' + site + '</span><span>Revision C · Confidential</span>');
            eq(id + ' margin text', rootSet['--rep-running'],
               '"' + doc + ' · ' + site + ' · Revision C · Confidential"');
          });
          render('bom', { revision: '', confidential: false });
          eq('no revision, no notice', rootSet['--rep-running'], '"Bill of Materials · ' + site + '"');
          // A page that is only a reason for there being no report names none.
          open(Object.assign(numbered(), { accessPoints: [] }));
          render('placement', {});
          check('cleared when nothing renders', !('--rep-running' in rootSet));
        """)

    def test_a_project_name_cannot_break_out_of_the_margin_text(self):
        self.run_block(NUMBERED + r"""
          const css = E('cssString');
          eq('quote and backslash', css('Bay "A" \\ West'), '"Bay \\"A\\" \\\\ West"');
          eq('a line break is a space', css('One\nTwo'), '"One Two"');
        """)


if __name__ == "__main__":
    import unittest
    unittest.main()
