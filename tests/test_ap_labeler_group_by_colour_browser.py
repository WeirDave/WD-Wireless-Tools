"""AP Labeler's "Group by colour" box, clicked in real browsers.

The sorting itself is covered in Node (test_ap_labeler_group_by_colour.py).
This is the page: the box takes a click and renumbers with the direction
chosen above it, Manual greys it with the reason, the lock on "Restart each
floor" follows it, and a pattern saved when grouping was an entry in the
Ordering list still comes back grouped.

Served by ``http.server`` over ``web/``, never ``server.py``. The project is
invented: two floors of three rows by three, the middle column blue.
"""
from __future__ import annotations

from tests import browsers as _browsers

import base64
import io
import json
import unittest
import zipfile

from tests.test_ap_labeler_second_project_browser import (
    FLOORS, HAVE_SELENIUM, PLAN_SVG, _InABrowser, _StubApi,
)

try:  # pragma: no cover - availability varies by machine
    from selenium.webdriver.common.by import By
    from selenium.webdriver.support.ui import Select
except ImportError:  # pragma: no cover
    pass


def _esx() -> bytes:
    aps = []
    for fid, _ in FLOORS:
        for r, y in enumerate((100, 300, 500)):
            for c, x in enumerate((100, 400, 700)):
                aps.append({"id": f"{fid}-{r}{c}", "name": f"AP-{fid}-{r}{c}",
                            "color": "#0068FF" if c == 1 else "#FF8500",
                            "location": {"floorPlanId": fid,
                                         "coord": {"x": x, "y": y}}})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("floorPlans.json", json.dumps({"floorPlans": [
            {"id": f, "name": nm, "width": 800, "height": 600, "imageId": "i" + f}
            for f, nm in FLOORS]}))
        z.writestr("images.json", json.dumps({"images": [
            {"id": "i" + f, "imageFormat": "SVG"} for f, _ in FLOORS]}))
        for f, _ in FLOORS:
            z.writestr("image-i" + f, PLAN_SVG)
        z.writestr("accessPoints.json", json.dumps({"accessPoints": aps}))
        z.writestr("project.json", json.dumps({"project": {"name": "Invented"}}))
    return buf.getvalue()


class _NoWait(_StubApi):
    delay = 0


#: The first floor's AP ids in the order they are numbered.
ORDER_JS = """
return window.__aprename.getState().preview
  .filter(function (it) { return it.floorId === 'fa'; })
  .sort(function (a, b) { return a.num - b.num; })
  .map(function (it) { return it.ap.id.slice(3); }).join(' ');
"""


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class GroupByColourTests(_InABrowser, unittest.TestCase):
    stub = _NoWait

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.project = base64.b64encode(_esx()).decode("ascii")

    def _ready(self, driver):
        self._open(driver, self.project, "invented-site.esx")

    def _pick(self, driver, order):
        Select(driver.find_element(By.ID, "arOrder")).select_by_value(order)

    def _tick(self, driver):
        box = driver.find_element(By.ID, "arGroupColor")
        driver.execute_script("arguments[0].scrollIntoView({block: 'center'})", box)
        box.click()

    def test_the_direction_still_applies_when_grouped(self):
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                self._ready(driver)
                self._pick(driver, "row-rtl")
                self.assertEqual(driver.execute_script(ORDER_JS),
                                 "02 01 00 12 11 10 22 21 20")
                self._tick(driver)
                # Blue is first alphabetically: its column, then the oranges.
                self.assertEqual(driver.execute_script(ORDER_JS),
                                 "01 11 21 02 00 12 10 22 20")
                self.assertTrue(driver.find_element(By.ID, "arColorPanel").is_displayed())
                self._pick(driver, "col-btt")
                self.assertEqual(driver.execute_script(ORDER_JS),
                                 "21 11 01 20 10 00 22 12 02")

    def test_manual_greys_the_box_and_says_why(self):
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                self._ready(driver)
                self._tick(driver)
                self._pick(driver, "manual")
                box = driver.find_element(By.ID, "arGroupColor")
                note = driver.find_element(By.ID, "arGroupColorNote")
                self.assertFalse(box.is_enabled())
                self.assertIn("Manual", note.text)
                self.assertFalse(driver.find_element(By.ID, "arColorPanel").is_displayed())
                self._pick(driver, "row-ltr")
                self.assertTrue(box.is_enabled() and box.is_selected())

    def test_the_per_floor_lock_follows_the_box(self):
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                self._ready(driver)
                self._tick(driver)
                through = driver.find_element(By.CSS_SELECTOR, '[data-nest="color"]')
                driver.execute_script("arguments[0].scrollIntoView({block: 'center'}); "
                                      "arguments[0].click()", through)
                per_floor = driver.find_element(By.CSS_SELECTOR, '[data-scope="perFloor"]')
                self.assertFalse(per_floor.is_enabled())
                self._tick(driver)
                self.assertTrue(per_floor.is_enabled())
                driver.execute_script("arguments[0].click()", per_floor)
                self._tick(driver)
                self.assertFalse(per_floor.is_enabled())
                self.assertIn("active", driver.find_element(
                    By.CSS_SELECTOR, '[data-scope="all"]').get_attribute("class"))


class _SavedTheOldWay(_NoWait):
    def do_POST(self):
        if self.path == "/api/settings/get":
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            return self._json({"ok": True, "settings": {"aprename": {"defaults": {
                "order": "by-color", "colorOrder": ["orange", "blue"]}}}})
        return super().do_POST()


@unittest.skipUnless(HAVE_SELENIUM, "selenium is not installed")
class APatternSavedBeforeStillGroupsTests(_InABrowser, unittest.TestCase):
    stub = _SavedTheOldWay

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.project = base64.b64encode(_esx()).decode("ascii")

    def test_it_comes_back_ticked_with_nearest_neighbour_and_its_colour_order(self):
        for kind, driver in self._each_browser():
            with self.subTest(browser=kind):
                # Saved settings arrive before a project is dropped, as in use.
                _browsers.wait_until(
                    driver, "var b = document.getElementById('arGroupColor');"
                            "return !!b && b.checked;", "the saved default to arrive")
                self._open(driver, self.project, "invented-site.esx")
                self.assertEqual(Select(driver.find_element(By.ID, "arOrder"))
                                 .first_selected_option.get_attribute("value"), "proximity")
                self.assertTrue(driver.find_element(By.ID, "arGroupColor").is_selected())
                order = driver.execute_script(ORDER_JS).split(" ")
                self.assertEqual([k[1] for k in order[-3:]], ["1", "1", "1"], order)


if __name__ == "__main__":
    unittest.main()
