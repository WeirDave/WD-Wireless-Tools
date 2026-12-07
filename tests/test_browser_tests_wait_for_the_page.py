"""A browser test waits for the page to get somewhere, not for a number of seconds.

CI's runners are shared and their speed changes from run to run, so a test
that sleeps a fixed time and then asserts passes on a quiet runner and fails
on a busy one - in whichever module is unlucky that time. Over one week the
Windows browser jobs failed on a different unrelated test each run, and the
messages were all one fault seen from different places:

* ``'RF DESIGN REVIEW' not found in 'REPORT WILL RENDER HERE'`` - the test
  had started before the project was loaded;
* ``max() iterable argument is empty`` - it measured the sheets before they
  were laid out;
* ``Cannot read properties of null (reading 'click')`` - it clicked a tab the
  page had not drawn yet.

Each was a ``time.sleep(1.2)`` after ``driver.get`` or a ``setTimeout(.., 2500)``
inside the injected script, which are guesses about the runner. The helpers in
``tests/browsers.py`` (``wait_until``, ``REPORT_JS_HELPERS``) wait on a
condition instead.

This is a ratchet over what is left. It counts, per browser-test file, the
literal ``time.sleep(N)`` with N of half a second or more, and the literal
``setTimeout(..., N)`` of a second or more inside an injected script, and
fails if a file has more than the baseline says. **Lower a number when you
convert a file, never raise one**; a file you convert must be lowered here
too, so the gain cannot be spent again. Sleeps that are the thing under test
(a toast that must stay on screen for seven seconds, a stub that answers late
on purpose) stay in the baseline and say so where they are.

``python -m tests.test_browser_tests_wait_for_the_page --write`` rewrites the
baseline from the tests as they are.
"""
from __future__ import annotations

import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "tests"
BASELINE = TESTS / "fixed_browser_waits_baseline.json"

#: A test file drives a browser if it does any of these.
_DRIVES_A_BROWSER = re.compile(
    r"execute_script|execute_async_script|make_driver|safari_driver|webdriver\.")
_PY_SLEEP = re.compile(r"\btime\.sleep\(\s*([0-9]*\.?[0-9]+)\s*\)")
_JS_TIMER = re.compile(r"\}\s*,\s*([0-9]{4,})\s*\)")

PY_THRESHOLD_S = 0.5
JS_THRESHOLD_MS = 1000


def _code_lines(source: str):
    for line in source.splitlines():
        stripped = line.strip()
        if stripped.startswith("#") or stripped.startswith("//"):
            continue
        yield line


def count_fixed_waits(source: str) -> int:
    """How many fixed waits `source` makes: literal sleeps of 0.5 s or more and
    literal injected-script timers of a second or more."""
    n = 0
    for line in _code_lines(source):
        for m in _PY_SLEEP.finditer(line):
            if float(m.group(1)) >= PY_THRESHOLD_S:
                n += 1
        for m in _JS_TIMER.finditer(line):
            if int(m.group(1)) >= JS_THRESHOLD_MS:
                n += 1
    return n


def survey() -> dict:
    out = {}
    for path in sorted(TESTS.glob("test_*.py")):
        if path.name == Path(__file__).name:
            continue
        source = path.read_text(encoding="utf-8")
        if not _DRIVES_A_BROWSER.search(source):
            continue
        n = count_fixed_waits(source)
        if n:
            out[path.name] = n
    return out


class TheCounterSeesWhatItIsMeantTo(unittest.TestCase):
    """Without these a counter that matched nothing would make the ratchet
    below pass on an empty survey."""

    def test_a_python_sleep_of_half_a_second_or_more_is_counted(self):
        self.assertEqual(count_fixed_waits("time.sleep(1.2)\ntime.sleep(0.5)\n"), 2)

    def test_a_poll_interval_is_not(self):
        self.assertEqual(count_fixed_waits("time.sleep(0.1)\ntime.sleep(0.25)\n"), 0)

    def test_an_injected_timer_of_a_second_or_more_is_counted(self):
        self.assertEqual(count_fixed_waits("}, 2500);\n  }, 1200);\n"), 2)

    def test_a_short_injected_timer_is_not(self):
        self.assertEqual(count_fixed_waits("}, 300);\n}, 200);\n"), 0)

    def test_a_comment_is_not(self):
        self.assertEqual(count_fixed_waits("# time.sleep(1.2)\n// }, 2500);\n"), 0)

    def test_a_variable_is_not_a_literal(self):
        # A stub's deliberate delay is named, so it is not a guess.
        self.assertEqual(count_fixed_waits("time.sleep(self.delay)\n"), 0)

    def test_the_survey_finds_the_browser_tests(self):
        found = survey()
        self.assertGreater(len(found), 5, "the survey matched almost nothing")


class NoFileGainsAFixedWait(unittest.TestCase):

    def test_no_file_has_more_fixed_waits_than_the_baseline(self):
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        now = survey()
        worse = {f: (baseline.get(f, 0), n) for f, n in now.items()
                 if n > baseline.get(f, 0)}
        self.assertEqual(
            worse, {},
            "fixed waits added (file: (baseline, now)). Wait for a condition "
            "with tests/browsers.py wait_until, or REPORT_JS_HELPERS inside an "
            "injected script, instead of a number of seconds.")

    def test_a_file_that_has_been_converted_is_lowered_in_the_baseline(self):
        baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
        now = survey()
        stale = {f: (b, now.get(f, 0)) for f, b in baseline.items()
                 if now.get(f, 0) < b}
        self.assertEqual(
            stale, {},
            "fewer fixed waits than the baseline says (file: (baseline, now)). "
            "Lower the number, or run `python -m "
            "tests.test_browser_tests_wait_for_the_page --write`, so the gain "
            "cannot be spent again.")


if __name__ == "__main__":
    if "--write" in sys.argv:
        BASELINE.write_text(json.dumps(survey(), indent=2, sort_keys=True) + "\n",
                            encoding="utf-8", newline="\n")
        print("wrote", BASELINE)
    else:
        unittest.main()
