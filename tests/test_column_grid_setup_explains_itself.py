"""The column grid reference can be found, set up and seen to be set up.

The arithmetic always worked. What did not was everything around it:

* the option and its setup were two separate rows, which the options card
  flowed into different columns, while the option's description pointed at
  "the button below";
* the setup button was labelled with a state ("Not set up", "2 of 2
  floors") rather than with what it does;
* ticking the option with no floor set up printed nothing at all and said
  nothing about why;
* in the dialog a click on the plan did nothing until "1. Click an
  intersection" had been pressed, the two pins were identical, the next-step
  line asked for the second point while the first still had no name, and
  nothing on screen said whether the floor had been saved.

Every check renders the real markup from the shipped report.js, reads the
handler a control names back out of it, and runs it. Nothing asserts that the
source contains a phrase.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))

import test_report_prints_what_the_design_holds as base  # noqa: E402
from delegated import DELEGATED_JS  # noqa: E402

#: The three reports that offer the reference, and the option each one uses.
REPORTS = {"placement": "labelGrid", "aim": "gridRef", "location": "gridRef"}

HELPERS = DELEGATED_JS + r"""
/* The column grid of the invented project: on both 1000 x 800 floors, line A
   at x = 100 and every 200 across, line 1 at y = 100 and every 150 down. */
const GRID = { a: { x: 100, y: 100, col: 0, row: 1 },
               b: { x: 700, y: 550, col: 3, row: 4 }, lettersAxis: 'x' };

let confirmAnswer = true;
const asked = [];
globalThis.confirm = function (msg) { asked.push(msg); return confirmAnswer; };

/* What reaches the server, and a server that keeps what it is sent. */
const sent = [];
let held = {};
WD.api = async function (action, body) {
  sent.push({ action: action, body: JSON.parse(JSON.stringify(body)) });
  if (action === 'report/grid/save') {
    held[body.floorId] = JSON.parse(JSON.stringify(body.grid));
    return { ok: true, floors: JSON.parse(JSON.stringify(held)) };
  }
  if (action === 'report/grid/clear') {
    delete held[body.floorId];
    return { ok: true, floors: JSON.parse(JSON.stringify(held)) };
  }
  return { ok: false };
};

function setUp(reportId, grids, optOn) {
  open();
  held = JSON.parse(JSON.stringify(grids || {}));
  E('(function (id, g, o) { currentReportId = id; settingsAvailable = true; '
    + 'floorOff = new Set(); currentOpts = o; resetFloorGrids(g); })')(
    reportId, JSON.parse(JSON.stringify(held)), optOn || {});
  E('renderReportOpts()');
  return els.reportOptsSlot.innerHTML;
}

/* The option's own row, by its class. */
function gridRow(html) {
  const a = html.indexOf('rep-gridref');
  if (a < 0) throw new Error('no column grid row in: ' + html.slice(0, 300));
  const start = html.lastIndexOf('<div', a);
  const end = html.indexOf('</span></div>', a);
  return html.slice(start, end + '</span></div>'.length);
}
function textOf(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/* A canvas the dialog can be clicked on: the container records its listeners,
   and the SVG maps a client point to the view box one to one, so a click at
   (x, y) lands at plan (x, y) on a 1000-wide floor. */
function clickablePlan() {
  const listeners = {};
  const box = els.gridRefPreviewContainer = Object.assign(document.createElement('div'), {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  });
  els.gridRefSvg = Object.assign(document.createElement('svg'), {
    getScreenCTM: () => ({ inverse: () => null }),
    createSVGPoint: () => ({ x: 0, y: 0, matrixTransform() { return { x: this.x, y: this.y }; } }),
    getAttribute: k => (k === 'data-dw' ? '1000' : k === 'data-dh' ? '800' : null),
    style: {},
  });
  return function click(x, y) {
    (listeners.mousedown || []).forEach(f => f({ button: 0, clientX: x, clientY: y,
                                                 preventDefault(){} }));
    (listeners.click || []).forEach(f => f({ button: 0, clientX: x, clientY: y }));
  };
}
function typeName(which, text) {
  const input = document.getElementById('gridRefLabel' + which.toUpperCase());
  input.value = text;
  window.gridRefLabelChanged(which, input);
}
const status = () => els.gridRefStatus.textContent;
const state = () => els.gridRefFloorState.textContent;
"""


@unittest.skipUnless(base.shutil.which("node"), "Node.js is not installed")
class Case(unittest.TestCase):
    def run_block(self, checks: str):
        r = base.run_node(HELPERS + checks)
        if r.returncode != 0:
            raise AssertionError((r.stdout + r.stderr).strip())


class TheOptionCarriesItsOwnSetup(Case):

    def test_each_report_offers_the_option_and_its_setup_in_one_row(self):
        """The checkbox, what state the grid is in, and a button that opens
        the setup - one row, on every report that offers the reference."""
        for report, opt in REPORTS.items():
            with self.subTest(report=report):
                self.run_block(r"""
                  const html = setUp(%r);
                  const row = gridRow(html);
                  check('the row carries the option',
                        new RegExp('<input[^>]*data-opt-id="%s"').test(row));
                  const btn = delegated(row, 'openGridRef');
                  check('and a setup button', !!btn);
                  const after = row.slice(row.indexOf(btn.tag) + btn.tag.length);
                  eq('which says what it does', after.slice(0, after.indexOf('</button>')),
                     'Set up column grid…');
                  check('no button is labelled with a state any more',
                        !/>Not set up</.test(html) && !/>\d+ of \d+ floors?</.test(html));
                  window[btn.fn].apply(null, btn.args);
                  eq('pressing it opens the setup', els.gridRefModal.hidden, false);
                """ % (report, opt))

    def test_the_two_grids_are_told_apart_in_words(self):
        """The same cards carry the section grid that splits a big floor across
        pages. Naming both "grid" and leaving it there is how a control gets
        used for the wrong job."""
        for report in REPORTS:
            with self.subTest(report=report):
                self.run_block(r"""
                  const row = textOf(gridRow(setUp(%r)));
                  check('says it is not the section grid, got: ' + row,
                        row.indexOf('not the section grid') >= 0);
                """ % report)

    def test_with_no_grid_the_row_says_so_in_words(self):
        self.run_block(r"""
          const row = textOf(gridRow(setUp('location', {}, { gridRef: true })));
          check('says no floor has one, got: ' + row,
                row.indexOf('No floor has a column grid yet, so this adds nothing') >= 0);
        """)

    def test_a_partly_set_up_project_names_the_floors_either_side(self):
        self.run_block(r"""
          const row = textOf(gridRow(setUp('aim', { fA: GRID })));
          check('names the floor that has one, got: ' + row,
                row.indexOf('Set up for Ground Sample.') >= 0);
          check('and the floor that does not, got: ' + row,
                row.indexOf('Not set up for Upper Sample, so APs there get no reference') >= 0);
          const all = textOf(gridRow(setUp('aim', { fA: GRID, fB: GRID })));
          check('all floors, got: ' + all, all.indexOf('Set up for all 2 floors.') >= 0);
        """)

    def test_ticking_it_with_no_grid_opens_the_setup(self):
        """The heat map option's rule: an option that would print nothing
        opens the thing that makes it print something."""
        for report, opt in REPORTS.items():
            with self.subTest(report=report):
                self.run_block(r"""
                  const row = gridRow(setUp(%r));
                  const tag = row.match(/<input[^>]*data-fn="setOpt"[^>]*>/)[0];
                  check('the box is enabled', !/\sdisabled/.test(tag));
                  const box = { checked: true, value: 'on',
                                getAttribute: k => k === 'data-opt-id' ? %r : null };
                  document.getElementById('gridRefModal').hidden = true;
                  window.setOpt(box);
                  eq('the option is on', E('currentOpts')[%r], true);
                  eq('and the setup opened', els.gridRefModal.hidden, false);
                """ % (report, opt, opt))

    def test_ticking_it_with_a_grid_does_not(self):
        self.run_block(r"""
          setUp('placement', { fB: GRID });
          const box = { checked: true, getAttribute: k => k === 'data-opt-id' ? 'labelGrid' : null };
          document.getElementById('gridRefModal').hidden = true;
          window.setOpt(box);
          eq('nothing opens', els.gridRefModal.hidden, true);
        """)

    def test_without_a_server_the_row_is_unavailable_and_says_why(self):
        self.run_block(r"""
          setUp('location');
          E('settingsAvailable = false');
          E('renderReportOpts()');
          const row = gridRow(els.reportOptsSlot.innerHTML);
          check('the box is disabled', /<input[^>]*data-opt-id="gridRef"[^>]*\sdisabled/.test(row));
          check('the button is disabled', delegated(row, 'openGridRef').disabled);
          check('and it says why', textOf(row).indexOf('no server behind it') >= 0);
        """)


class TheDialogLeadsAndReports(Case):

    def test_a_plain_click_on_the_plan_places_the_points_in_order(self):
        """Pressing "1. Click an intersection" first was a step nobody could
        tell they had missed: the click did nothing."""
        self.run_block(r"""
          setUp('placement');
          const click = clickablePlan();
          window.openGridRef();
          click(100, 100);
          const a = E('_grPoints').a;
          check('point 1 is placed where it was clicked', a && a.x === 100 && a.y === 100);
          check('and asks for its name, got: ' + status(),
                status().indexOf('Type what the drawing calls point 1') === 0);
          check('no button claims the next click while a name is missing',
                els.gridRefPickB.textContent === '2. Click another');
          typeName('a', 'A-1');
          check('then asks for the second point, got: ' + status(),
                status().indexOf('Now click a second intersection') === 0);
          click(700, 550);
          const b = E('_grPoints').b;
          check('point 2 is placed', b && b.x === 700 && b.y === 550);
          check('point 1 did not move', E('_grPoints').a.x === 100);
          typeName('b', 'D-4');
          check('then the grid is drawn, got: ' + status(), status().indexOf('Grid drawn') === 0);
          click(400, 400);
          eq('a third click moves nothing', [E('_grPoints').a.x, E('_grPoints').b.x], [100, 700]);
        """)

    def test_a_name_that_is_not_an_intersection_is_named_in_the_message(self):
        self.run_block(r"""
          setUp('placement');
          const click = clickablePlan();
          window.openGridRef();
          click(100, 100);
          typeName('a', 'A');
          check('got: ' + status(), status().indexOf('Point 1 is named "A", which is not an intersection') === 0);
        """)

    def test_each_pin_carries_its_number_and_name(self):
        self.run_block(r"""
          setUp('placement');
          const click = clickablePlan();
          window.openGridRef();
          click(100, 100); typeName('a', 'A-1');
          click(700, 550); typeName('b', 'D-4');
          const svg = els.gridRefPreviewImage.innerHTML;
          const pins = (svg.match(/<g class="grid-ref-pin[^"]*">[\s\S]*?<\/g>/g) || [])
            .map(g => textOf(g));
          eq('two named pins', pins, ['1 · A-1', '2 · D-4']);
        """)

    def test_the_floor_says_whether_it_is_saved(self):
        """Not set up, not saved, saved, changed: the one thing the dialog
        could not tell him."""
        self.run_block(r"""
          setUp('placement');
          const click = clickablePlan();
          window.openGridRef();
          eq('fresh', state(), 'Ground Sample: not set up.');
          check('nothing to turn off', els.gridRefClearBtn.disabled === true);
          click(100, 100); typeName('a', 'A-1');
          click(700, 550); typeName('b', 'D-4');
          eq('placed', state(), 'Ground Sample: not saved yet.');
          eq('save is offered', els.gridRefSaveBtn.disabled, false);
          await window.saveGridRefFloor();
          eq('what reached the server', sent.filter(s => s.action === 'report/grid/save')
             .map(s => [s.body.floorId, s.body.grid.a.col, s.body.grid.b.row]), [['fA', 0, 4]]);
          eq('saved', state(), 'Ground Sample: saved.');
          eq('save has nothing left to do', els.gridRefSaveBtn.disabled, true);
          eq('and it can be turned off', els.gridRefClearBtn.disabled, false);
          typeName('b', 'E-4');
          eq('changed', state(), 'Ground Sample: changed, not saved yet.');
          eq('the saved grid is untouched by an unsaved edit', E('_floorGrids').fA.b.col, 3);
        """)

    def test_editing_a_saved_floor_leaves_the_saved_grid_alone_until_saved(self):
        """The dialog used to hand its fields the saved points themselves, so
        retyping a name rewrote the stored calibration in memory - the report
        printed it unsaved - and left nothing to compare against."""
        self.run_block(r"""
          setUp('placement', { fA: GRID });
          window.openGridRef();
          eq('opens saved', state(), 'Ground Sample: saved.');
          typeName('b', 'E-4');
          eq('the stored grid still says D', E('_floorGrids').fA.b.col, 3);
          eq('and the floor says it changed', state(), 'Ground Sample: changed, not saved yet.');
          eq('save is offered', els.gridRefSaveBtn.disabled, false);
        """)

    def test_the_floor_list_says_not_set_up_in_words(self):
        self.run_block(r"""
          setUp('placement', { fB: GRID });
          window.openGridRef();
          const list = els.gridRefFloorList.innerHTML;
          check('Ground says so', /Ground Sample<\/span><span class="grid-floor-count">Not set up</.test(list));
          check('Upper is ticked', /Upper Sample<\/span><span class="grid-floor-check"/.test(list));
        """)

    def test_saving_turns_the_reference_on_for_the_open_report(self):
        """Setting a grid up is asking for the reference; a report that then
        prints none looks like the save did nothing."""
        for report, opt in REPORTS.items():
            with self.subTest(report=report):
                self.run_block(r"""
                  setUp(%r, {}, {});
                  const click = clickablePlan();
                  window.openGridRef();
                  click(100, 100); typeName('a', 'A-1');
                  click(700, 550); typeName('b', 'D-4');
                  toasts.length = 0;
                  await window.saveGridRefFloor();
                  eq('the option is on', E('currentOpts')[%r], true);
                  check('and the message says so', toasts.some(t =>
                    t.msg.indexOf('The reference is now on for this report') >= 0));
                """ % (report, opt))

    def test_leaving_unsaved_points_asks_first(self):
        self.run_block(r"""
          setUp('placement');
          const click = clickablePlan();
          window.openGridRef();
          click(100, 100);
          confirmAnswer = false;
          window.closeGridRef();
          eq('a refusal keeps the dialog open', els.gridRefModal.hidden, false);
          check('and the question names the floor', asked[0].indexOf('"Ground Sample"') >= 0);
          const sel = els.gridRefFloorSelect;
          sel.value = '1';
          window.gridRefFloorChanged(sel);
          eq('switching floors is refused too', E('_grFloorIdx'), 0);
          eq('and the list goes back', sel.value, '0');
          confirmAnswer = true;
          window.closeGridRef();
          eq('a yes closes it', els.gridRefModal.hidden, true);
        """)

    def test_a_saved_floor_closes_without_asking(self):
        self.run_block(r"""
          setUp('placement', { fA: GRID });
          window.openGridRef();
          window.closeGridRef();
          eq('nothing asked', asked.length, 0);
          eq('closed', els.gridRefModal.hidden, true);
        """)


class EveryReportPrintsTheIntersectionYouCanCheckByHand(Case):
    """Two floors, set up the way the dialog sends them, read back the way a
    reopened project reads them, and printed by all three reports.

    Ground Sample: letters A, B, C, D across at x = 100, 350, 600, 850;
    numbers 1..5 down at y = 100, 250, 400, 550, 700.
    Upper Sample: letters C, D, E run *down* at y = 100, 350, 600; numbers
    10, 11, 12, 13 run across at x = 100, 350, 600, 850.

    Each expected reference below is the nearest of those lines to the AP's
    coordinates in the invented project, worked out by hand.
    """

    EXPECTED = {
        "Zed-AP1": "A-1",    # (100, 100)
        "Zed-AP2": "A-4",    # (200, 600)
        "Zed-AP3": "B-2",    # (300, 300)
        "Zed-AP4": "A-3",    # (150, 450)
        "Zed-AP9": "C-2",    # (700, 200)
        "Zed-AP11": "D-2",   # (850, 250)
        "Zed-AP5": "C-10",   # (100, 100)
        "Zed-AP6": "C-12",   # (600, 200)
        "Zed-AP10": "E-12",  # (700, 500)
        "Zed-AP12": "E-11",  # (300, 600)
        "Zed-AP7": "E-13",   # (800, 700)
    }

    SETUP = r"""
      const GROUND = { a: { x: 100, y: 100, col: 0, row: 1 },
                       b: { x: 850, y: 700, col: 3, row: 5 }, lettersAxis: 'x' };
      const UPPER  = { a: { x: 100, y: 100, col: 2, row: 10 },
                       b: { x: 850, y: 850, col: 5, row: 13 }, lettersAxis: 'y' };
      open();
      E('(function () { proj.projectId = "invented-1"; settingsAvailable = true; floorOff = new Set(); })')();
      // A reopened project: what the server holds comes back through the loader.
      held = { fA: GROUND, fB: UPPER };
      WD.api = async function (action, body) {
        sent.push({ action: action, body: body });
        return action === 'report/grid/get' && body.projectId === 'invented-1'
          ? { ok: true, floors: JSON.parse(JSON.stringify(held)) } : { ok: false };
      };
      await E('loadFloorGrids')();
      check('the loader asked for this project',
            sent.some(s => s.action === 'report/grid/get' && s.body.projectId === 'invented-1'));
      const EXPECTED = %s;
      const pairs = o => Object.keys(o).sort().map(k => k + ' ' + o[k]);
      function gridCells(html) {
        const out = {};
        (html.match(/<table[\s\S]*?<\/table>/g) || []).forEach(function (t) {
          const heads = (t.match(/<th[^>]*>[\s\S]*?<\/th>/g) || []).map(textOf);
          const gi = heads.indexOf('Grid');
          if (gi < 0) return;
          (t.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []).forEach(function (tr) {
            const cells = (tr.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(textOf);
            const name = cells.filter(c => /^Zed-AP\d+$/.test(c))[0];
            if (name && cells.length > gi) out[name] = cells[gi];
          });
        });
        return out;
      }
    """

    def _setup(self):
        import json
        return self.SETUP % json.dumps(self.EXPECTED)

    def test_ap_installation_prints_each_aps_intersection(self):
        self.run_block(self._setup() + r"""
          const got = gridCells(render('location', { gridRef: true, inclOmni: true, inclDirectional: true }));
          eq('every AP, both floors', pairs(got), pairs(EXPECTED));
        """)

    def test_the_antenna_aim_sheet_prints_each_directional_aps_intersection(self):
        self.run_block(self._setup() + r"""
          const got = gridCells(render('aim', { gridRef: true }));
          eq('the three directional APs', pairs(got),
             pairs({ 'Zed-AP6': EXPECTED['Zed-AP6'], 'Zed-AP10': EXPECTED['Zed-AP10'],
                     'Zed-AP7': EXPECTED['Zed-AP7'] }));
        """)

    def test_the_placement_map_labels_carry_the_same_references(self):
        self.run_block(self._setup() + r"""
          const html = render('placement', { labelGrid: true, inclOmni: true, inclDirectional: true });
          const refsIn = part => (part.match(/<text[^>]*>[\s\S]*?<\/text>/g) || [])
            .map(textOf).filter(t => /^[A-Z]+-\d+$/.test(t)).sort();
          const want = names => names.map(n => EXPECTED[n]).sort();
          eq('Ground Sample labels', refsIn(floorPart(html, 'Ground Sample', 'Upper Sample')),
             want(['Zed-AP1', 'Zed-AP2', 'Zed-AP3', 'Zed-AP4', 'Zed-AP9', 'Zed-AP11']));
          eq('Upper Sample labels', refsIn(floorPart(html, 'Upper Sample')),
             want(['Zed-AP5', 'Zed-AP6', 'Zed-AP10', 'Zed-AP12', 'Zed-AP7']));
        """)


class ThePrintedMapSaysWhatTheReferenceIs(Case):

    def test_the_key_explains_the_second_line_where_one_is_printed(self):
        self.run_block(r"""
          open();
          E('resetFloorGrids')({ fA: GRID });
          E('floorOff = new Set()');
          const html = render('placement', { labelGrid: true, inclOmni: true, inclDirectional: true });
          const ground = floorPart(html, 'Ground Sample', 'Upper Sample');
          const upper = floorPart(html, 'Upper Sample');
          check('the key on the floor with a grid explains it',
                ground.indexOf('the nearest column-grid intersection') >= 0);
          check('with a reference that is on that floor, e.g. A-1',
                /<b>[A-Z]+-\d+<\/b> under a number/.test(ground));
          check('the floor without a grid says nothing about one',
                upper.indexOf('column-grid intersection') < 0);
          const off = render('placement', { labelGrid: false, inclOmni: true, inclDirectional: true });
          check('nor does a map with the option off', off.indexOf('column-grid intersection') < 0);
        """)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
