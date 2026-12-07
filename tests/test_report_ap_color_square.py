"""The AP Installation table shows each AP's colour beside its number.

The plan draws a coloured AP's marker in its colour, and the table under it
listed the same APs with nothing to say which was which. These render the real
report in Node against an invented project and read the number cell back.
"""
from __future__ import annotations

import unittest

from tests.test_report_prints_what_the_design_holds import ReportCase

#: Ground Sample gets a hex, a name and one AP left uncoloured; Upper Sample
#: stays entirely uncoloured.
SETUP = r"""
  const p = project();
  const byName = n => p.accessPoints.find(a => a.name === n);
  byName('Zed-AP1').color = '#FF8500';
  byName('Zed-AP2').color = 'red';
  byName('Zed-AP3').color = '#123456';
  open(p);
  const html = render('location', { inclOmni: true });
  const table = floor => floorPart(floorPart(html, '<h2 class="rep-floor-title">' + floor + '</h2>'),
                                   '<table class="rep-ap-table rep-loc-table">', '</table>');
  const numCell = (t, name) => {
    const row = t.split('<tr').find(r => r.indexOf('>' + name + '</td>') >= 0);
    if (!row) throw new Error('no row for ' + name);
    return row.match(/<td class="rep-num[^"]*">([\s\S]*?)<\/td>/)[1];
  };
  const widths = t => (t.match(/--print-col-w:([\d.]+)%/g) || [])
    .map(s => parseFloat(s.replace(/[^\d.]/g, '')));
"""


class TheNumberCellCarriesTheApColour(ReportCase):

    def test_a_coloured_ap_has_a_square_of_its_colour(self):
        self.run_block(SETUP + r"""
          const t = table('Ground Sample');
          [['Zed-AP1', '#FF8500', 'Orange', '1'], ['Zed-AP2', '#FF0000', 'Red', '2'],
           ['Zed-AP3', '#123456', 'Custom #123456', '3']].forEach(([ap, hex, word, num]) => {
            const cell = numCell(t, ap);
            check(ap + ' square colour: ' + cell, cell.indexOf('background:' + hex + ';') >= 0);
            check(ap + ' square name: ' + cell, cell.indexOf('title="' + word + '"') >= 0);
            check(ap + ' number follows the square: ' + cell,
                  cell.endsWith('</span>' + num));
          });
        """)

    def test_an_uncoloured_ap_beside_them_keeps_an_empty_square(self):
        self.run_block(SETUP + r"""
          const cell = numCell(table('Ground Sample'), 'Zed-AP4');
          eq('spacer and number', cell, '<span class="rep-ap-chip rep-ap-chip--none"></span>4');
        """)

    def test_a_floor_with_no_colours_is_unchanged(self):
        self.run_block(SETUP + r"""
          const plain = table('Upper Sample');
          check('no square on an uncoloured floor', plain.indexOf('rep-ap-chip') < 0);
          eq('number cell', numCell(plain, 'Zed-AP5'), '5');
        """)

    def test_the_number_column_makes_room_and_widths_still_add_up(self):
        self.run_block(SETUP + r"""
          const coloured = widths(table('Ground Sample'));
          const total = w => w.reduce((a, b) => a + b, 0);
          check('widths add to 100%: ' + coloured, Math.abs(total(coloured) - 100) < 0.1);
          p.accessPoints.forEach(a => { delete a.color; });
          open(p);
          const again = render('location', { inclOmni: true });
          const before = widths(floorPart(floorPart(again, '<h2 class="rep-floor-title">Ground Sample</h2>'),
                                          '<table class="rep-ap-table rep-loc-table">', '</table>'));
          check('wider with squares: ' + coloured[0] + ' vs ' + before[0], coloured[0] > before[0]);
        """)

    def test_a_long_duplicate_number_gets_a_wider_column(self):
        self.run_block(SETUP + r"""
          const short = widths(table('Ground Sample'))[0];
          byName('Zed-AP1').name = 'Zed-AP05-001';
          open(p);
          const again = render('location', { inclOmni: true });
          const long = widths(floorPart(floorPart(again, '<h2 class="rep-floor-title">Ground Sample</h2>'),
                                        '<table class="rep-ap-table rep-loc-table">', '</table>'))[0];
          check('wider for 05-001: ' + long + ' vs ' + short, long > short);
        """)


if __name__ == "__main__":
    unittest.main()
