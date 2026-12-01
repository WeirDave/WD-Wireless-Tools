"""A current version is typed in one file.

The app's pages fill their version numbers from `versions.json` when they load.
README.md cannot, so `scripts/stamp_versions.py` writes them into it. A number
typed by hand into either goes stale at the next release.
"""
from __future__ import annotations

import json
import re
import shutil
import tempfile
import unittest
from contextlib import redirect_stdout
from html.parser import HTMLParser
from io import StringIO
from pathlib import Path

from scripts import stamp_versions as stamp

ROOT = Path(__file__).resolve().parent.parent
VERSIONS = json.loads((ROOT / "web" / "assets" / "versions.json").read_text(encoding="utf-8"))
README = (ROOT / "README.md").read_text(encoding="utf-8")

#: A different invented number for each, so one landing in another's place shows.
INVENTED = {key: f"90.{n}.0" for n, key in enumerate(sorted(VERSIONS))}


def cards(text):
    return dict(re.findall(r"<b>([^<]+)</b><br><sub>v([\d.]+)", text))


class TheReadmeIsWrittenFromTheVersionFile(unittest.TestCase):

    def test_the_readme_is_up_to_date(self):
        self.assertEqual(stamp.stamp_readme(README, VERSIONS), README,
                         "run: python scripts/stamp_versions.py")

    def test_every_number_lands_in_its_own_place(self):
        out = stamp.stamp_readme(README, INVENTED)
        self.assertIn(f"WIRELESS TOOLS  v{INVENTED['suite']}", out)
        self.assertEqual(cards(out), {name: INVENTED[key]
                                      for name, key in stamp.TOOL_CARDS.items()})

    def test_a_card_that_has_gone_is_an_error(self):
        broken = README.replace("<b>Report</b><br>", "<b>Reports</b><br>")
        self.assertNotEqual(broken, README)
        with self.assertRaises(stamp.StampError):
            stamp.stamp_readme(broken, VERSIONS)

    def test_a_tool_without_a_card_is_an_error(self):
        with self.assertRaises(stamp.StampError):
            stamp.stamp_readme(README, dict(VERSIONS, newtool="1.0.0"))

    def test_running_it_writes_the_file_and_check_only_reports(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        (root / "web" / "assets").mkdir(parents=True)
        (root / "web" / "assets" / "versions.json").write_text(
            json.dumps(INVENTED), encoding="utf-8")
        before = README.replace("\n", "\r\n").encode("utf-8")
        (root / "README.md").write_bytes(before)
        with redirect_stdout(StringIO()):
            self.assertEqual(stamp.main(["--check"], root=root), 1)
            self.assertEqual((root / "README.md").read_bytes(), before)
            self.assertEqual(stamp.main([], root=root), 0)
            self.assertEqual(stamp.main(["--check"], root=root), 0)
        after = (root / "README.md").read_bytes()
        self.assertEqual(after.count(b"\r\n"), before.count(b"\r\n"))
        self.assertEqual(cards(after.decode("utf-8"))["Report"], INVENTED["report"])


class _VersionSlots(HTMLParser):
    def __init__(self):
        super().__init__()
        self.slots = []
        self._open = None

    def handle_starttag(self, tag, attrs):
        key = dict(attrs).get("data-ver")
        if key is not None:
            self._open = [key, ""]
            self.slots.append(self._open)

    def handle_endtag(self, tag):
        self._open = None

    def handle_data(self, data):
        if self._open is not None:
            self._open[1] += data


class ThePagesTypeNoVersion(unittest.TestCase):

    def test_every_version_slot_is_empty_until_the_page_fills_it(self):
        seen, unknown, typed = 0, [], []
        for page in sorted((ROOT / "web").glob("*.html")):
            parser = _VersionSlots()
            parser.feed(page.read_text(encoding="utf-8"))
            for key, text in parser.slots:
                seen += 1
                if key not in VERSIONS:
                    unknown.append((page.name, key))
                if re.search(r"\d+\.\d+", text):
                    typed.append((page.name, key, text.strip()))
        self.assertEqual(unknown, [], "slots naming nothing in versions.json")
        self.assertEqual(typed, [], "slots with a version typed into them")
        self.assertGreater(seen, len(VERSIONS))


if __name__ == "__main__":
    unittest.main()
