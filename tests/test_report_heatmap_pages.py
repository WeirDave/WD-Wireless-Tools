"""Heat map pages in the AP Installation report.

The report prints a heat map exported from Ekahau as PNG, unchanged, on a page
of its own after a floor's installation table. These tests hold each part of
the path from a PNG on disk to a page in the document:

* the server finds the folder - ``images`` beside the .esx, or what Settings
  says - lists only PNGs in it, and serves only a file in that listing, so a
  name cannot be turned into a path out of it;
* which image goes with which floor is remembered per project and floor id,
  an empty choice included;
* the real ``renderApLocationReport`` puts the page after the floor's table
  and before the next floor, and the contents page counts it;
* the chooser's controls reach their real handlers with the right arguments,
  and Save writes only what the folder can find again;
* the Settings page writes the folder setting.

Every name here is invented.
"""
from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from server import API_REQUEST_HEADER, app
import server
from tools import report_heatmaps

from tests.delegated import DELEGATED_JS
from tests.test_report_prints_what_the_design_holds import ReportCase
from tests import test_report_units_are_a_setting as _units

ROOT = Path(__file__).resolve().parent.parent
SETTINGS_JS = ROOT / "web" / "assets" / "js" / "settings-page.js"

# The smallest valid PNG header; the reader checks the signature, not pixels.
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


class InAScratchTree(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.project = self.root / "Sample Site"
        self.images = self.project / "images"
        self.images.mkdir(parents=True)
        self.esx = self.project / "Sample Site.esx"
        self.esx.write_bytes(b"PK\x03\x04 invented")
        self._store = mock.patch.object(report_heatmaps, "ASSIGN_PATH",
                                        self.root / "store" / "heatmaps.json")
        self._store.start()
        self._setting = mock.patch.object(report_heatmaps, "folder_setting",
                                          return_value="images")
        self._setting.start()

    def tearDown(self):
        self._setting.stop()
        self._store.stop()
        self._tmp.cleanup()


class TheFolderIsFound(InAScratchTree):
    def test_a_folder_name_is_looked_for_beside_the_project(self):
        got = report_heatmaps.resolve_folder(self.project, "images")
        self.assertTrue(got["ok"])
        self.assertEqual(got["dir"], self.images)
        self.assertEqual(got["label"], str(Path("Sample Site") / "images"))

    def test_a_full_path_is_used_whatever_the_project(self):
        other = self.root / "Exports"
        other.mkdir()
        got = report_heatmaps.resolve_folder(None, str(other))
        self.assertTrue(got["ok"])
        self.assertEqual(got["dir"], other)

    def test_a_setting_cannot_climb_out_of_the_project_folder(self):
        got = report_heatmaps.resolve_folder(self.project, "../Sample Site/images")
        self.assertEqual((got["ok"], got["reason"]), (False, "bad_setting"))

    def test_a_missing_folder_says_so_and_names_it(self):
        got = report_heatmaps.resolve_folder(self.project, "heat maps")
        self.assertEqual((got["ok"], got["reason"]), (False, "no_folder"))
        self.assertIn("heat maps", got["label"])

    def test_no_project_folder_and_a_relative_setting_is_its_own_reason(self):
        got = report_heatmaps.resolve_folder(None, "images")
        self.assertEqual(got["reason"], "no_project_folder")


class OnlyPngsInTheFolderAreListedAndServed(InAScratchTree):
    def setUp(self):
        super().setUp()
        (self.images / "Level 2 - Signal Strength.png").write_bytes(PNG)
        (self.images / "Lobby photo.jpg").write_bytes(b"\xff\xd8\xff photo")
        (self.images / "Renamed notes.png").write_bytes(b"not an image at all")
        (self.images / "older").mkdir()
        (self.images / "older" / "Level 1.png").write_bytes(PNG)
        (self.project / "Outside.png").write_bytes(PNG)

    def test_the_listing_is_the_pngs_directly_in_the_folder(self):
        names = [e["name"] for e in report_heatmaps.list_images(self.images)]
        self.assertEqual(names, ["Level 2 - Signal Strength.png", "Renamed notes.png"])

    def test_a_listed_png_is_served(self):
        got = report_heatmaps.read_image(self.images, "Level 2 - Signal Strength.png")
        self.assertTrue(got["ok"])
        self.assertEqual(got["type"], "image/png")
        self.assertEqual(got["data"], PNG)

    def test_a_name_cannot_reach_outside_the_folder(self):
        for name in ("../Outside.png", "..\\Outside.png", "older/Level 1.png",
                     str(self.project / "Outside.png"), "", None, 7):
            with self.subTest(name=name):
                self.assertFalse(report_heatmaps.read_image(self.images, name)["ok"])

    def test_a_file_that_is_not_a_png_is_refused_in_words(self):
        got = report_heatmaps.read_image(self.images, "Renamed notes.png")
        self.assertFalse(got["ok"])
        self.assertIn("not a PNG", got["error"])
        self.assertFalse(report_heatmaps.read_image(self.images, "Lobby photo.jpg")["ok"])


class TheChoiceIsRemembered(InAScratchTree):
    def test_a_choice_round_trips_and_names_only_files(self):
        saved = report_heatmaps.save_assignments("proj-1", {
            "floor-a": ["A.png", "../escape.png", "sub/B.png", "photo.jpg", "A.png", 3],
            "floor-b": [],
        })
        self.assertTrue(saved["ok"])
        got = report_heatmaps.assignments_for_project("proj-1")["floors"]
        self.assertEqual(got, {"floor-a": ["A.png"], "floor-b": []},
                         "an empty list is kept: it means this floor has none")

    def test_saving_one_floor_keeps_the_others(self):
        report_heatmaps.save_assignments("proj-1", {"floor-a": ["A.png"]})
        report_heatmaps.save_assignments("proj-1", {"floor-b": ["B.png"]})
        got = report_heatmaps.assignments_for_project("proj-1")["floors"]
        self.assertEqual(got, {"floor-a": ["A.png"], "floor-b": ["B.png"]})

    def test_an_unreadable_store_reads_as_nothing_chosen(self):
        report_heatmaps.ASSIGN_PATH.parent.mkdir(parents=True, exist_ok=True)
        for broken in ("{not json", "[]", '{"projects": 3}'):
            with self.subTest(broken=broken):
                report_heatmaps.ASSIGN_PATH.write_text(broken, encoding="utf-8")
                self.assertEqual(report_heatmaps.load_assignments(),
                                 {"version": 1, "projects": {}})
        report_heatmaps.ASSIGN_PATH.write_text("{not json", encoding="utf-8")
        self.assertTrue(report_heatmaps.save_assignments("p", {"f": ["A.png"]})["ok"],
                        "a broken file is replaced by the next save, not a refusal")

    def test_a_project_with_no_id_is_refused(self):
        self.assertFalse(report_heatmaps.save_assignments("", {"f": ["A.png"]})["ok"])


class TheEndpointFindsTheOpenProject(InAScratchTree):
    def post(self, action, payload):
        r = app.test_client().post("/api/report/heatmaps/" + action, json=payload,
                                   headers={API_REQUEST_HEADER: "1"})
        try:
            ctype = r.headers.get("Content-Type", "")
            return r.status_code, (r.get_json() if "json" in ctype else r.data)
        finally:
            r.close()

    def setUp(self):
        super().setUp()
        (self.images / "Level 2.png").write_bytes(PNG)
        server._PICKED_ESX[str(self.esx)] = self.esx

    def tearDown(self):
        server._PICKED_ESX.pop(str(self.esx), None)
        super().tearDown()

    def test_a_picked_project_lists_and_serves_its_images(self):
        code, body = self.post("list", {"path": str(self.esx)})
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        self.assertEqual([e["name"] for e in body["images"]], ["Level 2.png"])
        code, data = self.post("image", {"path": str(self.esx), "file": "Level 2.png"})
        self.assertEqual((code, data), (200, PNG))

    def test_a_path_nobody_picked_is_not_believed(self):
        stranger = self.root / "Elsewhere" / "Other.esx"
        stranger.parent.mkdir()
        stranger.write_bytes(b"PK")
        (stranger.parent / "images").mkdir()
        (stranger.parent / "images" / "Secret.png").write_bytes(PNG)
        with mock.patch.object(server.report_store, "locate_project_dir",
                               return_value={"ok": False, "reason": "not_found"}):
            code, body = self.post("list", {"path": str(stranger), "name": "Other.esx"})
        self.assertFalse(body["ok"])
        self.assertEqual(body["reason"], "project_not_found")
        self.assertNotIn("images", body, "nothing of a folder nobody chose is listed")

    def test_a_dropped_project_is_found_by_name_and_size(self):
        with mock.patch.object(server.report_store, "locate_project_dir",
                               return_value={"ok": True, "dir": self.project}) as found:
            code, body = self.post("list", {"name": "Sample Site.esx", "size": 18})
        found.assert_called_once_with("Sample Site.esx", 18)
        self.assertTrue(body["ok"])

    def test_a_missing_image_is_a_sentence(self):
        code, body = self.post("image", {"path": str(self.esx), "file": "Gone.png"})
        self.assertEqual(code, 404)
        self.assertIn("Gone.png", body["error"])

    def test_the_choice_round_trips_over_http(self):
        code, body = self.post("save", {"projectId": "proj-9",
                                        "floors": {"fA": ["Level 2.png"]}})
        self.assertTrue(body["ok"])
        code, body = self.post("get", {"projectId": "proj-9"})
        self.assertEqual(body["floors"], {"fA": ["Level 2.png"]})


class TheDirectoryLookupIsStricterThanTheName(unittest.TestCase):
    def test_two_folders_of_the_same_name_are_no_answer(self):
        hits = [Path("/a/Sample Site/x.esx"), Path("/b/Sample Site/x.esx")]
        with mock.patch.object(server.report_store, "find_project_files",
                               return_value={"ok": True, "hits": hits}):
            self.assertTrue(server.report_store.locate_project_folder("x.esx")["ok"])
            got = server.report_store.locate_project_dir("x.esx")
        self.assertEqual((got["ok"], got["reason"]), (False, "ambiguous"))


# ── The page ────────────────────────────────────────────────────────────────

FIXTURE = r"""
  open();
  const IMG = { url: 'blob:heat-a', w: 1600, h: 1000 };
  E('(function (img) { _hmChosen = { fA: ["Ground Sample - Signal.png"] }; '
    + '_hmImages = { "Ground Sample - Signal.png": img }; })')(IMG);
"""


class ThePagesPrintAfterTheirFloor(ReportCase):
    def test_the_page_follows_the_floors_table_and_precedes_the_next_floor(self):
        self.run_block(FIXTURE + r"""
          document.getElementById('optCover').checked = true;
          const html = render('location', { inclOmni: true, heatmaps: true });
          els.optCover.checked = false;
          const table = html.indexOf('<table class="rep-ap-table rep-loc-table">');
          const heat = html.indexOf('Ground Sample — Heat map');
          const upper = html.indexOf('<h2 class="rep-floor-title">Upper Sample</h2>');
          check('the heat map page is printed: ' + heat, heat > 0);
          check('after the first floor table', heat > table);
          check('before the next floor', upper > heat);
          check('the exported image is the page', html.indexOf('src="blob:heat-a"') > 0);
          check('sized from the image', html.indexOf('--w:1600;--h:1000') > 0);
          check('a plan page, so it is fitted and turned like one',
                /data-page-key="heatmap-0:fA"/.test(html));
          check('the file it came from is named', html.indexOf('Ground Sample - Signal.png') > 0);
          check('one page only: the second floor chose none',
                (html.match(/<h2 class="rep-floor-title">[^<]*Heat map/g) || []).length === 1);
          check('the contents counts it', /Heat map — 1 page/.test(html));
        """)

    def test_nothing_prints_with_the_option_off(self):
        self.run_block(FIXTURE + r"""
          const html = render('location', { inclOmni: true, heatmaps: false });
          check('no heat map page', html.indexOf('Heat map') < 0);
          check('no image', html.indexOf('blob:heat-a') < 0);
        """)

    def test_an_image_that_could_not_be_read_says_why_on_its_page(self):
        self.run_block(r"""
          open();
          E('(function () { _hmChosen = { fA: ["Gone.png"] }; '
            + '_hmImages = { "Gone.png": { error: "Gone.png is no longer in the heat map folder." } }; })')();
          const html = render('location', { inclOmni: true, heatmaps: true });
          check('the reason is printed', html.indexOf('Gone.png is no longer in the heat map folder.') > 0);
          check('no broken image', html.indexOf('<img src="undefined"') < 0);
        """)


class EveryReportOffersThem(ReportCase):
    """Heat map pages are an option of every report, not of AP Installation
    alone. Each report renders them, and they come before the reference and
    notes pages that close it."""

    def test_every_report_has_the_option_and_its_button(self):
        self.run_block(r"""
          open();
          const R = E('REPORTS');
          Object.keys(R).forEach(function (key) {
            const ids = R[key].sidebar.map(function (o) { return o.id; });
            const on = ids.indexOf('heatmaps'), btn = ids.indexOf('_heatmapSetup');
            check(key + ' offers heat map pages', on !== -1);
            check(key + ' has the images button right after it', btn === on + 1);
            check(key + ' has it once', ids.lastIndexOf('heatmaps') === on);
            ['compassRef', 'apNotes'].forEach(function (later) {
              const at = ids.indexOf(later);
              if (at !== -1) check(key + ' lists it before ' + later, on < at);
            });
          });
        """)

    def test_every_report_prints_the_page_and_none_with_it_off(self):
        self.run_block(FIXTURE + r"""
          const R = E('REPORTS');
          // The audit prints only once an earlier file is chosen; the open
          // project stands in for it.
          E('(function () { baseline = proj; baselineName = "Earlier Sample.esx"; })')();
          const reached = [];
          Object.keys(R).forEach(function (key) {
            const opts = { inclOmni: true, inclDirectional: true, heatmaps: true, apNotes: 'always' };
            const html = render(key, opts);
            const heat = html.indexOf('Ground Sample — Heat map');
            reached.push(key);
            check(key + ' prints the heat map page', heat > 0);
            check(key + ' prints the exported image', html.indexOf('src="blob:heat-a"') > 0);
            check(key + ' prints it once',
                  (html.match(/<h2 class="rep-floor-title">[^<]*Heat map/g) || []).length === 1);
            const notes = html.indexOf('rep-apnotes');
            if (notes > 0) check(key + ' prints it before the AP notes pages', heat < notes);
            const off = render(key, Object.assign({}, opts, { heatmaps: false }));
            check(key + ' prints none with the option off', off.indexOf('blob:heat-a') < 0);
          });
          check('every report was rendered: ' + reached.join(','), reached.length === Object.keys(R).length);
        """)


    def test_an_image_that_arrives_later_redraws_whichever_report_is_open(self):
        """Images load after the first render, so the page shows "Loading" and
        is drawn again when the image comes. That redraw once happened in AP
        Installation only, and every other report kept the placeholder."""
        self.run_block(r"""
          open();
          const R = E('REPORTS');
          for (const key of Object.keys(R)) {
            let drawn = 0;
            E('(function (k) { currentReportId = k; currentOpts = { heatmaps: true }; '
              + 'currentStage = "review"; })')(key);
            E('(function (f) { window.renderReport = f; })')(function () { drawn++; });
            E('heatmapArrived')();
            await new Promise(function (ok) { setTimeout(ok, 5); });
            eq(key + ' is drawn again when its image arrives', drawn, 1);
          }
          E('(function () { currentReportId = "summary"; currentOpts = { heatmaps: false }; })')();
          let idle = 0;
          E('(function (f) { window.renderReport = f; })')(function () { idle++; });
          E('heatmapArrived')();
          await new Promise(function (ok) { setTimeout(ok, 5); });
          eq('a report with the option off is left alone', idle, 0);
        """)

class TheChooserReachesItsHandlers(ReportCase):
    def test_suggestions_go_to_the_longest_floor_name_and_skip_ties_and_saved_floors(self):
        self.run_block(r"""
          const s = E('suggestHeatmaps');
          const floors = [{ id: 'f1', name: 'Level 1' }, { id: 'f12', name: 'Level 12' },
                          { id: 'fr', name: 'Roof' }, { id: 'fr2', name: 'Roof' }];
          const got = s(floors, ['Level 12 Signal.png', 'level_1-signal.png',
                                 'Roof signal.png', 'Lobby.png'], {});
          eq('suggested', got, { f12: ['Level 12 Signal.png'], f1: ['level_1-signal.png'] });
          eq('a saved floor is not offered one', s(floors, ['Level 1.png'], { f1: true }), {});
        """)

    def test_add_remove_and_save_through_the_rendered_controls(self):
        self.run_block(DELEGATED_JS + r"""
          open();
          let saved = null;
          WD.api = async (route, body) => {
            if (route === 'report/heatmaps/save') { saved = body; return { ok: true, floors: body.floors }; }
            if (route === 'report/heatmaps/list') {
              return { ok: true, label: 'Sample Site/images',
                       images: [{ name: 'Ground Sample - Signal.png', bytes: 9 },
                                { name: 'Upper Sample - Signal.png', bytes: 9 },
                                { name: 'Spare.png', bytes: 9 }] };
            }
            return { ok: false };
          };
          E('(function () { settingsAvailable = true; proj.projectId = "proj-1"; '
            + 'currentReportId = "location"; currentOpts = { heatmaps: false }; })')();
          els.heatmapModal = Object.assign(els.heatmapModal || {}, { hidden: true });
          // Everything chosen is preloaded so no fetch is made.
          E('(function () { _hmImages = { "Ground Sample - Signal.png": { url: "blob:g", w: 2, h: 1 }, '
            + '"Upper Sample - Signal.png": { url: "blob:u", w: 2, h: 1 }, '
            + '"Spare.png": { url: "blob:s", w: 2, h: 1 } }; })')();

          // The option's button opens the chooser.
          const optHtml = E('renderOptHtml')({ id: '_heatmapSetup', type: 'heatmap-button',
                                               label: 'Heat map images' });
          const open1 = delegated(optHtml, 'openHeatmaps');
          check('the button names its handler', !!open1);
          await window[open1.fn].apply(null, open1.args);
          check('the chooser is shown', els.heatmapModal.hidden === false);

          let body = els.heatmapFloors.innerHTML;
          check('each floor got its suggestion: ' + body,
                body.indexOf('<b>Ground Sample - Signal.png</b>') > 0
                && body.indexOf('<b>Upper Sample - Signal.png</b>') > 0);
          check('where it looked is said', els.heatmapWhere.innerHTML.indexOf('Sample Site/images') > 0);

          // Add the spare to the first floor through the select's own handler.
          const add = delegated(body, 'heatmapAdd');
          eq('the select names its floor', add.args, ['fA']);
          window[add.fn].apply(null, add.args.concat(['Spare.png']));
          body = els.heatmapFloors.innerHTML;
          check('the spare is now on the first floor', body.indexOf('<b>Spare.png</b>') > 0);

          // Remove the upper floor's suggestion: its first Remove after the heading.
          const upper = body.slice(body.indexOf('Upper Sample</h4>'));
          const rm = delegated(upper, 'heatmapRemove');
          eq('remove names the floor and the position', rm.args, ['fB', 0]);
          window[rm.fn].apply(null, rm.args);

          // A file chosen from elsewhere is printed but not saved.
          E('(function () { _hmDraft.fA.push("chosen:1:Desk copy.png"); })')();

          await window.saveHeatmaps();
          eq('what is saved', saved, { projectId: 'proj-1',
             floors: { fA: ['Ground Sample - Signal.png', 'Spare.png'], fB: [] } });
          eq('what prints', E('_hmChosen'), {
             fA: ['Ground Sample - Signal.png', 'Spare.png', 'chosen:1:Desk copy.png'], fB: [] });
          check('choosing images turned the option on', E('currentOpts').heatmaps === true);
          check('the chooser closed', els.heatmapModal.hidden === true);
        """)

    def test_turning_the_option_on_asks_when_nothing_is_chosen(self):
        self.run_block(r"""
          open();
          E('(function () { currentReportId = "location"; currentOpts = {}; '
            + 'window.openHeatmaps = function () { window.__asked = (window.__asked || 0) + 1; }; })')();
          const box = mkEl('input');
          box.setAttribute('data-opt-id', 'heatmaps');
          box.setAttribute('data-opt-type', 'check');
          box.checked = true;
          window.setOpt(box);
          eq('asked once', window.__asked, 1);
          box.checked = false;
          window.setOpt(box);
          eq('not asked when turned off', window.__asked, 1);
        """)


class TheSettingsPageWritesTheFolder(unittest.TestCase):
    def save(self, values):
        return _units.TheSettingsPageOwnsThem.save(self, values)

    SAVE_PROBE = _units.TheSettingsPageOwnsThem.SAVE_PROBE

    def test_the_folder_is_written_trimmed(self):
        patch = self.save({"sRepHeatmapFolder": "  heat maps  "})
        self.assertEqual(patch["report"]["heatmap_folder"], "heat maps")

    def test_blank_means_images(self):
        patch = self.save({"sRepHeatmapFolder": "   "})
        self.assertEqual(patch["report"]["heatmap_folder"], "images")


if __name__ == "__main__":
    unittest.main()
