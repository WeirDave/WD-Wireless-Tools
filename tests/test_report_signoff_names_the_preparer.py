"""The Approval block at the end of the AP Installation Report names the
preparer saved under Settings -> Report.

Its Prepared by row printed an empty Name cell even with Prepared by filled
in, while the cover of the same report printed the name. Rendered through the
real `report.js` in Node: the setting arrives the way the server sends it
(`applySettingsPayload`), is seeded into the report the way an opened report
seeds it (`seedSettingDefaults`), and the report is rendered by
`renderReport`, so the test fails if any link from Settings to the sheet
drops it. Every name here is invented.
"""
from __future__ import annotations

import unittest

from tests.test_report_prints_what_the_design_holds import ReportCase

HELPERS = r"""
// What the Approval block prints for each role, as [role, name] pairs.
function signoffRows(html) {
  const a = html.indexOf('<section class="rep-floor-section rep-signoff">');
  if (a < 0) throw new Error('no Approval block in the report');
  const s = html.slice(a, html.indexOf('</section>', a));
  const rows = [];
  const re = /<td class="rep-signoff-role">([^<]*)<\/td><td class="rep-signoff-line[^"]*">([^<]*)<\/td>/g;
  let m;
  while ((m = re.exec(s))) rows.push([m[1], m[2]]);
  if (rows.length !== 3) throw new Error('expected three sign-off rows, read ' + rows.length + ': ' + s);
  return rows;
}
// Saved in Settings -> Report, then the installation report opened.
function fromSettings(preparedBy, configure) {
  E('applySettingsPayload')({ prepared_by: preparedBy });
  E('(function (o) { currentReportId = "location"; currentOpts = o; optOverrides = {}; })')(configure || {});
  if (configure && 'preparedBy' in configure) E('optOverrides').preparedBy = true;
  E('seedSettingDefaults')();
  E('window.renderReport()');
  return els.reportCanvas.innerHTML;
}
"""


class TheApprovalBlockNamesThePreparer(ReportCase):

    def test_the_saved_name_fills_the_prepared_by_row(self):
        self.run_block(HELPERS + r"""
          open();
          const rows = signoffRows(fromSettings('Invented Preparer'));
          eq('the preparer is named, the other roles are left to sign', rows,
             [['Prepared by', 'Invented Preparer'], ['Reviewed by', ''], ['Approved by', '']]);
        """)

    def test_a_name_typed_in_configure_wins_over_settings(self):
        self.run_block(HELPERS + r"""
          open();
          const rows = signoffRows(fromSettings('Invented Preparer', { preparedBy: 'Other Invented Name' }));
          eq('this report\'s own Prepared by is printed', rows[0], ['Prepared by', 'Other Invented Name']);
        """)

    def test_no_saved_name_leaves_the_line_to_write_on(self):
        self.run_block(HELPERS + r"""
          open();
          const rows = signoffRows(fromSettings(''));
          eq('an empty line, not a placeholder', rows[0], ['Prepared by', '']);
        """)

    def test_the_name_is_escaped_as_text(self):
        self.run_block(HELPERS + r"""
          open();
          const html = fromSettings('A & B <Sample>');
          eq('escaped in the cell', signoffRows(html)[0], ['Prepared by', 'A &amp; B &lt;Sample&gt;']);
          check('nothing unescaped reaches the markup', html.indexOf('<Sample>') < 0);
        """)


if __name__ == "__main__":
    unittest.main()
