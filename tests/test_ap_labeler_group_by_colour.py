"""AP Labeler: grouping by colour or AP model keeps the chosen direction.

"By Colour Groups" was an entry in the Ordering list, so choosing it gave up
the direction. Each colour was walked from whichever AP sat highest on the
plan - on hand-placed APs that is often one in the middle of a row - and the
numbers wandered from there. Grouping is a tick box now and every ordering
applies inside each colour.

The floor here is deliberately uneven: three rows of four, no two APs level,
the highest AP of each row part-way along it.

Driven in Node against the real functions. Everything is invented.
"""
from __future__ import annotations

import json
import shutil
import unittest

from tests.test_ap_labeler_numbers_what_it_shows import run_node

HARNESS = r"""
var WD = { CLEAR_KEY: '__none' };
function colorKey(c) { return c || '__none'; }
function colorSortKey() { return 0; }
var S = { floors: [], aps: [], imageRes: {}, startAp: {}, manualOrder: [] };
function $(id) { return id === 'arSpacing' ? { value: '' } : null; }
var _nesting = 'floor', _scope = 'all', _colorOrder = ['blue', 'green'], _modelOrder = [];
var MIN_SPACING_PX = 10;
eval(load([
  '  function getFloorAPs(', '  function spacingPx(', '  function getSpacingUnits(',
  '  function sortAPs(', '  function sortManual(', '  function modelKey(',
  '  function groupKeyOf(', '  function modelLabel(', '  function orderFor(',
  '  function groupAPs(', '  function sortByGroup(', '  function sortProximity(', '  function dist2(',
  '  function dist(', '  function startCorner(', '  function greedyWalk(',
  '  function twoOpt(', '  function orOpt(', '  function spliceCost(',
  '  function sortSnake(', '  function bandsOf(', '  function sortByRow(',
  '  function sortByColumn(', '  function sortRadial(', '  function clusterByAxis(',
  '  function clusterByFixedSpacing(', '  function avg(', '  function colorMajorFor(',
  '  function buildSequence(',
]));
function ap(id, x, y, color, fl) {
  return { id: id, x: x, y: y, color: color, floorPlanId: fl || 'f1' };
}
// Rows A, B, C; places 1-4 left to right. Odd places blue, even green.
function grid(fl) {
  var dy = { A: [9, 0, 11, 5], B: [4, 12, 0, 8], C: [10, 3, 7, 0] };
  var out = [];
  ['A', 'B', 'C'].forEach(function (row, r) {
    for (var c = 0; c < 4; c++) {
      out.push(ap((fl || '') + row + (c + 1), 100 + 200 * c, 100 + 200 * r + dy[row][c],
                  c % 2 ? 'green' : 'blue', fl));
    }
  });
  return out;
}
var FLOOR = { id: 'f1', width: 1000, height: 800 };
function ids(list) { return list.map(function (a) { return a.id; }).join(' '); }
function grouped(method, aps, dim) { return ids(sortAPs(aps || grid(), method, FLOOR, dim || 'color')); }
"""


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class EveryOrderingAppliesInsideAColourTests(unittest.TestCase):

    def _run(self, expression):
        return run_node(HARNESS + "console.log(JSON.stringify(%s));" % expression)

    def test_rows_left_to_right(self):
        self.assertEqual(self._run("grouped('row-ltr')"),
                         "A1 A3 B1 B3 C1 C3 A2 A4 B2 B4 C2 C4")

    def test_rows_right_to_left(self):
        self.assertEqual(self._run("grouped('row-rtl')"),
                         "A3 A1 B3 B1 C3 C1 A4 A2 B4 B2 C4 C2")

    def test_zigzag_rows(self):
        self.assertEqual(self._run("grouped('row-snake')"),
                         "A1 A3 B3 B1 C1 C3 A2 A4 B4 B2 C2 C4")

    def test_columns_both_ways(self):
        self.assertEqual(self._run("grouped('col-ttb')"),
                         "A1 B1 C1 A3 B3 C3 A2 B2 C2 A4 B4 C4")
        self.assertEqual(self._run("grouped('col-btt')"),
                         "C1 B1 A1 C3 B3 A3 C2 B2 A2 C4 B4 A4")

    def test_zigzag_turns_over_the_rows_the_colour_is_actually_in(self):
        """Counting the empty row would walk the next one the same way and fly
        back across the floor."""
        got = self._run(r"""(function () {
          var aps = grid();
          aps.forEach(function (a) { a.color = a.id[0] === 'B' ? 'green' : 'blue'; });
          return grouped('row-snake', aps);
        })()""")
        self.assertEqual(got, "A1 A2 A3 A4 C4 C3 C2 C1 B1 B2 B3 B4")

    def test_clockwise_turns_about_the_floor_not_the_colour(self):
        """One colour all down the right-hand side: about its own middle it
        would be walked as a circle, about the floor's it runs downwards."""
        got = self._run(r"""(function () {
          var aps = grid();
          aps.forEach(function (a) { a.color = a.id[1] === '4' ? 'blue' : 'green'; });
          return grouped('clockwise', aps).split(' ').slice(0, 3).join(' ');
        })()""")
        self.assertEqual(got, "A4 B4 C4")

    def test_nearest_neighbour_starts_each_colour_at_its_top_left(self):
        got = self._run("grouped('proximity')").split(" ")
        self.assertEqual((got[0], got[6]), ("A1", "A2"), got)

    def test_a_picked_start_leads_its_own_colour(self):
        got = self._run("(S.startAp.f1 = 'C4', grouped('proximity'))").split(" ")
        self.assertEqual((got[0], got[6]), ("A1", "C4"), got)

    def test_manual_keeps_the_clicks(self):
        self.assertEqual(self._run("(S.manualOrder = ['B2', 'A1'], grouped('manual'))"),
                         "B2 A1")


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class TheSequenceUsesGroupByTests(unittest.TestCase):

    def _run(self, nesting, settings):
        return run_node(HARNESS + r"""
S.floors = [{ id: 'f1', width: 1000, height: 800 }, { id: 'f2', width: 1000, height: 800 }];
S.aps = grid('f1').concat(grid('f2'));
_nesting = %s;
console.log(JSON.stringify(buildSequence(%s).map(function (s) { return s.ap.id; })));
""" % (json.dumps(nesting), json.dumps(settings)))

    def test_finishing_each_floor(self):
        got = self._run("floor", {"order": "row-rtl", "groupBy": "color"})
        self.assertEqual(got[:4], ["f1A3", "f1A1", "f1B3", "f1B1"], got)
        self.assertEqual(got[12:14], ["f2A3", "f2A1"], got)

    def test_one_colour_through_the_building_in_the_chosen_direction(self):
        got = self._run("color", {"order": "row-rtl", "groupBy": "color"})
        self.assertEqual(got[:2], ["f1A3", "f1A1"], got)
        self.assertEqual(got[6:8], ["f2A3", "f2A1"], got)
        self.assertEqual(got[12:14], ["f1A4", "f1A2"], got)

    def test_without_grouping_colour_is_ignored_even_if_nesting_was_left_on(self):
        got = self._run("color", {"order": "row-ltr", "groupBy": ""})
        self.assertEqual(got[:4], ["f1A1", "f1A2", "f1A3", "f1A4"], got)


#: Two invented models, split by column; an AP with no model at all.
MODELS = r"""
var ZW1 = 'Zed\u0000ZW-100', ZW2 = 'Zed\u0000ZW-200';
function modelGrid() {
  var aps = grid();
  aps.forEach(function (a) {
    var col = a.id.slice(1);
    a.vendor = 'Zed'; a.model = col === '2' ? 'ZW-200' : 'ZW-100';
  });
  var bare = aps.filter(function (a) { return a.id === 'C4'; })[0];
  bare.vendor = ''; bare.model = '';
  return aps;
}
"""


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class GroupByModelTests(unittest.TestCase):

    def _run(self, expression):
        return run_node(HARNESS + MODELS + "console.log(JSON.stringify(%s));" % expression)

    def test_a_model_is_its_vendor_and_model_together(self):
        got = self._run(r"""[modelKey({ vendor: 'Zed', model: 'ZW-100' }),
          modelKey({ vendor: 'Other', model: 'ZW-100' }), modelKey({}),
          modelLabel(modelKey({ vendor: 'Zed', model: 'ZW-100' })),
          modelLabel(modelKey({ vendor: 'Zed' })), modelLabel(modelKey({ model: 'ZW-100' })),
          modelLabel('')]""")
        self.assertNotEqual(got[0], got[1])
        self.assertEqual(got[2], "")
        self.assertEqual(got[3:], ["Zed · ZW-100", "Zed · Unknown model", "ZW-100", "Unknown model"])

    def test_the_chosen_model_comes_first_then_the_rows_run_in_the_chosen_direction(self):
        got = self._run(r"""(_modelOrder = [ZW2, ZW1],
          grouped('row-ltr', modelGrid(), 'model'))""")
        # ZW-200 is the second column only (A2 B2 C2); the unmodelled AP, C4,
        # is last of the other model's rows.
        self.assertEqual(got, "A2 B2 C2 A1 A3 A4 B1 B3 B4 C1 C3 C4")

    def test_an_ap_with_no_model_is_last_unless_placed(self):
        got = self._run("(_modelOrder = [], grouped('row-ltr', modelGrid(), 'model'))").split(" ")
        self.assertEqual(got[-1], "C4", got)
        placed = self._run("(_modelOrder = ['', ZW1, ZW2], grouped('row-ltr', modelGrid(), 'model'))").split(" ")
        self.assertEqual(placed[0], "C4", placed)

    def test_a_model_is_carried_through_the_building(self):
        got = run_node(HARNESS + MODELS + r"""
S.floors = [{ id: 'f1', width: 1000, height: 800 }, { id: 'f2', width: 1000, height: 800 }];
S.aps = [];
['f1', 'f2'].forEach(function (fl) {
  modelGrid().forEach(function (a) { a.id = fl + a.id; a.floorPlanId = fl; S.aps.push(a); });
});
_nesting = 'color'; _modelOrder = [ZW2, ZW1];
console.log(JSON.stringify(buildSequence({ order: 'row-ltr', groupBy: 'model' })
  .map(function (s) { return s.ap.id; }).slice(0, 8)));
""")
        self.assertEqual(got, ["f1A2", "f1B2", "f1C2", "f2A2", "f2B2", "f2C2", "f1A1", "f1A3"])


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class AutomaticRowsSurviveUnevenPlacingTests(unittest.TestCase):
    """The old rule compared each gap with the typical gap inside a row, which
    is only how far hand-placed APs miss each other, and cut rows in two."""

    def test_every_uneven_floor_has_four_rows(self):
        got = run_node(HARNESS + r"""
var seed = 7;
function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
var wrong = 0;
for (var t = 0; t < 200; t++) {
  var aps = [];
  for (var r = 0; r < 4; r++) for (var c = 0; c < 6; c++) {
    aps.push({ x: c * 150, y: 100 + r * 150 + (rnd() * 2 - 1) * 20 });
  }
  if (clusterByAxis(aps, 'y').length !== 4) wrong++;
}
console.log(JSON.stringify(wrong));
""")
        self.assertEqual(got, 0)


if __name__ == "__main__":
    unittest.main()
