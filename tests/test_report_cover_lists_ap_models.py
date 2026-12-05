"""Every report's cover states its AP total, and directly beneath it each AP
model with how many of it.

The cover gave one number for access points and nothing about what they
were, so the first question anyone asks of a design - how many of which
model - meant turning to the Bill of Materials, which not every report has.

Rendered through the real `report.js` in Node against the invented project of
`test_report_prints_what_the_design_holds`: eight omni `Vendo · V-100` and
three directional `Vendo · V-200E`, over two floors.
"""
from __future__ import annotations

import unittest

from tests.test_report_prints_what_the_design_holds import ReportCase

HELPERS = r"""
function coverOn(on) { document.getElementById('optCover').checked = on; }
function coverOf(html) {
  const a = html.indexOf('<section class="rep-cover');
  if (a < 0) throw new Error('no cover in the report');
  return html.slice(a, html.indexOf('</section>', a));
}
// The AP stat of a cover: its total, its label and its model lines, in order.
function apStat(cover) {
  const a = cover.indexOf('<div class="rep-cover-stat rep-cover-stat--aps">');
  if (a < 0) return null;
  const s = cover.slice(a, cover.indexOf('</div>', a));
  const total = /<b>(\d+)<\/b><span>([^<]*)<\/span>/.exec(s);
  const models = [];
  const re = /<td class="rep-cover-model">([^<]*)<\/td><td class="rep-cover-model-n">(\d+)<\/td>/g;
  let m;
  while ((m = re.exec(s))) models.push([m[1], Number(m[2])]);
  return { total: total && Number(total[1]), label: total && total[2], models,
           modelsFollowTotal: s.indexOf('<table class="rep-cover-models">') > s.indexOf('</span>') };
}
function withCover(id, opts) {
  coverOn(true);
  try { return coverOf(render(id, opts)); } finally { coverOn(false); }
}
"""

# Every report that has a cover, and the options that make it print one.
REPORTS = ["placement", "summary", "bom", "aim", "design", "coverage",
           "location", "interference", "audit"]


class EveryCoverListsTheModelsUnderTheTotal(ReportCase):

    def test_each_report_states_the_total_and_the_models_that_make_it(self):
        self.run_block(HELPERS + r"""
          open();
          E('(function (b) { baseline = b; baselineName = "Earlier Sample.esx"; })')(project());
          for (const id of """ + repr(REPORTS) + r""") {
            const st = apStat(withCover(id, { inclOmni: true, inclDirectional: true }));
            check(id + ': the cover has an AP stat', !!st);
            if (!st) continue;
            check(id + ': the model lines sit directly under the total', st.modelsFollowTotal);
            eq(id + ': the models add up to the total',
               st.models.reduce((n, m) => n + m[1], 0), st.total);
            eq(id + ': each model and its count, most first', st.models,
               [['Vendo · V-100', 8], ['Vendo · V-200E', 3]]);
          }
        """)

    def test_a_filtered_report_lists_only_the_models_it_covers(self):
        self.run_block(HELPERS + r"""
          open();
          const st = apStat(withCover('placement', { inclOmni: false, inclDirectional: true }));
          eq('three directional APs', st && st.total, 3);
          eq('and only their model', st && st.models, [['Vendo · V-200E', 3]]);
        """)

    def test_the_interference_cover_keeps_its_headline_and_adds_the_aps(self):
        self.run_block(HELPERS + r"""
          open();
          const cover = withCover('interference', {});
          check('interferers are still the headline: ' + cover,
                /<div class="rep-cover-stat"><b>[^<]*<\/b><span>Interferers detected<\/span>/.test(cover));
          const st = apStat(cover);
          eq('and the APs are stated beside them', st && st.total, 11);
          eq('as access points', st && st.label, 'Access points');
        """)

    def test_two_vendors_and_a_vendor_alone_are_separate_lines(self):
        self.run_block(HELPERS + r"""
          const p = project();
          p.accessPoints[0].vendor = 'Othera';          // same model, other vendor
          p.accessPoints[1].model = '';                 // a vendor and no model
          p.accessPoints[2].vendor = ''; p.accessPoints[2].model = '';
          open(p);
          const st = apStat(withCover('location', { inclOmni: true }));
          eq('nothing merged or dropped', st && st.models, [
            ['Vendo · V-100', 5], ['Vendo · V-200E', 3],
            ['Othera · V-100', 1], ['Unknown model', 1], ['Vendo · Unknown model', 1]]);
          eq('and the lines still add up', st && st.models.reduce((n, m) => n + m[1], 0), 11);
        """)

    def test_one_ap_reads_as_one_access_point(self):
        self.run_block(HELPERS + r"""
          const p = project();
          p.accessPoints = p.accessPoints.slice(0, 1);
          p.radios = p.radios.slice(0, 1);
          open(p);
          const st = apStat(withCover('location', { inclOmni: true }));
          eq('singular label', st && st.label, 'Access point');
          eq('one line', st && st.models, [['Vendo · V-100', 1]]);
        """)


if __name__ == "__main__":
    unittest.main()
