"""CI runs the browser tests once, and runs the rest of the suite in parallel.

Both changes shorten the wait for a release, and each can break something
worth more than the minutes saved. So every test here runs the real thing:
the workflow's switch is evaluated for every matrix combination,
`tests.browsers` is asked about a browser that really is on `PATH`, and
`scripts/run_tests.py` is run against modules written here.

* **The browser tests still run, each browser exactly once.** They are the
  suite's standard of proof, and they have already been silently absent from
  CI once, for four releases. The suite jobs switch them off, which is only
  safe while the browser jobs, taken together, drive each browser once.
* **A parallel run still isolates the user directory.** Under `discover`,
  `test_0_user_dir_isolation.py` does that by sorting first. A module run on
  its own gets no such ordering, so the runner has to supply it, and a lapse
  would point the suite at his real `~/.wd_wireless_tools`.
* **A failing, crashing or hung module fails the run.** A runner that
  reported green over a module it never finished would be worse than the
  slow one it replaced.
* **Browser modules go first; the first runs alone**, then no more than the
  limit run at once, and everything else runs alongside them.
"""
from __future__ import annotations

import ast
import contextlib
import io
import os
import re
import shutil
import stat
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import scripts.run_tests as run_tests  # noqa: E402
from tests import browsers  # noqa: E402
from tests.test_ci_runs_the_node_tests import workflow_steps  # noqa: E402
from tools import user_dir as ud  # noqa: E402

WORKFLOW = ROOT / ".github" / "workflows" / "tests.yml"
#: Every job that needs a Mac, in a run of its own.
MAC_WORKFLOW = ROOT / ".github" / "workflows" / "mac-tests.yml"


def _jobs(text: str) -> dict[str, list[str]]:
    """Each job in the workflow, as its lines with comments dropped."""
    lines = [l for l in text.splitlines() if not l.lstrip().startswith("#")]
    at = lines.index("jobs:")
    jobs: dict[str, list[str]] = {}
    name = None
    for line in lines[at + 1:]:
        m = re.match(r"^  ([\w-]+):\s*$", line)
        if m:
            name = m.group(1)
            jobs[name] = []
        elif name and line.strip():
            jobs[name].append(line)
    return jobs


def _triggers(text: str) -> dict[str, list[str]]:
    """Each event under `on:`, with the filters it carries."""
    events: dict[str, list[str]] = {}
    inside, name = False, None
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line.startswith(" "):
            inside = line.rstrip() == "on:"
            continue
        if not inside:
            continue
        m = re.match(r"^  ([\w-]+):\s*$", line)
        if m:
            name = m.group(1)
            events[name] = []
        else:
            events[name].append(line.strip())
    return events


def _value(block: list[str], key: str) -> str | None:
    for line in block:
        m = re.match(rf"^\s+{re.escape(key)}:\s*(.*?)\s*$", line)
        if m:
            return m.group(1).strip("'\"")
    return None


def _matrix(block: list[str]) -> dict[str, list[str]]:
    """The lists of the matrix."""
    out, inside = {}, False
    for line in block:
        if re.match(r"^\s+matrix:\s*$", line):
            inside = True
            continue
        if inside:
            m = re.match(r"^\s{8}([\w-]+):\s*\[(.*)\]\s*$", line)
            if not m:
                break
            out[m.group(1)] = [v.strip().strip("'\"")
                               for v in m.group(2).split(",")]
    return out


def _resolve(value: str | None, combo: dict) -> str | None:
    """A literal, or `${{ matrix.x }}` - the only two shapes allowed here."""
    if value is None:
        return None
    m = re.fullmatch(r"\$\{\{\s*matrix\.([\w-]+)\s*\}\}", value)
    if m:
        return combo[m.group(1)]
    if "${{" in value:
        raise AssertionError(f"cannot evaluate {value!r}")
    return value


def _runs(text: str) -> list[dict]:
    """One entry per job the workflow will start: its name, the runner it
    lands on, the browser switch, and which browsers it may drive."""
    out = []
    for name, block in _jobs(text).items():
        matrix = _matrix(block)
        combos = [{}]
        for key, values in matrix.items():
            combos = [dict(c, **{key: v}) for c in combos for v in values]
        for combo in combos:
            switch = _resolve(_value(block, "WD_BROWSER_TESTS"), combo)
            only = _resolve(_value(block, "WD_BROWSERS"), combo)
            browsers_ = ({b.strip() for b in only.split(",")} if only
                         else {"firefox", "chrome", "edge"})
            out.append({"job": name, "combo": combo,
                        "runs_on": _resolve(_value(block, "runs-on"), combo),
                        "switch": switch, "browsers": browsers_})
    return out


class EachBrowserIsTestedExactlyOnce(unittest.TestCase):
    """Both workflows, expanded job by job and combination by combination."""

    def setUp(self):
        self.windows = _runs(WORKFLOW.read_text(encoding="utf-8"))
        self.mac = _runs(MAC_WORKFLOW.read_text(encoding="utf-8"))
        self.runs = self.windows + self.mac

    def test_the_jobs_were_read(self):
        """Every assertion below is vacuous over an empty list."""
        self.assertEqual({r["job"] for r in self.windows}, {"test", "browsers"})
        self.assertEqual({r["job"] for r in self.mac}, {"test", "safari"})
        for runs in (self.windows, self.mac):
            self.assertEqual(sum(r["job"] == "test" for r in runs), 2, runs)

    def test_a_missing_mac_cannot_redden_the_tests_run(self):
        """GitHub cancels a job that waits 15 minutes for a Mac, and one
        cancelled job makes its whole run red. So no job in `tests.yml` may
        need a Mac, and every job in the other file does."""
        self.assertEqual({r["runs_on"] for r in self.windows}, {"windows-latest"})
        for r in self.mac:
            self.assertTrue(r["runs_on"].startswith("macos-"), r)

    def test_a_mac_test_that_fails_is_not_hidden(self):
        """The split is there so that nothing has to be ignored."""
        for path in (WORKFLOW, MAC_WORKFLOW):
            for name, block in _jobs(path.read_text(encoding="utf-8")).items():
                self.assertIsNone(_value(block, "continue-on-error"),
                                  "%s: %s" % (path.name, name))

    def test_both_run_on_the_same_pushes_and_pull_requests(self):
        on_main = ["branches: [main]"]
        for path in (WORKFLOW, MAC_WORKFLOW):
            events = _triggers(path.read_text(encoding="utf-8"))
            self.assertEqual(events.get("push"), on_main, path.name)
            self.assertEqual(events.get("pull_request"), on_main, path.name)

    def test_the_mac_runs_the_same_suite_as_windows(self):
        """Two copies of one list of steps, so a change to one that misses the
        other is caught here. Steps start at the same line in both."""
        def steps(path):
            block = _jobs(path.read_text(encoding="utf-8"))["test"]
            return block[block.index("    steps:"):]
        self.assertEqual(steps(WORKFLOW), steps(MAC_WORKFLOW))
        pythons = [_matrix(_jobs(p.read_text(encoding="utf-8"))["test"])
                   for p in (WORKFLOW, MAC_WORKFLOW)]
        self.assertEqual(pythons[0], pythons[1])

    def test_every_job_says_on_or_off(self):
        """An empty value reads as "on" to `tests.browsers`, so a missing
        switch would quietly put the browsers back in every suite job."""
        for r in self.runs:
            self.assertIn(r["switch"], ("on", "off"), r)

    def test_the_suite_jobs_drive_no_browser(self):
        for r in self.runs:
            if r["job"] == "test":
                self.assertEqual(r["switch"], "off", r)

    def test_each_browser_is_driven_by_exactly_one_job(self):
        driven = [b for r in self.runs if r["switch"] == "on"
                  for b in r["browsers"]]
        self.assertEqual(sorted(driven), ["chrome", "edge", "firefox", "safari"],
                         self.runs)

    def test_every_job_that_drives_a_browser_is_on_windows_but_safari(self):
        """What he runs, and where a browser difference would matter to him.
        Safari exists only on macOS, so its job is the one exception."""
        for r in self.runs:
            if r["switch"] != "on":
                continue
            want = "macos-15" if r["browsers"] == {"safari"} else "windows-latest"
            self.assertEqual(r["runs_on"], want, r)


class TheSafariJobCannotPassByDrivingNothing(unittest.TestCase):
    """Safari is opt-in, so a job that asks for it has to be able to fail.

    Safari is not in `triple()`: every test module builds its drivers from
    that list and falls through to Edge for a name it does not know, so
    listing it there would start Edge under Safari's name. It is requested by
    `WD_BROWSERS` instead, and the job names the modules that handle it.
    """

    def setUp(self):
        text = MAC_WORKFLOW.read_text(encoding="utf-8")
        self.block = _jobs(text)["safari"]
        self.script = "\n".join(self.block)

    def test_the_job_asks_for_safari_and_for_nothing_else(self):
        self.assertEqual(_value(self.block, "WD_BROWSERS"), "safari")
        self.assertEqual(_value(self.block, "WD_BROWSER_TESTS"), "on")

    def test_it_enables_safaris_webdriver_before_it_runs_anything(self):
        enable = self.script.index("safaridriver --enable")
        self.assertLess(enable, self.script.index("scripts/run_tests.py"))

    def test_it_runs_every_browser_module_rather_than_a_list_that_can_go_stale(self):
        run = re.search(r"python scripts/run_tests\.py(.*)$", self.script, re.M)
        self.assertIsNotNone(run, self.script)
        self.assertIn("--browsers-only", run.group(1))
        self.assertEqual([w for w in run.group(1).split() if not w.startswith("-")], [],
                         "naming modules here would leave every other browser "
                         "module untested in Safari without anyone deciding that")

    def test_safari_is_never_part_of_the_default_list(self):
        self.assertEqual([k for k, _ in browsers.triple()],
                         ["firefox", "chrome", "edge"])
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(browsers.ONLY, None)
            self.assertFalse(browsers.safari_requested())
            self.assertFalse(browsers.safari_available())
            self.assertNotIn("safari", browsers.available())

    def test_asking_for_it_is_what_requests_it(self):
        with mock.patch.dict(os.environ, {browsers.SWITCH: "on",
                                          browsers.ONLY: "safari"}):
            self.assertTrue(browsers.safari_requested())
        with mock.patch.dict(os.environ, {browsers.SWITCH: "on",
                                          browsers.ONLY: "firefox,chrome"}):
            self.assertFalse(browsers.safari_requested())
        with mock.patch.dict(os.environ, {browsers.SWITCH: "off",
                                          browsers.ONLY: "safari"}):
            self.assertFalse(browsers.safari_requested())

    def test_it_is_available_only_on_a_mac_with_the_driver_present(self):
        env = {browsers.SWITCH: "on", browsers.ONLY: "safari"}
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(Path, "is_file", return_value=True):
            with mock.patch.object(sys, "platform", "darwin"):
                self.assertTrue(browsers.safari_available())
            with mock.patch.object(sys, "platform", "win32"):
                self.assertFalse(browsers.safari_available())
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(sys, "platform", "darwin"), \
                mock.patch.object(Path, "is_file", return_value=False):
            self.assertFalse(browsers.safari_available())
            self.assertIn(browsers.SAFARIDRIVER, browsers.why_missing())

    def test_a_run_that_asked_for_safari_and_cannot_start_it_fails_before_running_anything(self):
        """The failure the whole job exists to prevent: green with Safari
        never started. The runner is called in this process with Safari asked
        for and not drivable, so nothing is launched even on a Mac."""
        import io
        import contextlib
        err = io.StringIO()
        with mock.patch.dict(os.environ, {browsers.SWITCH: "on",
                                          browsers.ONLY: "safari"}), \
                mock.patch.object(browsers, "safari_available", return_value=False), \
                contextlib.redirect_stderr(err):
            code = run_tests.main(["--browsers-only"])
        self.assertEqual(code, 1)
        self.assertIn("Safari", err.getvalue())

    @staticmethod
    def _verbose(passed, skipped_classes=0, failed=0, skipped_tests=0):
        """Output as `unittest -v` writes it: one line per test, a class-level
        skip per browser the module could not drive, then the summary."""
        lines = ["test_%d (m.T.test_%d) ... ok" % (i, i) for i in range(passed)]
        lines += ["test_s%d (m.T.test_s%d) ... skipped 'too small'" % (i, i)
                  for i in range(skipped_tests)]
        lines += ["setUpClass (m.B%d) ... skipped 'not installed here'" % i
                  for i in range(skipped_classes)]
        lines += ["test_f%d (m.T.test_f%d) ... FAIL" % (i, i) for i in range(failed)]
        ran = passed + skipped_tests + failed
        skipped = skipped_classes + skipped_tests
        tail = "OK" if not failed else "FAILED (failures=%d)" % failed
        if skipped:
            tail += " (skipped=%d)" % skipped
        return ("\n".join(lines) + "\n" + "-" * 70
                + "\nRan %d tests in 1s\n\n%s\n" % (ran, tail))

    def test_a_module_that_skipped_every_test_did_not_drive_safari(self):
        def result(name, output, code=0):
            return run_tests.Result(name, code, output, 1.0)
        ran_one = result("a", self._verbose(1, skipped_classes=2))
        skipped_all = result("b", self._verbose(0, skipped_tests=3))
        failed = result("c", self._verbose(2, failed=1), code=1)
        self.assertEqual(run_tests.drove_nothing([ran_one, skipped_all, failed]), ["b"])

    def test_three_class_skips_do_not_hide_the_safari_tests_that_passed(self):
        """Two modules ran 2 and 3 Safari tests, passed them, and were flagged
        because the three browsers they cannot drive count three skips and
        `skipped >= ran` compared the two."""
        r = run_tests.Result("m", 0, self._verbose(2, skipped_classes=3), 1.0)
        self.assertEqual((r.ran, r.skipped, r.passed), (2, 3, 2))
        self.assertEqual(run_tests.drove_nothing([r]), [])

    def test_a_warning_inside_a_test_does_not_hide_that_it_passed(self):
        """Safari run 4: 18 modules ran 1-9 tests, skipped none, exited 0, and
        were reported as driving nothing. A warning printed mid-test puts the
        `ok` on a line of its own, so no line ended in `... ok`."""
        noisy = ("test_a (m.T.test_a) ... /x/y.py:1: ResourceWarning: unclosed\n"
                 "  conn = open()\nok\n"
                 "test_b (m.T.test_b) ... ok\n"
                 + "-" * 70 + "\nRan 2 tests in 1s\n\nOK\n")
        r = run_tests.Result("m", 0, noisy, 1.0)
        self.assertEqual((r.ran, r.skipped, r.passed), (2, 0, 2))
        self.assertEqual(run_tests.drove_nothing([r]), [])
        bare = run_tests.Result(
            "n", 0, "-" * 70 + "\nRan 5 tests in 1s\n\nOK\n", 1.0)
        self.assertEqual(bare.passed, 5)

    def test_a_module_that_ran_no_test_at_all_did_not_drive_safari(self):
        """A class skipped in setUpClass because the driver would not start
        reports `0 tests, 3 skipped` and exits 0. Three modules did, on the
        first full Safari run, and were counted as passing."""
        skipped_class = run_tests.Result(
            "d", 0, self._verbose(0, skipped_classes=3), 0.1)
        self.assertEqual((skipped_class.ran, skipped_class.skipped), (0, 3))
        self.assertEqual(run_tests.drove_nothing([skipped_class]), ["d"])

    def test_a_failing_modules_output_is_not_buried_in_access_lines(self):
        noisy = ('.127.0.0.1 - - [06/Oct/2026 14:56:22] "GET /plantrim HTTP/1.1" 200 -\n'
                 '127.0.0.1 - - [06/Oct/2026 14:56:22] "GET /x.js HTTP/1.1" 200 -\n'
                 'FAIL: test_a (m.T.test_a)\n'
                 'AssertionError: 41 != 50\n')
        self.assertEqual(run_tests.without_access_log(noisy),
                         '.\nFAIL: test_a (m.T.test_a)\nAssertionError: 41 != 50')

    def test_no_module_builds_drivers_or_classes_without_a_slot_for_safari(self):
        """Ten modules built one test class per browser from `BROWSERS[0..2]`
        and gave Safari none, so each reported `0 tests, 3 skipped` and passed.
        A module that lists the three has to list a fourth when one is asked
        for, and a driver builder that knows Firefox has to know Safari."""
        offenders = []
        for f in sorted((ROOT / "tests").glob("test_*.py")):
            text = f.read_text(encoding="utf-8")
            if f.name == Path(__file__).name:
                continue
            if "BROWSERS[2]" in text and not ("BROWSERS[3]" in text
                                              or "triple()[3]" in text):
                offenders.append(f.name + ": classes for three browsers only")
            if 'if kind == "firefox":' in text and 'kind == "safari"' not in text:
                offenders.append(f.name + ": a driver builder without Safari")
        self.assertEqual(offenders, [])

    def test_every_module_left_out_of_safari_exists_and_says_why(self):
        mods = set(run_tests.discover([]))
        self.assertTrue(browsers.SAFARI_NOT_APPLICABLE)
        for name, why in browsers.SAFARI_NOT_APPLICABLE.items():
            self.assertIn(name, mods, name)
            self.assertGreater(len(why.split()), 2, (name, why))

    def test_safari_is_a_fourth_browser_only_when_asked_for(self):
        with mock.patch.dict(os.environ, {browsers.SWITCH: "on",
                                          browsers.ONLY: "safari"}):
            with mock.patch.object(browsers, "safari_available", return_value=False):
                self.assertEqual([k for k, _ in browsers.triple()],
                                 ["firefox", "chrome", "edge", "safari"])
                self.assertEqual(browsers.triple()[-1][1], browsers.NOT_INSTALLED)
            with mock.patch.object(browsers, "safari_available", return_value=True):
                self.assertEqual(browsers.triple()[-1],
                                 ("safari", browsers.SAFARIDRIVER))
                self.assertIn("safari", browsers.available())

    def test_a_module_that_gets_its_browser_from_browsers_py_is_found(self):
        """`test_cloud_name_colours` and `test_modal_buttons_have_room` moved
        to `browsers.make_driver` and no longer import selenium. A detector
        that reads only imports would have dropped both from every browser
        job and left them skipping silently on every runner."""
        for name in ("test_cloud_name_colours", "test_modal_buttons_have_room"):
            self.assertTrue(run_tests.uses_a_browser(name), name)
        for call in ("_browsers.make_driver(k, b)", "_browsers.safari_driver()",
                     "make_driver(k, b)"):
            self.assertTrue(run_tests._drives_a_browser(ast.parse(call)), call)
        self.assertFalse(run_tests._drives_a_browser(
            ast.parse("_browsers.triple()\nx = make_driver_notes()")))

    def test_the_four_browser_modules_that_ran_in_no_job_are_found(self):
        """`from tests.x import HAVE_SELENIUM, _driver` is a browser module.
        The detector read only `import selenium` and `HAVE_SELENIUM =`, so
        these four were in neither the suite jobs (browsers off) nor the
        browser jobs (modules the detector returns)."""
        for name in ("test_cloud_merge_conflict_choice_is_visible_browser",
                     "test_cloud_other_owner_is_one_colour",
                     "test_cloud_reads_at_arms_length_browser",
                     "test_settings_links_land_on_their_section_browser"):
            self.assertTrue(run_tests.uses_a_browser(name), name)


class TheSwitchReachesEveryBrowserTest(unittest.TestCase):
    """Driven with a browser that really is on `PATH`, so a switch that
    did nothing would be seen finding it."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bindir = Path(tmp.name)
        for name in ("firefox", "firefox.bat"):
            f = bindir / name
            f.write_text("#!/bin/sh\n", encoding="utf-8")
            f.chmod(f.stat().st_mode | stat.S_IXUSR)
        self.path = str(bindir) + os.pathsep + os.environ.get("PATH", "")

    def test_with_the_switch_unset_the_browser_is_found(self):
        env = {k: v for k, v in os.environ.items() if k != browsers.SWITCH}
        env["PATH"] = self.path
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertTrue(browsers.installed("firefox"))

    def test_switched_off_no_browser_is_found(self):
        with mock.patch.dict(os.environ, {"PATH": self.path,
                                          browsers.SWITCH: "off"}):
            self.assertEqual(browsers.available(), [])
            for kind, binary in browsers.triple():
                self.assertFalse(Path(binary).exists(), kind)
            self.assertIn(browsers.SWITCH, browsers.why_missing())

    def test_a_browser_left_out_of_the_list_is_not_found(self):
        with mock.patch.dict(os.environ, {"PATH": self.path,
                                          browsers.SWITCH: "on",
                                          browsers.ONLY: "chrome"}):
            self.assertFalse(browsers.installed("firefox"))
            self.assertIn(browsers.ONLY, browsers.why_missing())

    def test_a_browser_in_the_list_is_found(self):
        with mock.patch.dict(os.environ, {"PATH": self.path,
                                          browsers.SWITCH: "on",
                                          browsers.ONLY: "firefox"}):
            self.assertTrue(browsers.installed("firefox"))

    def test_on_means_on(self):
        with mock.patch.dict(os.environ, {"PATH": self.path,
                                          browsers.SWITCH: "on"}):
            self.assertTrue(browsers.installed("firefox"))


class TheSuiteStepUsesTheRunner(unittest.TestCase):

    def test_the_safety_suite_step_runs_the_parallel_runner(self):
        steps = {s.get("name"): s for s in workflow_steps(WORKFLOW)}
        self.assertIn("Run safety suite", steps)
        self.assertEqual(steps["Run safety suite"].get("run"),
                         "python scripts/run_tests.py")

    def test_the_browser_jobs_run_only_the_browser_modules(self):
        steps = {s.get("name"): s for s in workflow_steps(WORKFLOW)}
        self.assertEqual(steps["Run browser tests"].get("run"),
                         "python scripts/run_tests.py --browsers-only")

    def test_browsers_only_selects_exactly_the_browser_modules(self):
        """Run through `main`, so the flag is proved to reach the queue."""
        seen = []
        with mock.patch.object(run_tests, "run_all",
                               lambda mods, *a, **k: seen.extend(mods) or []), \
                contextlib.redirect_stdout(io.StringIO()):
            run_tests.main(["--browsers-only"])
        self.assertTrue(seen)
        self.assertEqual(sorted(seen), sorted(
            m for m in run_tests.discover() if run_tests.uses_a_browser(m)))

    def test_the_runner_finds_every_test_file(self):
        """`discover` runs every `test_*.py`; a runner that found fewer
        would drop them without failing."""
        self.assertEqual(run_tests.discover(),
                         sorted(p.stem for p in (ROOT / "tests").glob("test_*.py")))


class TheRunnerTests(unittest.TestCase):
    """`scripts/run_tests.py` against modules written here."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "tests").mkdir()
        (self.root / "tests" / "__init__.py").write_text("", encoding="utf-8")
        self.log = self.root / "log"
        self.log.mkdir()

    def _module(self, name: str, body: str) -> str:
        (self.root / "tests" / f"{name}.py").write_text(
            textwrap.dedent(body), encoding="utf-8")
        return name

    def _run(self, modules, jobs=4, timeout=run_tests.MODULE_TIMEOUT,
             browser_jobs=None):
        out = io.StringIO()
        results = run_tests.run_all(modules, jobs, False, {}, out=out,
                                    root=self.root, timeout=timeout,
                                    browser_jobs=browser_jobs)
        return {r.module: r for r in results}, out.getvalue()

    def _recorder(self, name: str, sleep: float, browser: bool) -> str:
        marker = "HAVE_SELENIUM = False  # stands in for a browser test" \
            if browser else ""
        return self._module(name, f"""
            {marker}
            import os, time, unittest
            from pathlib import Path

            class T(unittest.TestCase):
                def test_it(self):
                    log = Path({str(self.log)!r})
                    (log / "{name}.start").write_text(repr(time.time()))
                    time.sleep({sleep})
                    (log / "{name}.end").write_text(repr(time.time()))
                    (log / "{name}.dir").write_text(os.environ["WD_USER_DIR"])
            """)

    def _span(self, name: str) -> tuple[float, float]:
        return (float((self.log / f"{name}.start").read_text()),
                float((self.log / f"{name}.end").read_text()))

    def test_every_module_gets_its_own_user_directory(self):
        mods = [self._recorder(f"test_m{i}", 0, False) for i in range(3)]
        results, _ = self._run(mods)
        self.assertTrue(all(r.ok for r in results.values()), results)
        dirs = [Path((self.log / f"{m}.dir").read_text()) for m in mods]
        self.assertEqual(len(set(dirs)), 3, dirs)
        for d in dirs:
            self.assertNotEqual(d, ud.DEFAULT)
            self.assertNotEqual(d.parent, ud.DEFAULT)
            self.assertFalse(d.exists(), "the run left %s behind" % d)

    def test_a_directory_set_by_the_caller_is_not_the_one_used(self):
        """Even with `WD_USER_DIR` already pointing somewhere, each module
        gets a fresh one - two modules sharing a directory can see each
        other's writes."""
        mod = self._recorder("test_given", 0, False)
        with mock.patch.dict(os.environ, {"WD_USER_DIR": str(self.root)}):
            self._run([mod])
        self.assertNotEqual(
            Path((self.log / "test_given.dir").read_text()), self.root)

    def test_modules_run_at_the_same_time(self):
        mods = [self._recorder(f"test_p{i}", 1.0, False) for i in range(2)]
        self._run(mods)
        (a0, a1), (b0, b1) = self._span(mods[0]), self._span(mods[1])
        self.assertLess(max(a0, b0), min(a1, b1),
                        "the two modules ran one after the other")

    @staticmethod
    def _overlap(a, b) -> bool:
        return max(a[0], b[0]) < min(a[1], b[1])

    def test_with_one_browser_job_no_two_browser_modules_overlap(self):
        mods = [self._recorder(f"test_b{i}", 0.7, True) for i in range(3)]
        mods.append(self._recorder("test_plain", 0.7, False))
        results, _ = self._run(mods, browser_jobs=1)
        self.assertTrue(all(r.ok for r in results.values()), results)
        spans = sorted(self._span(m) for m in mods[:3])
        for (_, end), (start, _) in zip(spans, spans[1:]):
            self.assertLessEqual(end, start, spans)
        plain = self._span("test_plain")
        self.assertTrue(any(self._overlap(plain, s) for s in spans),
                        "a plain module waited for the browser modules")

    def test_the_first_browser_module_runs_alone(self):
        """Selenium Manager fetches drivers on first use; nothing else that
        drives a browser may start until that first one is done."""
        mods = [self._recorder(f"test_b{i}", 0.7, True) for i in range(3)]
        results, _ = self._run(mods, browser_jobs=3)
        self.assertTrue(all(r.ok for r in results.values()), results)
        spans = sorted(self._span(m) for m in mods)
        first_end = spans[0][1]
        for start, _ in spans[1:]:
            self.assertGreaterEqual(start, first_end, spans)

    def test_after_the_first_they_share_the_runner(self):
        mods = [self._recorder(f"test_b{i}", 1.0, True) for i in range(3)]
        self._run(mods, jobs=4, browser_jobs=2)
        spans = sorted(self._span(m) for m in mods)
        self.assertTrue(self._overlap(spans[1], spans[2]),
                        "browser modules still ran one at a time: %s" % spans)

    def test_never_more_browser_modules_than_the_limit(self):
        mods = [self._recorder(f"test_b{i}", 0.8, True) for i in range(5)]
        self._run(mods, jobs=4, browser_jobs=2)
        spans = [self._span(m) for m in mods]
        for t in sorted({s for s, _ in spans}):
            running = sum(1 for s, e in spans if s <= t < e)
            self.assertLessEqual(running, 2, spans)

    def test_browser_modules_are_queued_first(self):
        got = run_tests.order(["test_a", "test_b_browser", "test_c"],
                              {"test_a": 90.0, "test_b_browser": 1.0},
                              lambda m: m.endswith("browser"))
        self.assertEqual(got[0], "test_b_browser")

    def test_saying_the_word_is_not_driving_a_browser(self):
        """This file names selenium in prose; it must not be queued, and
        serialised, as though it opened one."""
        self.assertFalse(run_tests.uses_a_browser(Path(__file__).stem))
        self.assertTrue(run_tests.uses_a_browser("test_dev_toolbar_browser"))
        self.assertTrue(run_tests.uses_a_browser(
            "test_combined_sections_browser"))

    def test_a_failing_module_fails_and_its_output_is_printed(self):
        mod = self._module("test_red", """
            import unittest
            class T(unittest.TestCase):
                def test_it(self):
                    self.assertEqual(1, 2, "the deliberate failure")
            """)
        results, out = self._run([mod])
        self.assertFalse(results[mod].ok)
        self.assertIn("the deliberate failure", out)

    def test_a_module_that_cannot_import_fails(self):
        mod = self._module("test_broken", "import no_such_module_anywhere\n")
        results, _ = self._run([mod])
        self.assertFalse(results[mod].ok)

    def test_a_hung_module_is_stopped_and_fails(self):
        mod = self._module("test_hung", """
            import time, unittest
            class T(unittest.TestCase):
                def test_it(self):
                    time.sleep(30)
            """)
        results, out = self._run([mod], timeout=2)
        self.assertFalse(results[mod].ok)
        self.assertIn("did not finish", out)

    def test_counts_come_from_the_module_output(self):
        mod = self._module("test_counted", """
            import unittest
            class T(unittest.TestCase):
                def test_a(self): pass
                def test_b(self): pass
                @unittest.skip("x")
                def test_c(self): pass
            """)
        results, _ = self._run([mod])
        self.assertEqual((results[mod].ran, results[mod].skipped), (3, 1))


class TheQueueOrderTests(unittest.TestCase):

    def test_longest_first_and_unmeasured_before_measured(self):
        got = run_tests.order(["a", "b", "c", "new"],
                              {"a": 1.0, "b": 9.0, "c": 5.0})
        self.assertEqual(got, ["new", "b", "c", "a"])

    def test_a_missing_or_broken_durations_file_is_no_durations(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bad = Path(tmp.name) / "d.json"
        bad.write_text("{not json", encoding="utf-8")
        self.assertEqual(run_tests.load_durations(bad), {})
        self.assertEqual(run_tests.load_durations(Path(tmp.name) / "no"), {})


if __name__ == "__main__":
    unittest.main()
