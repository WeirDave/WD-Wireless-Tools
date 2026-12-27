"""
Self-updater — portable across the WD app family.

Everything app-specific lives in the AppConfig block at the top.  Porting this
to another repo (LensLedger, Subscription Wizard) is meant to be: copy this
file plus the front-end module, edit CONFIG, done.  Nothing below CONFIG names
WD Wireless Tools.

Three mechanisms, auto-detected, because installs genuinely differ:

  git install   .git present.  Update is a fetch + checkout of the newest
                release tag.  Fast, incremental, and its own rollback (the
                previous tag stays in the object store).  Primary path.

  ZIP install   No .git.  Update downloads the release asset, verifies its
                SHA-256, and replaces the shipped payload in place after
                copying the tree to a dated sibling backup, which is removed
                once the install succeeds and kept if it fails.

  convert       A ZIP install opting into git, in place, without reinstalling.

Callers should treat `detect_install()` as the source of truth for which single
action to offer, rather than asking the user to choose a mechanism.

Why replace-in-place rather than renaming the folder: the server runs out of
this directory, so on Windows it is locked against rename while it is any
process's working directory.  Files inside it are not locked — Python closes
each module file after import — so overwriting them under the running server is
safe, and a restart picks up the new code.

Nothing here writes user data.  Everything the user creates lives under
CONFIG.user_data_dir, outside the install tree, which is what makes the whole
tree disposable.
"""
from __future__ import annotations

import functools
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from tools.user_dir import user_dir


# ============================================================== app config ==

@dataclass(frozen=True)
class AppConfig:
    """Everything that differs between apps in the family."""
    name: str
    repo: str                       # "owner/name" on GitHub
    install_root: Path
    version_path: str               # relative path to the version JSON
    version_key: str                # key inside it holding the app version
    asset_template: str             # {tag} -> release asset filename
    payload_files: tuple            # replaceable top-level files
    payload_dirs: tuple             # replaceable top-level directories
    user_data_dir: Path             # never touched by an update
    # Files the user can edit that are ALSO tracked in the repo.  These are the
    # only paths that can make a pull abort; each is rescued into user_data_dir
    # before the update rather than blocking it forever.  Glob syntax.
    rescuable_globs: tuple = ()

    @property
    def api_latest(self) -> str:
        return f"https://api.github.com/repos/{self.repo}/releases/latest"

    @property
    def releases_url(self) -> str:
        return f"https://github.com/{self.repo}/releases"

    @property
    def clone_url(self) -> str:
        return f"https://github.com/{self.repo}.git"

    def asset_name(self, tag: str) -> str:
        return self.asset_template.format(tag=tag, version=tag.lstrip("v"))


_ROOT = Path(__file__).resolve().parent.parent

CONFIG = AppConfig(
    name="WD Wireless Tools",
    repo="WeirDave/WD-Wireless-Tools",
    install_root=_ROOT,
    version_path="web/assets/versions.json",
    version_key="suite",
    asset_template="WD-Wireless-Tools-{tag}.zip",
    payload_files=(
        "server.py",
        "Start WD Wireless Tools.bat",
        "Start WD Wireless Tools.command",
        "requirements.txt",
        "README.md",
        "LICENSE",
        "install.ps1",
        "install.sh",
    ),
    payload_dirs=("tools", "web", "templates", "docs"),
    user_data_dir=user_dir(),
    rescuable_globs=("templates/*_walltemplate.json",),
)

TAG_RE = re.compile(r"^v[0-9]+(?:\.[0-9]+)+$")
GIT_TIMEOUT = 120
LOCAL_GIT_TIMEOUT = 20
NET_TIMEOUT = 60

#: A release ZIP is a few megabytes. These bound a download that is not what it
#: claims to be: `timeout=` is per read, so a server that trickles a byte a
#: minute would hold a worker thread for as long as it liked, and nothing
#: limited how much was written to disk. The checksum would reject the file
#: afterwards; these stop it getting that far.
DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024
DOWNLOAD_MAX_SECONDS = 15 * 60
# Shorter than a fetch: this is a single ref listing, and it runs while someone
# is waiting for a panel to open.
GIT_LS_REMOTE_TIMEOUT = 30
# Once git has already answered the question that matters, the API is only
# being asked for the release notes. Optional data gets an optional-sized wait.
NOTES_TIMEOUT = 8
WINGET_TIMEOUT = 600


class UpdateError(Exception):
    """Anything the user needs to read in plain language.

    `intact` says whether the install folder is still exactly as it was. Most
    refusals are raised before anything is written, so it defaults to True;
    the few places that fail after writing pass False, and the page only says
    "nothing was left half-installed" when this is True.
    """

    def __init__(self, message="", intact: bool = True):
        super().__init__(message)
        self.intact = intact


# ================================================================ versions ==

def parse_version(text: str):
    return tuple(int(p) for p in re.findall(r"\d+", str(text or "")))


def cmp_version(a: str, b: str) -> int:
    pa, pb = parse_version(a), parse_version(b)
    length = max(len(pa), len(pb))
    pa += (0,) * (length - len(pa))
    pb += (0,) * (length - len(pb))
    return (pa > pb) - (pa < pb)


def local_version(root: Path | None = None, cfg: AppConfig = CONFIG) -> str:
    path = (root or cfg.install_root) / cfg.version_path
    try:
        return json.loads(path.read_text(encoding="utf-8")).get(cfg.version_key, "")
    except Exception:
        return ""


# ===================================================================== git ==

# Raw git output is written for people who use git. "You are not currently on
# a branch. See git-pull(1) for details." tells an installer nothing and looks
# like the app is broken, so known failures are translated and anything
# unrecognised is reported as a plain sentence with the git text kept out of
# the headline.
_GIT_HINTS = (
    ("not currently on a branch",
     "This install sits on a specific release rather than following a branch, "
     "which is normal. Use the Update button in About rather than git directly."),
    ("could not resolve host",
     "No connection to GitHub. Check the network and try again."),
    ("unable to access",
     "Could not reach GitHub. Check the network, or a proxy or firewall, and try again."),
    ("would be overwritten",
     "Some files in the install folder have been edited and an update would "
     "overwrite them. Move or revert them, then update again."),
    ("permission denied",
     "The install folder is not writable. Close anything using it and try again."),
    ("index.lock",
     "Another git operation is still running in the install folder. "
     "Wait a moment and try again."),
    ("authentication failed",
     "GitHub refused the connection. If this install came from a private copy, "
     "sign in to git first."),
    ("not a git repository",
     "This folder is not a git install any more. Reinstall, or use the ZIP update."),
)


def _friendly_git_error(args, proc) -> str:
    text = ((proc.stderr or "") + "\n" + (proc.stdout or "")).lower()
    for needle, message in _GIT_HINTS:
        if needle in text:
            return message
    verb = args[0] if args else "git"
    return (f"The update could not finish (git {verb} failed). "
            "Try again, and if it keeps failing use Copy Diagnostics from the menu.")


# Nothing here runs on a terminal. Git asking for a username, or Windows'
# credential manager raising a dialog, would hang the request until the timeout
# and - worse - could put a window on a desktop nobody is sitting at. Refusing
# the prompt turns that into an error in seconds, with a reason attached.
_GIT_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GCM_INTERACTIVE": "never",
    "GIT_ASKPASS": "echo",
    "SSH_ASKPASS": "echo",
}

# Commands that reach the network, and therefore the ones a proxy can stall.
# The rest are local and should never take seconds, let alone minutes.
_NETWORK_GIT = {"fetch", "ls-remote", "clone", "pull", "push"}


def _git_verb(args) -> str:
    for a in args:
        if not a.startswith("-"):
            return a
    return "git"


def _run_git(args, cwd: Path, check: bool = True, timeout: int | None = None):
    verb = _git_verb(args)
    networked = verb in _NETWORK_GIT
    limit = timeout or (GIT_TIMEOUT if networked else LOCAL_GIT_TIMEOUT)
    env = dict(os.environ)
    env.update(_GIT_ENV)
    try:
        proc = subprocess.run(
            ["git"] + args, cwd=str(cwd), capture_output=True, text=True,
            timeout=limit, env=env,
        )
    except FileNotFoundError:
        raise UpdateError("Git is not installed or not on PATH.")
    except OSError as exc:
        # A git that is on PATH and still cannot be run - no execute
        # permission, a broken symlink, WinError 5 from a policy that blocks
        # the binary. FileNotFoundError is the common case and has its own
        # sentence; without this branch the rest escape as OSError, past every
        # caller that guards on UpdateError, and out of the request as a 500.
        raise UpdateError(f"Git could not be run ({exc.strerror or exc}).")
    except subprocess.TimeoutExpired:
        # Naming the command and the wait is the difference between a report
        # that can be acted on and "it timed out". A local command timing out
        # is not a network problem and must not be described as one.
        if networked:
            raise UpdateError(
                f"git {verb} did not finish within {limit}s. The network or a "
                "proxy is blocking GitHub \u2014 git works from a terminal on the "
                "same machine, so try there."
            )
        raise UpdateError(
            f"git {verb} did not finish within {limit}s, working in {cwd}. "
            "That command does not use the network, so this is a problem with "
            "the folder rather than with GitHub."
        )
    if check and proc.returncode != 0:
        raise UpdateError(_friendly_git_error(args, proc))
    return proc


def git_available() -> bool:
    try:
        subprocess.run(["git", "--version"], capture_output=True, timeout=10)
        return True
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return False


def is_git_install(root: Path | None = None, cfg: AppConfig = CONFIG) -> bool:
    return ((root or cfg.install_root) / ".git").exists()


# --------------------------------------------------------- installing git --

def winget_available() -> bool:
    if os.name != "nt":
        return False
    try:
        proc = subprocess.run(["winget", "--version"], capture_output=True, timeout=20)
        return proc.returncode == 0
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return False


def git_install_plan() -> dict:
    """How (or whether) git can be installed on this machine.

    Windows is the primary target and `winget install Git.Git` is quick, so a
    missing git is offered as a step in the flow rather than a dead end.
    """
    if git_available():
        return {"needed": False, "possible": True, "method": None,
                "message": "Git is already installed."}
    if os.name == "nt":
        if winget_available():
            return {
                "needed": True, "possible": True, "method": "winget",
                "message": "Git isn't installed. It can be installed now with "
                           "winget — usually under a minute.",
            }
        return {
            "needed": True, "possible": False, "method": None,
            "message": "Git isn't installed, and winget isn't available on this "
                       "machine to install it automatically (it ships with newer "
                       "Windows 10 and 11). Install Git from git-scm.com, or use "
                       "the ZIP method instead.",
        }
    # macOS/Linux: the repo supports macOS, but the install routes there
    # (Xcode command line tools, Homebrew) are slower and more intrusive, so
    # they are described rather than run.
    hint = ("Install it with `xcode-select --install` or `brew install git`."
            if sys.platform == "darwin"
            else "Install it with your package manager.")
    return {"needed": True, "possible": False, "method": None,
            "message": f"Git isn't installed. {hint} Or use the ZIP method instead."}


def install_git(log=None) -> dict:
    """Install git via winget.  Windows only, and only when winget exists."""
    say = log or (lambda m: None)
    plan = git_install_plan()
    if not plan["needed"]:
        return {"ok": True, "installed": False, "reason": "already present"}
    if not plan["possible"]:
        raise UpdateError(plan["message"])

    say("Installing Git… this usually takes under a minute.")
    args = [
        "winget", "install", "--id", "Git.Git", "-e",
        "--accept-source-agreements", "--accept-package-agreements",
        "--disable-interactivity",
    ]
    try:
        # User scope avoids the admin prompt where the package allows it; some
        # Git.Git versions are machine-scope only, so fall back rather than fail.
        proc = subprocess.run(args + ["--scope", "user"],
                              capture_output=True, text=True, timeout=WINGET_TIMEOUT)
        if proc.returncode != 0:
            say("Per-user install unavailable; trying the standard installer…")
            proc = subprocess.run(args, capture_output=True, text=True,
                                  timeout=WINGET_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise UpdateError("The Git installer timed out. Install Git from "
                          "git-scm.com, or use the ZIP method instead.")
    except OSError as e:
        raise UpdateError(f"Could not start the Git installer: {e}")

    if proc.returncode != 0:
        detail = (proc.stdout or "") + (proc.stderr or "")
        lowered = detail.lower()
        if "policy" in lowered or "blocked" in lowered or "0x8a15005e" in lowered:
            raise UpdateError(
                "Installing Git was blocked by a policy on this machine. "
                "Use the ZIP method instead, or ask IT to install Git."
            )
        if "network" in lowered or "internet" in lowered or "0x80072ee7" in lowered:
            raise UpdateError(
                "Couldn't reach the package source to install Git. "
                "Check your connection, or use the ZIP method instead."
            )
        raise UpdateError(
            "The Git install did not complete. Install Git from git-scm.com, "
            "or use the ZIP method instead."
        )

    # winget updates PATH for new processes; this one still has the old copy.
    if not git_available():
        _refresh_path_from_registry()
    if not git_available():
        raise UpdateError(
            "Git was installed, but this app can't see it until it restarts. "
            "Restart the app, then try again."
        )
    say("Git installed.")
    return {"ok": True, "installed": True}


def _refresh_path_from_registry() -> None:
    """Pick up a PATH change made by an installer in this already-running process."""
    if os.name != "nt":
        return
    try:
        import winreg
    except ImportError:
        return
    parts = []
    for hive, key in ((winreg.HKEY_LOCAL_MACHINE,
                       r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
                      (winreg.HKEY_CURRENT_USER, "Environment")):
        try:
            with winreg.OpenKey(hive, key) as k:
                value, _ = winreg.QueryValueEx(k, "Path")
                parts.append(os.path.expandvars(value))
        except OSError:
            continue
    if parts:
        os.environ["PATH"] = os.pathsep.join(parts + [os.environ.get("PATH", "")])


# ------------------------------------------------------------- git updates --

def _latest_release_tag(root: Path):
    """Newest release tag known locally, by version order (not commit date)."""
    proc = _run_git(["tag", "--list", "v*"], root)
    tags = [t.strip() for t in proc.stdout.splitlines() if TAG_RE.match(t.strip())]
    return max(tags, key=parse_version) if tags else None


def _tag_exists(root: Path, tag: str) -> bool:
    proc = _run_git(["rev-parse", "--verify", "--quiet", f"refs/tags/{tag}"],
                    root, check=False)
    return proc.returncode == 0


def _dirty_paths(root: Path):
    proc = _run_git(["status", "--porcelain"], root)
    out = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        status, path = line[:2], line[3:]
        if status.strip() == "??":
            continue  # untracked files never block a checkout
        out.append(path.strip().strip('"'))
    return out


def is_dev_checkout(root: Path | None = None, cfg: AppConfig = CONFIG) -> bool:
    """True for a maintainer's working copy with work in progress.

    Deliberately NOT based on the presence of tests/ or .github/: a user who
    installs by cloning gets those too, so a file-marker test would block the
    primary update path for everyone.

    The signal is git state instead.  Installing leaves HEAD detached at a
    release tag, so a detached HEAD is always a normal install.  An attached
    branch only counts as a dev checkout when there is something to protect —
    commits not yet pushed, or modified tracked files.
    """
    root = root or cfg.install_root
    if not is_git_install(root, cfg):
        return False
    if not git_available():
        # Without git there is no way to read the repository state, and this
        # question has a safe answer: no. `detect_install` has a branch for a
        # git folder on a machine with no git - it reports `manual` and says
        # so - but raising here made that branch unreachable, took the whole
        # status request down with it, and put seventeen lines of traceback in
        # the terminal of an install whose only problem was its PATH.
        return False

    try:
        head = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], root, check=False)
        ref = (head.stdout or "").strip()
        if head.returncode != 0 or not ref or ref == "HEAD":
            return False

        ahead = _run_git(["rev-list", "--count", "@{u}..HEAD"], root, check=False)
        count = (ahead.stdout or "").strip()
        if ahead.returncode == 0 and count.isdigit() and int(count) > 0:
            return True

        return bool(_dirty_paths(root))
    except UpdateError:
        # Classification is not worth an exception. Anything git refuses to
        # answer leaves this "not a dev checkout", which blocks nothing a
        # normal install needs.
        return False


def rescue_dirty_templates(root: Path, cfg: AppConfig = CONFIG):
    """Save in-place edits to tracked, user-editable files, then clean the tree.

    A user who customized one of cfg.rescuable_globs would otherwise hit
    'Your local changes would be overwritten' and be permanently stuck.  Their
    edit is copied into user_data_dir — where the app reads it in preference to
    the shipped copy — and the tree copy is reverted so the update proceeds.
    """
    if not cfg.rescuable_globs:
        return []
    from fnmatch import fnmatch
    from tools import template_store

    rescued = []
    for path in _dirty_paths(root):
        posix = path.replace("\\", "/")
        if not any(fnmatch(posix, g) for g in cfg.rescuable_globs):
            continue
        name = posix.rsplit("/", 1)[-1]
        result = template_store.rescue_dirty_builtin(name)
        if result.get("ok"):
            _run_git(["checkout", "--", path], root, check=False)
            if result.get("rescued"):
                rescued.append(name)
    return rescued


# A git install knows what the shipped copy of a template was, because git
# does. A ZIP install does not: a template edited in place and a template that
# a newer release changed look the same. So each ZIP install writes down what
# it shipped, and the next update compares against that.
SHIPPED_MANIFEST = "shipped_files.json"


def _rescuable_files(root: Path, cfg: AppConfig) -> list[Path]:
    """Files under `root` that match cfg.rescuable_globs, relative paths."""
    found: dict[str, Path] = {}
    for pattern in cfg.rescuable_globs:
        for hit in root.glob(pattern):
            if hit.is_file():
                rel = Path(hit.relative_to(root).as_posix())
                found[rel.as_posix()] = rel
    return sorted(found.values())


def _read_shipped_manifest(cfg: AppConfig, version: str) -> dict | None:
    """What the install at `version` shipped, or None when that is not known."""
    try:
        data = json.loads((cfg.user_data_dir / SHIPPED_MANIFEST)
                          .read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != version:
        return None
    files = data.get("files")
    return files if isinstance(files, dict) else None


def record_shipped_files(root: Path, version: str, cfg: AppConfig = CONFIG):
    """Write down the hash of every rescuable file as this release shipped it.

    Best effort: a failure here costs the next update its comparison and
    nothing else, so it is never allowed to fail an update that has installed.
    """
    if not cfg.rescuable_globs:
        return
    try:
        from tools import atomic_write
        files = {p.as_posix(): _sha256(root / p)
                 for p in _rescuable_files(root, cfg)}
        atomic_write.write_json(cfg.user_data_dir / SHIPPED_MANIFEST,
                                {"version": version, "files": files})
    except Exception:
        pass


def rescue_zip_edits(root: Path, new_tree: Path, before: str,
                     cfg: AppConfig = CONFIG, log=None) -> list[str]:
    """Keep the user's own work in the install tree before the tree is replaced.

    The ZIP update swaps `templates/` wholesale, so a template edited in place,
    or one the user dropped into that folder, would be deleted with it. Both are
    copied into the user's data folder, where the app reads them in preference
    to a shipped one - which is what a git update does for an edited file.

    A file is the user's when it differs from what the installed release
    shipped (the manifest), or, when that is not known, when the new release
    does not contain it at all. A copy the user already has is never replaced.
    Raises OSError if a copy cannot be made, so nothing is deleted unsaved.
    """
    if not cfg.rescuable_globs:
        return []
    shipped = _read_shipped_manifest(cfg, before)
    kept = []
    for rel in _rescuable_files(root, cfg):
        posix = rel.as_posix()
        if shipped is not None:
            edited = shipped.get(posix) != _sha256(root / rel)
        else:
            edited = not (new_tree / rel).is_file()
        dest = cfg.user_data_dir / rel
        if not edited or dest.exists():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / rel, dest)
        kept.append(rel.name)
    if kept and log:
        log(f"Kept your edits to {', '.join(kept)} as personal copies.")
    return kept


def _ensure_origin(root: Path, cfg: AppConfig = CONFIG):
    """A git install with no usable origin cannot update at all.

    An install converted from a ZIP, or one whose remote was renamed, would
    otherwise fail with git's own wording deep inside a fetch.
    """
    proc = _run_git(["remote", "get-url", "origin"], root, check=False)
    if proc.returncode == 0 and (proc.stdout or "").strip():
        return
    _run_git(["remote", "add", "origin", cfg.clone_url], root, check=False)


def git_update(root: Path | None = None, channel: str = "release", log=None,
               cfg: AppConfig = CONFIG):
    """Fetch and move to the newest release tag (or main on the dev channel)."""
    root = root or cfg.install_root
    say = log or (lambda m: None)
    before = local_version(root, cfg)

    if not is_git_install(root, cfg):
        raise UpdateError("This install has no .git folder.")

    say("Preserving any customized files…")
    rescued = rescue_dirty_templates(root, cfg)
    if rescued:
        say(f"Kept your edits to {', '.join(rescued)} as personal copies.")

    dirty = _dirty_paths(root)
    if dirty:
        listed = ", ".join(dirty[:5]) + ("…" if len(dirty) > 5 else "")
        raise UpdateError(
            "This install has local edits that an update would overwrite: "
            f"{listed}. Revert or move them, then try again."
        )

    # Repair the remote before reaching for it, not after.
    _ensure_origin(root, cfg)
    say("Fetching from GitHub…")
    # --force: git refuses to replace a tag it already has, and fails the whole
    # fetch, so a release tag moved on GitHub would end updates for good.
    _run_git(["fetch", "--tags", "--force", "--prune", "origin"], root)

    if channel == "main":
        target = label = "origin/main"
        label = "main"
    else:
        tag = _latest_release_tag(root)
        if not tag:
            raise UpdateError("No release tags found on the remote.")
        target = label = tag
        # Nothing newer: return without checking anything out. Skipping this
        # would detach HEAD from a branch to land on the commit it already
        # points at — no change, but alarming in an otherwise healthy clone.
        if cmp_version(tag, before) <= 0:
            say(f"Already on the newest release (v{before}).")
            return {
                "ok": True, "mode": "git", "channel": channel,
                "previousVersion": before, "newVersion": before,
                "target": label, "rescuedTemplates": rescued, "changed": False,
            }

    say(f"Checking out {label}…")
    try:
        _run_git(["-c", "advice.detachedHead=false", "checkout", "--force", target], root)
    except UpdateError as exc:
        # A checkout that fails may already have written some files.
        raise UpdateError(str(exc), intact=False) from exc

    after = local_version(root, cfg)
    say(f"Now on v{after}." if after else f"Now on {label}.")
    return {
        "ok": True, "mode": "git", "channel": channel,
        "previousVersion": before, "newVersion": after,
        "target": label, "rescuedTemplates": rescued,
        "changed": cmp_version(after, before) != 0,
    }


def dev_pull(root: Path | None = None, log=None, cfg: AppConfig = CONFIG):
    """Fast-forward a development checkout to whatever origin already has.

    This is the one update a maintainer's clone can safely do to itself, and it
    is deliberately not `git_update`. That one checks out a *release tag*, which
    on a working copy means landing on a detached HEAD with your branch left
    behind - which is exactly why `is_dev_checkout()` blocks it. This moves the
    branch you are already on, and only forward.

    Four refusals, each of which is a way a "just update me" button could
    otherwise eat work in progress:

    - not a git install, so there is nothing to pull into;
    - HEAD is detached, so there is no branch to move;
    - tracked files are modified, so a pull could overwrite them - the same
      check `git_update` makes, and it names the files;
    - the pull is not a fast-forward, which `--ff-only` turns into a refusal
      rather than a merge commit nobody asked for.

    Untracked files are not a refusal here, the same as everywhere else in this
    module - but git still guards them itself: a pull that would write over one
    aborts and says so, and that message is passed straight through.
    """
    root = root or cfg.install_root
    say = log or (lambda m: None)
    before = local_version(root, cfg)

    if not is_git_install(root, cfg):
        raise UpdateError("This install has no .git folder, so there is "
                          "nothing to pull.")
    if not git_available():
        raise UpdateError("Git is not installed or not on PATH.")

    branch = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], root).stdout.strip()
    if not branch or branch == "HEAD":
        raise UpdateError(
            "This checkout is on a detached HEAD, so there is no branch to "
            "pull into. Check out a branch first (git checkout main)."
        )

    dirty = _dirty_paths(root)
    if dirty:
        listed = ", ".join(dirty[:5]) + ("…" if len(dirty) > 5 else "")
        raise UpdateError(
            f"You have uncommitted changes to {listed}. A pull could overwrite "
            "them, so nothing was done — commit or stash them and try again."
        )

    _ensure_origin(root, cfg)
    head_before = _run_git(["rev-parse", "HEAD"], root).stdout.strip()

    say(f"Pulling {branch} from GitHub…")
    proc = _run_git(["pull", "--ff-only", "origin", branch], root, check=False)
    if proc.returncode != 0:
        # A fast-forward that cannot happen almost always means one thing, and
        # it has a precise answer. _friendly_git_error's fallback - "the update
        # could not finish, try again" - is true and useless: trying again will
        # fail identically, and it does not say that the reason is work of his
        # own sitting on the branch.
        ahead = _run_git(["rev-list", "--count", f"origin/{branch}..HEAD"],
                         root, check=False).stdout.strip()
        if ahead.isdigit() and int(ahead) > 0:
            n = int(ahead)
            noun = "1 commit that is" if n == 1 else f"{n} commits that are"
            them = "it" if n == 1 else "them"
            raise UpdateError(
                f"Your {branch} has {noun} not on GitHub, so this cannot "
                f"fast-forward. Nothing was changed and your work is safe. "
                f"Push {them}, or rebase onto origin/{branch}, from a terminal."
            )
        raise UpdateError(_friendly_git_error(["pull", "--ff-only"], proc))

    head_after = _run_git(["rev-parse", "HEAD"], root).stdout.strip()
    after = local_version(root, cfg)

    # Whether anything arrived is a question about the commit, not about the
    # version string. A pull that brought three commits of documentation and no
    # version bump reported "Already up to date" - which reads as the button
    # having done nothing, and is how a working feature gets abandoned for the
    # second time.
    moved = head_before != head_after
    if moved:
        count = _run_git(["rev-list", "--count", f"{head_before}..{head_after}"],
                         root, check=False).stdout.strip() or "?"
        plural = "" if count == "1" else "s"
        if cmp_version(after, before) != 0:
            say(f"Pulled {count} commit{plural} — now on v{after}.")
        else:
            say(f"Pulled {count} commit{plural}. The version is still v{after}, "
                f"which just means nothing in them bumped it.")
    else:
        say(f"Already up to date (v{after}).")

    return {
        "ok": True, "mode": "dev_pull", "branch": branch,
        "previousVersion": before, "newVersion": after,
        "target": branch, "rescuedTemplates": [], "changed": moved,
        "commits": int(count) if moved and count.isdigit() else 0,
    }


def convert_to_git(root: Path | None = None, log=None, install_git_if_missing: bool = False,
                   cfg: AppConfig = CONFIG):
    """Adopt an existing ZIP install into git, in place.

    Deliberately checks out the tag matching the version already installed, not
    the newest one.  Converting and updating are separate decisions; doing both
    at once would mean a user who clicked "switch to git updates" silently got
    new code as well.  After converting, the normal Update button handles the
    rest.

    Safety: the tree is copied to a dated sibling backup first, removed once the
    conversion succeeds and kept if it fails; user data lives outside the tree; and untracked files (stray .esx, notes) are left alone —
    a checkout only overwrites paths the release actually ships.
    """
    root = root or cfg.install_root
    say = log or (lambda m: None)
    if is_git_install(root, cfg):
        raise UpdateError("This install is already tracked by git.")

    if not git_available():
        if not install_git_if_missing:
            raise UpdateError(git_install_plan()["message"])
        install_git(log=say)

    current = local_version(root, cfg)
    if not current:
        raise UpdateError("Can't read the installed version, so there's no safe "
                          "point to convert to. Reinstall instead.")

    say("Backing up the current install…")
    backup = _backup_install(root, current, cfg)
    say(f"Backup: {backup}")

    # Everything after `git init` is undone on failure. A `.git` left behind
    # by a fetch that failed made the folder read as a git install: convert
    # was refused from then on, and the next "Update now" jumped straight to
    # the newest tag - the very thing converting promises not to do.
    git_dir = root / ".git"
    checked_out = False
    try:
        say("Setting up git in this folder…")
        _run_git(["init"], root)
        _run_git(["remote", "add", "origin", cfg.clone_url], root)
        say("Fetching release history…")
        _run_git(["fetch", "--tags", "--prune", "origin"], root)

        tag = f"v{current}"
        if not _tag_exists(root, tag):
            latest = _latest_release_tag(root)
            if not latest:
                raise UpdateError("No release tags found on the remote.")
            say(f"No release tag matches v{current}; adopting {latest} instead.")
            tag = latest

        say(f"Adopting {tag}…")
        checked_out = True   # from here a failure may have rewritten files
        _run_git(["-c", "advice.detachedHead=false", "checkout", "--force", tag], root)
    except Exception as exc:
        # Git writes its object files read-only, and on Windows rmtree cannot
        # remove a read-only file, so make them writable first.
        for dirpath, _dirs, files in os.walk(git_dir):
            for name in files:
                try:
                    os.chmod(os.path.join(dirpath, name), 0o600)
                except OSError:
                    pass
        shutil.rmtree(git_dir, ignore_errors=True)
        undone = ("The git setup was undone" if not git_dir.exists() else
                  f"The new {git_dir} could not be removed - delete it by hand")
        detail = str(exc).rstrip(". ") or type(exc).__name__
        if checked_out:
            raise UpdateError(
                f"Switching to git updates failed partway: {detail}. {undone}, "
                f"but files may already have changed. The copy taken first is "
                f"intact at {backup}.", intact=False) from exc
        raise UpdateError(
            f"Switching to git updates failed: {detail}. {undone}, so this is "
            f"still a ZIP install. The copy taken first is kept at {backup}.",
            intact=not git_dir.exists()) from exc

    after = local_version(root, cfg)
    say("This install now updates through git.")
    leftover = _discard_backup(backup)
    return {"ok": True, "mode": "convert", "changed": cmp_version(after, current) != 0,
            "previousVersion": current, "newVersion": after,
            "target": tag, "backup": leftover}


# ================================================================== github ==

# GitHub allows 60 API requests an hour to an unauthenticated caller, counted
# per IP address. This function had no cache, so every /api/update/status - one
# per page load on which About is opened - was a fresh request, and so was every
# update run. A day of updating can spend the whole hour's allowance, and then
# the next single click reports a rate limit the person did not cause.
#
# Per IP matters more than it sounds. An office behind one NAT shares the sixty,
# so a handful of people trying the app for the first time can exhaust it
# between them and all see it fail at once.
#
# Two things fix it. A short time-to-live means repeated checks inside a minute
# ask nothing at all. Beyond that the request carries the previous ETag, and
# GitHub answers 304 when nothing has changed - a 304 does not count against the
# allowance, so staying current is free.
_RELEASE_CACHE = {"at": 0.0, "data": None, "etag": None, "blocked_until": 0.0}
_RELEASE_TTL_S = 60


def _rate_limit_message(reset_epoch) -> str:
    if not reset_epoch:
        return ("GitHub is rate-limiting update checks from this network. "
                "It clears within the hour; the app works normally meanwhile.")
    from datetime import datetime as _d
    when = _d.fromtimestamp(float(reset_epoch)).strftime("%H:%M")
    return (f"GitHub is rate-limiting update checks from this network until "
            f"{when}. This is counted per network address, so it can be someone "
            f"else on the same connection. The app works normally meanwhile.")


def remote_release_tag(root: Path | None = None, cfg: AppConfig = CONFIG):
    """The newest release tag, asked of git rather than of the GitHub API.

    This exists because the two are not equally reachable. A corporate network
    will commonly carry git over HTTPS to github.com and still block or throttle
    api.github.com, and the update check used the API for every install - so on
    a machine where `git pull` worked perfectly from a terminal, the in-app
    check sat for up to a minute and then reported a timeout. Reported by the
    user, who stopped using the updater entirely and pulled by hand instead.

    Returns None rather than raising: it is an optimisation, and the API is
    still there to fall back on.
    """
    root = root or cfg.install_root
    try:
        proc = _run_git(["ls-remote", "--tags", "--refs", "origin"],
                        root, check=False, timeout=GIT_LS_REMOTE_TIMEOUT)
    except UpdateError:
        return None
    if proc.returncode != 0:
        return None

    best = None
    for line in (proc.stdout or "").splitlines():
        _, _, ref = line.partition("refs/tags/")
        tag = ref.strip()
        if not tag or not TAG_RE.match(tag):
            continue
        if best is None or cmp_version(tag, best) > 0:
            best = tag
    return best


def remote_branch_state(root: Path | None = None, cfg: AppConfig = CONFIG):
    """Has the branch this checkout follows moved ahead of us?

    The release check asks "is there a tag newer than my versions.json", and
    for anyone who tracks a branch the answer is permanently no - the version
    bump is committed to the branch *before* the tag is pushed, so a pull
    always leaves versions.json equal to, or ahead of, the newest tag. Measured
    on his own install: versions.json 2.100.20, newest tag v2.100.19. He was
    never going to be offered an update, however many times he refreshed.

    So this asks the question that applies to him instead: how many commits is
    this checkout behind the branch it follows?

    Cheap where it matters. Up to date is the common case and this runs on
    every page load, so it costs one `ls-remote` and one `rev-parse`: if HEAD
    already is the branch tip there is nothing to do and nothing is written. A
    fetch happens only when the tip is a commit we do not have, which is
    precisely when the number is worth paying for.

    It counts rather than asking "do I have the object", and the difference is
    not academic: the fetch brings the object in, so an object test would see
    it on the very next call and report up to date while the checkout was still
    four commits back - the banner appearing once and then vanishing. Counting
    also gets "ahead" right, so unpushed work of his own never reads as an
    update waiting for him.

    Returns None when there is nothing to say - not a git install, a detached
    HEAD (which is what a normal release install looks like, and where the tag
    comparison is the right question), or git being unavailable.
    """
    root = root or cfg.install_root
    if not is_git_install(root, cfg) or not git_available():
        return None
    try:
        branch = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], root,
                          check=False).stdout.strip()
        if not branch or branch == "HEAD":
            return None
        proc = _run_git(["ls-remote", "origin", "refs/heads/" + branch], root,
                        check=False, timeout=GIT_LS_REMOTE_TIMEOUT)
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        sha = proc.stdout.split()[0].strip()
        if not re.fullmatch(r"[0-9a-f]{40}", sha or ""):
            return None
        state = {"branch": branch, "remote": sha[:12], "behind": False,
                 "behindBy": 0}

        # The cheap answer, and the common one: HEAD already is the branch tip.
        # One ls-remote and one rev-parse, nothing written.
        head = _run_git(["rev-parse", "HEAD"], root, check=False).stdout.strip()
        if head == sha:
            return state

        def _count():
            r = _run_git(["rev-list", "--count", "HEAD.." + sha], root,
                         check=False)
            n = (r.stdout or "").strip()
            return int(n) if r.returncode == 0 and n.isdigit() else None

        # "Do I have the object" is NOT the same question as "am I behind", and
        # conflating them was a real bug: the fetch below brings the object in,
        # so the very next check saw it, concluded it was up to date, and the
        # banner vanished while the checkout was still four commits back. Count
        # the commits between instead - which also answers "ahead" correctly,
        # since unpushed work of his own must not read as an update waiting.
        have = _run_git(["cat-file", "-e", sha + "^{commit}"], root,
                        check=False).returncode == 0
        if not have:
            # Only now is a fetch worth it: being behind is rare, and it is
            # exactly when the number matters. "4 commits behind" is a fact he
            # can act on; "there are new commits" is a rumour. The client
            # caches for an hour, so this is at most one fetch an hour.
            _run_git(["fetch", "--quiet", "origin", branch], root, check=False)

        n = _count()
        if n is None:
            # The object is still unreachable and the fetch did not help, but
            # the tip is not our HEAD - so something is there, we just cannot
            # count it. Say so rather than claim we are current.
            state["behind"] = not have
            return state
        state["behindBy"] = n
        state["behind"] = n > 0
        return state
    except UpdateError:
        return None


def fetch_latest_release(cfg: AppConfig = CONFIG, timeout: int | None = None):
    import requests
    import time as _time

    now = _time.time()
    cached = _RELEASE_CACHE["data"]
    if cached and (now - _RELEASE_CACHE["at"]) < _RELEASE_TTL_S:
        return cached

    # Do not spend a request to be told again that there are none left.
    if now < _RELEASE_CACHE["blocked_until"]:
        if cached:
            return cached
        raise UpdateError(_rate_limit_message(_RELEASE_CACHE["blocked_until"]))

    headers = {"Accept": "application/vnd.github+json"}
    if _RELEASE_CACHE["etag"] and cached:
        headers["If-None-Match"] = _RELEASE_CACHE["etag"]

    try:
        r = requests.get(cfg.api_latest, headers=headers,
                         timeout=timeout or NET_TIMEOUT)
    except Exception as e:
        if cached:
            return cached
        raise UpdateError(f"Could not reach GitHub: {e}")

    # Unchanged since last time, and free.
    if r.status_code == 304 and cached:
        _RELEASE_CACHE["at"] = now
        return cached

    limited = (r.status_code in (403, 429)
               and r.headers.get("X-RateLimit-Remaining") == "0")
    if limited:
        reset = r.headers.get("X-RateLimit-Reset")
        try:
            _RELEASE_CACHE["blocked_until"] = float(reset) if reset else now + 900
        except (TypeError, ValueError):
            _RELEASE_CACHE["blocked_until"] = now + 900
        if cached:
            return cached
        raise UpdateError(_rate_limit_message(reset))

    if not r.ok:
        if cached:
            return cached
        raise UpdateError(f"GitHub returned HTTP {r.status_code}.")

    try:
        data = r.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        # An empty or non-object body is an answer with nothing in it, not a
        # crash - the status check says "could not check" and moves on.
        raise UpdateError("GitHub's answer did not name a release.")
    tag = str(data.get("tag_name") or "")
    if not TAG_RE.match(tag):
        raise UpdateError(f"GitHub returned an unexpected release tag: {tag or '(none)'}")
    release = {
        "tag": tag,
        "version": tag.lstrip("v"),
        "url": data.get("html_url") or cfg.releases_url,
        "notes": data.get("body") or "",
        "assets": {a.get("name"): a.get("browser_download_url")
                   for a in (data.get("assets") or [])},
    }
    _RELEASE_CACHE.update({"at": now, "data": release,
                           "etag": r.headers.get("ETag"),
                           "blocked_until": 0.0})
    return release



# ============================================================== changelog ==
# The update panel shows what changed in every release newer than the one
# installed, not only the newest. That list comes from the API, so it is
# optional in the same way the notes are: a short wait, a quiet failure, and
# nothing in the update itself depends on it.

# How many releases one request asks for. If a full page comes back and every
# one of them is newer than the install, there may be more than were shown.
CHANGES_PAGE_SIZE = 30
# Per release, and for the whole answer. The answer is cached by the browser
# and rides on every status check, so it is bounded rather than trusted: past
# the total, older releases keep their version and title but lose their notes.
CHANGE_NOTES_MAX = 3000
CHANGES_TOTAL_MAX = 24000

_RECENT_CACHE = {"at": 0.0, "data": None, "etag": None}

# These two mirror `trimNotes` and `parseApiList` in the shared
# release-changelog.js, which every product carries unchanged; if one changes,
# so does the other. The notes end at the first `## Files changed`,
# `## Verified` or `## Verification` heading (any case, two hashes exactly), and
# a `# ` heading is the title only when it is the very first line.
_NOTES_STOP_RE = re.compile(r"^##\s+(?:Files changed|Verified|Verification)\b",
                            re.IGNORECASE | re.MULTILINE)
_TITLE_RE = re.compile(r"#\s+(.+)\n?")


def split_release_body(body) -> tuple[str, str]:
    """(title, notes) from a release body.

    The body opens with a one-line `# title`, which is shown next to the
    version instead of inside the notes. It ends with a `## Verified` list and
    a `## Files changed` list that say how the change was checked and which
    files it touched - for the person who maintains the code, not for someone
    deciding whether to update - so the notes stop before whichever comes
    first. A `# ` heading further down is neither a title nor removed. Text
    only; nothing here is ever treated as markup.
    """
    text = str(body or "").replace("\r\n", "\n").replace("\r", "\n")
    cut = _NOTES_STOP_RE.search(text)
    text = (text[:cut.start()] if cut else text).strip()
    m = _TITLE_RE.match(text)
    if not m:
        return "", text
    return m.group(1).strip(), text[m.end():].strip()


def _clip_notes(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    if limit < 200:
        # What is left of the budget cannot hold a readable line.
        return ""
    cut = text[:limit]
    nl = cut.rfind("\n")
    if nl > limit // 2:
        cut = cut[:nl]
    return cut.rstrip() + "\n\u2026"


def fetch_recent_releases(cfg: AppConfig = CONFIG, timeout: int | None = None):
    """The newest releases, as GitHub lists them (a list of dicts).

    Behaves like `fetch_latest_release`: a short cache, a conditional request
    so an unchanged answer is free, the shared rate-limit back-off, and every
    failure is an `UpdateError` carrying a plain-language reason.
    """
    import requests
    import time as _time

    now = _time.time()
    cached = _RECENT_CACHE["data"]
    if cached is not None and (now - _RECENT_CACHE["at"]) < _RELEASE_TTL_S:
        return cached

    # The allowance is shared with the latest-release lookup, so a limit that
    # one of them hit is a limit for both.
    if now < _RELEASE_CACHE["blocked_until"]:
        if cached is not None:
            return cached
        raise UpdateError(_rate_limit_message(_RELEASE_CACHE["blocked_until"]))

    headers = {"Accept": "application/vnd.github+json"}
    if _RECENT_CACHE["etag"] and cached is not None:
        headers["If-None-Match"] = _RECENT_CACHE["etag"]
    url = f"https://api.github.com/repos/{cfg.repo}/releases"

    try:
        r = requests.get(url, headers=headers,
                         params={"per_page": CHANGES_PAGE_SIZE},
                         timeout=timeout or NET_TIMEOUT)
    except Exception as e:
        if cached is not None:
            return cached
        raise UpdateError(f"Could not reach GitHub: {e}")

    if r.status_code == 304 and cached is not None:
        _RECENT_CACHE["at"] = now
        return cached

    limited = (r.status_code in (403, 429)
               and r.headers.get("X-RateLimit-Remaining") == "0")
    if limited:
        reset = r.headers.get("X-RateLimit-Reset")
        try:
            _RELEASE_CACHE["blocked_until"] = float(reset) if reset else now + 900
        except (TypeError, ValueError):
            _RELEASE_CACHE["blocked_until"] = now + 900
        if cached is not None:
            return cached
        raise UpdateError(_rate_limit_message(reset))

    if not r.ok:
        if cached is not None:
            return cached
        raise UpdateError(f"GitHub returned HTTP {r.status_code}.")

    try:
        data = r.json()
    except ValueError:
        data = None
    if not isinstance(data, list):
        raise UpdateError("GitHub's answer was not a list of releases.")
    _RECENT_CACHE.update({"at": now, "data": data, "etag": r.headers.get("ETag")})
    return data


def releases_since(current: str, cfg: AppConfig = CONFIG,
                   timeout: int | None = None) -> dict:
    """What changed in every published release newer than `current`.

    Returns {"changes": [{"version", "title", "notes", "url"}, ...], "more": bool},
    newest first. Drafts and pre-releases are skipped, as is anything whose tag
    is not a plain version. `more` is True when a full page came back and every
    release on it was newer, which is the one case where older ones may exist
    that were not asked for. Raises UpdateError when GitHub cannot be asked.
    """
    raw = fetch_recent_releases(cfg, timeout=timeout)
    published = []
    for item in raw:
        if not isinstance(item, dict) or item.get("draft") or item.get("prerelease"):
            continue
        tag = str(item.get("tag_name") or "")
        if not TAG_RE.match(tag):
            continue
        published.append((tag.lstrip("v"), item))
    published.sort(key=lambda pair: parse_version(pair[0]), reverse=True)
    newer = [(v, item) for v, item in published if cmp_version(v, current) > 0]

    changes = []
    budget = CHANGES_TOTAL_MAX
    for version, item in newer:
        title, notes = split_release_body(item.get("body"))
        notes = _clip_notes(notes, min(CHANGE_NOTES_MAX, max(budget, 0)))
        budget -= len(notes)
        link = str(item.get("html_url") or "")
        if not link.startswith("https://github.com/"):
            link = f"{cfg.releases_url}/tag/v{version}"
        changes.append({"version": version, "title": title, "notes": notes,
                        "url": link})
    more = (len(raw) >= CHANGES_PAGE_SIZE and bool(published)
            and len(newer) == len(published))
    return {"changes": changes, "more": more}

# ===================================================================== zip ==

def _download(url: str, dest: Path):
    import requests
    if not str(url).startswith("https://"):
        raise UpdateError("Refusing to download a release over anything but "
                          "HTTPS.")
    started = time.monotonic()
    written = 0
    try:
        with requests.get(url, stream=True, timeout=NET_TIMEOUT) as r:
            if not r.ok:
                raise UpdateError(f"Download failed (HTTP {r.status_code}): {url}")
            with open(dest, "wb") as f:
                for chunk in r.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    written += len(chunk)
                    if written > DOWNLOAD_MAX_BYTES:
                        raise UpdateError("Download is larger than any release "
                                          "should be and was stopped.")
                    if time.monotonic() - started > DOWNLOAD_MAX_SECONDS:
                        raise UpdateError("Download took too long and was "
                                          "stopped.")
                    f.write(chunk)
    except UpdateError:
        raise
    except Exception as e:
        raise UpdateError(f"Download failed: {e}")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _validate_payload(tree: Path, expected_version: str, cfg: AppConfig = CONFIG):
    for name in cfg.payload_files:
        if not (tree / name).is_file():
            raise UpdateError(f"Downloaded release is missing {name}.")
    for name in cfg.payload_dirs:
        if not (tree / name).is_dir():
            raise UpdateError(f"Downloaded release is missing the {name}/ folder.")
    found = local_version(tree, cfg)
    if not found:
        raise UpdateError("Downloaded release has no readable version file.")
    if expected_version and found != expected_version:
        raise UpdateError(
            f"Downloaded release says v{found} but the tag says v{expected_version}."
        )
    return found


def _backup_install(root: Path, version: str, cfg: AppConfig = CONFIG) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = root.parent / f"{root.name}.previous-v{version or 'unknown'}-{stamp}"
    # A failed attempt keeps its copy, so a retry inside the same second
    # would otherwise collide with it and fail before doing anything.
    n = 1
    while backup.exists():
        backup = root.parent / f"{root.name}.previous-v{version or 'unknown'}-{stamp}-{n}"
        n += 1
    ignore = shutil.ignore_patterns("__pycache__", "*.pyc", ".git", "tmp", "venv", ".venv")
    shutil.copytree(root, backup, ignore=ignore)
    return backup


def _discard_backup(backup: Path) -> str | None:
    """Remove the copy taken for this update once the update has succeeded.

    The copy exists for one case: an install that dies partway through, where
    it is the only complete version on disk. Once the new version is in place
    it protects nothing - the release it came from is still on GitHub - and
    keeping it meant a full copy of the app beside the install after every
    update, never pruned. A failed update never reaches this, so its copy is
    kept and named in the error.

    Returns the path if it could not be removed (a Windows handle, say), so
    the caller can say where it is rather than leave it unmentioned.
    """
    shutil.rmtree(backup, ignore_errors=True)
    return str(backup) if backup.exists() else None


class _InstallRolledBack(Exception):
    """The install failed and every directory is back as it was."""


def _install_payload(tree: Path, root: Path, cfg: AppConfig = CONFIG):
    """Put the new payload in place so that a failure leaves the old one.

    This was `copy2` over each top-level file - `server.py` first - then
    `rmtree` of each payload folder and a move of the new one. A file held
    open on Windows (an antivirus scan is enough) stopped `rmtree` partway:
    the new `server.py` sat beside a half-deleted `tools/`, and the user was
    told to restore a backup by hand.

    Now each folder is **renamed aside** - one operation that either happens
    or does not - the new one is moved in, and only when everything is in
    place are the old ones deleted. Top-level files are staged next to their
    targets first and replaced last. Any failure puts the renamed folders
    back; `_InstallRolledBack` says that worked, and any other exception means
    it did not.
    """
    aside = []
    staged = []
    try:
        for name in cfg.payload_dirs:
            dest = root / name
            old = root / f".{name}.wd-old"
            if old.exists():
                shutil.rmtree(old, ignore_errors=True)
            if old.exists():
                raise OSError(f"{old.name} from an earlier attempt is in the way")
            if dest.is_dir():
                os.replace(dest, old)
                aside.append((dest, old))
            shutil.move(str(tree / name), str(dest))
        for name in cfg.payload_files:
            tmp = root / f"{name}.wd-new"
            shutil.copy2(tree / name, tmp)
            staged.append((tmp, root / name))
        for tmp, target in staged:
            os.replace(tmp, target)
        staged = []
    except Exception as exc:
        for tmp, _ in staged:
            try:
                tmp.unlink()
            except OSError:
                pass
        failed = []
        for dest, old in reversed(aside):
            try:
                if dest.exists():
                    shutil.rmtree(dest)
                os.replace(old, dest)
            except Exception as back:
                failed.append(f"{dest.name}: {back}")
        if failed:
            raise OSError("; ".join(failed)) from exc
        raise _InstallRolledBack(str(exc)) from exc
    for _, old in aside:
        shutil.rmtree(old, ignore_errors=True)
    # `zipfile` does not restore mode bits, so a launcher extracted from the
    # ZIP is not executable and macOS could not open it after an update.
    if os.name != "nt":
        for name in cfg.payload_files:
            if name.endswith((".command", ".sh")):
                try:
                    os.chmod(root / name, 0o755)
                except OSError:
                    pass


def zip_update(root: Path | None = None, log=None, cfg: AppConfig = CONFIG):
    """Download, verify, and replace the shipped payload in place."""
    root = root or cfg.install_root
    say = log or (lambda m: None)
    before = local_version(root, cfg)

    say("Checking GitHub for a newer release…")
    release = fetch_latest_release(cfg)
    if cmp_version(release["version"], before) <= 0:
        say(f"Already on the newest release (v{before}).")
        return {"ok": True, "mode": "zip", "changed": False,
                "previousVersion": before, "newVersion": before,
                "target": release["tag"]}

    asset_name = cfg.asset_name(release["tag"])
    asset_url = release["assets"].get(asset_name)
    if not asset_url:
        raise UpdateError(
            f"Release {release['tag']} has no {asset_name} asset. "
            "Download it manually from the releases page."
        )

    staging = Path(tempfile.mkdtemp(prefix="app-update-"))
    try:
        zip_path = staging / "release.zip"
        say(f"Downloading {release['tag']}…")
        _download(asset_url, zip_path)

        # A missing manifest and a wrong one are the same answer: this
        # download cannot be shown to be the one that was published, so it is
        # not installed. This warned and carried on until the 2026-09-20
        # sweep, which made the check decorative - whoever can serve the ZIP
        # has no reason to serve a checksum beside it, and the case that
        # matters is the one where there is nothing to compare against.
        #
        # It also mattered to the guard below this. That one is safe on the
        # grounds that the archive was checksummed first; before this, an
        # archive with no checksum reached it having been checked by nothing.
        #
        # In practice it fires on a release whose asset build failed part-way,
        # which is a state this repository has genuinely been in, so the
        # message says what to do rather than only what went wrong.
        checksum_url = release["assets"].get(f"{asset_name}.sha256")
        if not checksum_url:
            raise UpdateError(
                f"Release {release['tag']} publishes no checksum, so this "
                "download cannot be verified and was not installed. "
                f"Download it by hand from {cfg.releases_url} if you are "
                "sure, or wait for the release to finish publishing."
            )

        say("Verifying checksum…")
        checksum_path = staging / "release.sha256"
        _download(checksum_url, checksum_path)
        text = checksum_path.read_text(encoding="utf-8").strip()
        match = re.match(r"^([A-Fa-f0-9]{64})\b", text)
        if not match:
            raise UpdateError("The release checksum file is malformed.")
        expected = match.group(1).lower()
        actual = _sha256(zip_path)
        if actual != expected:
            raise UpdateError(
                f"Checksum mismatch — expected {expected}, got {actual}. "
                "The download was not used."
            )
        say("Checksum verified.")

        say("Extracting…")
        extract = staging / "extracted"
        try:
            with zipfile.ZipFile(zip_path) as zf:
                # NOT `root`: that name is this function's *install* root,
                # the folder the payload is copied into further down. Binding
                # it here pointed the install at the staging folder, which
                # `finally` then deleted - an update that reported success and
                # changed nothing.
                extract_root = extract.resolve()
                for member in zf.namelist():
                    target = (extract / member).resolve()
                    # `relative_to` rather than a string prefix. The prefix form
                    # this had accepts a *sibling* whose name merely starts with
                    # the root's: a member of `../extracted-elsewhere/x`
                    # resolves outside `extracted` and still satisfies
                    # `startswith(".../extracted")`. Every other containment
                    # check in this codebase already asks it this way -
                    # `_is_inside` in folder_organizer, `_assert_inside` in
                    # cloud_manager - and this was the one that did not.
                    #
                    # Not independently exploitable: the archive is checksummed
                    # against the .sha256 published beside it, so getting a
                    # hostile member this far means already controlling the
                    # release, and at that point the payload can be hostile
                    # without any path trick. It is still the wrong question to
                    # be asking, and the right one costs nothing.
                    try:
                        target.relative_to(extract_root)
                    except ValueError:
                        raise UpdateError("Release archive contains an unsafe path.")
                zf.extractall(extract)
        except zipfile.BadZipFile:
            raise UpdateError("The downloaded release is not a valid ZIP.")

        tree = extract
        entries = list(extract.iterdir())
        if len(entries) == 1 and entries[0].is_dir():
            tree = entries[0]  # some archives wrap everything in one folder

        say("Verifying contents…")
        new_version = _validate_payload(tree, release["version"], cfg)

        try:
            rescued = rescue_zip_edits(root, tree, before, cfg, say)
        except OSError as e:
            raise UpdateError(
                f"Your edited templates could not be saved first ({e}), so "
                "the update was not installed. The install is as it was.",
                intact=True)

        say("Backing up the current install…")
        backup = _backup_install(root, before, cfg)

        say("Installing…")
        try:
            _install_payload(tree, root, cfg)
        except _InstallRolledBack as e:
            raise UpdateError(
                f"The update could not be installed ({e.__cause__ or e}) and "
                "was undone. The install is as it was.", intact=True)
        except Exception as e:
            raise UpdateError(
                f"Install failed partway through: {e}. "
                f"Your previous copy is intact at {backup}.",
                intact=False,
            )

        record_shipped_files(root, new_version, cfg)
        say(f"Updated to v{new_version}.")
        leftover = _discard_backup(backup)
        return {"ok": True, "mode": "zip", "changed": True,
                "previousVersion": before, "newVersion": new_version,
                "target": release["tag"], "backup": leftover,
                "rescuedTemplates": rescued}
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# =============================================================== detection ==

def detect_install(root: Path | None = None, cfg: AppConfig = CONFIG) -> dict:
    """What kind of install this is, and therefore how it should update."""
    root = root or cfg.install_root
    git_repo = is_git_install(root, cfg)
    has_git = git_available()

    base = {
        "app": cfg.name,
        "isGitInstall": git_repo,
        "gitAvailable": has_git,
        "isDevCheckout": False,
        "canConvertToGit": False,
        "root": str(root),
        "currentVersion": local_version(root, cfg),
        "writable": os.access(root, os.W_OK),
        "releasesUrl": cfg.releases_url,
        "userDataDir": str(cfg.user_data_dir),
        "gitInstall": git_install_plan(),
    }

    if git_repo and is_dev_checkout(root, cfg):
        base.update(method="dev", isDevCheckout=True,
                    reason="This is a development checkout — update it with git, "
                           "not from the app.")
        return base

    if git_repo and has_git:
        proc = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], root, check=False)
        ref = (proc.stdout or "").strip()
        base["ref"] = ref or "detached"
        if not ref or ref == "HEAD":
            reason = "Tracked by git — updates pull from GitHub."
        else:
            # perform_update pulls this branch when it has moved on, rather
            # than looking for a newer release tag, so the panel says so.
            reason = (f"Tracked by git, following {ref} — updates "
                      f"fast-forward {ref} to what GitHub has.")
        base.update(method="git", reason=reason)
        return base

    if git_repo and not has_git:
        base.update(method="manual",
                    reason="This folder is a git checkout, but git is not installed.")
        return base

    # ZIP install. Conversion is offered whether or not git is present — on
    # Windows a missing git can be installed as part of the same flow.
    base.update(
        method="zip",
        canConvertToGit=has_git or git_install_plan()["possible"],
        reason=("Installed from a ZIP. Switching to git updates makes future "
                "updates incremental instead of a full re-download."),
    )
    return base


def _dump_settings_first(reason: str, log=None):
    """Copy his settings aside before an update touches anything.

    Settings live outside the install tree, so the ZIP updater's folder backup
    has never covered them - an update that went wrong could take the tree back
    and leave the settings where they ended up. This is about five kilobytes.

    Imported late and wrapped, because a safety net must never be the thing
    that stops an update running.
    """
    try:
        from tools import settings_backup
        result = settings_backup.auto_dump(reason)
    except Exception:
        return None
    if log and result.get("written"):
        log("Saved a copy of your settings first.")
    return result


#: One update at a time. Two at once - a double click, a second tab - ran two
#: `git checkout`s against one index, or interleaved a `rmtree` with a move.
_update_lock = threading.Lock()


def update_running() -> bool:
    """True while an update is in progress (the restart route checks this)."""
    return _update_lock.locked()


def _single_flight(fn):
    @functools.wraps(fn)
    def run(*args, **kwargs):
        if not _update_lock.acquire(blocking=False):
            raise UpdateError("An update is already running. Wait for it to "
                              "finish.", intact=True)
        try:
            return fn(*args, **kwargs)
        finally:
            _update_lock.release()
    return run


@_single_flight
def perform_update(mode: str | None = None, channel: str = "release", log=None,
                   install_git_if_missing: bool = False, cfg: AppConfig = CONFIG):
    """Run the correct update for this install.  `mode` forces a path."""
    info = detect_install(cfg=cfg)
    _dump_settings_first("update", log)
    if info.get("isDevCheckout"):
        # One exception, and only when asked for by name. `dev_pull` moves the
        # branch you are on and refuses on anything it could overwrite; the
        # thing this guard exists to prevent is `git_update`, which checks out
        # a release tag and detaches HEAD. Falling through to `info["method"]`
        # would still land on "dev" and be refused below, so the mode has to be
        # explicit - a bare "update me" on a working copy is still a no.
        if mode == "dev_pull":
            return dev_pull(log=log, cfg=cfg)
        raise UpdateError(
            "This is a development checkout of the suite. Updating it from the "
            "app would check out a release tag over your work. Use git directly."
        )
    chosen = mode or info["method"]

    if chosen == "git":
        if not info["isGitInstall"]:
            raise UpdateError("This install is not tracked by git.")
        if not info["gitAvailable"]:
            raise UpdateError("Git is not installed or not on PATH.")
        # A clone that follows a branch is offered "N new commits on main" by
        # the status check, which asks remote_branch_state(). git_update asks a
        # different question - is there a newer *tag* - and for a branch the
        # answer is permanently no, because the version bump lands on the
        # branch before the tag. So "Update now" answered "Already up to date"
        # and moved nothing. The update has to ask the question the banner
        # asked. Reaching here means is_dev_checkout() said no, so the branch
        # has no unpushed commits and no edited tracked files; dev_pull checks
        # both again and only fast-forwards.
        if channel == "release":
            branch = remote_branch_state(cfg=cfg)
            if branch and branch.get("behind"):
                return dev_pull(log=log, cfg=cfg)
        return git_update(channel=channel, log=log, cfg=cfg)
    if chosen == "convert":
        return convert_to_git(log=log, install_git_if_missing=install_git_if_missing, cfg=cfg)
    if chosen == "zip":
        # A ZIP update rewrites the install folder and deletes what the ZIP
        # does not ship, which on a git checkout is tracked files - and every
        # later git update then refuses on "local edits". It is for an install
        # that is a ZIP.
        if info["method"] != "zip":
            raise UpdateError(
                "This install is updated with git, not from a ZIP, so a ZIP "
                "update was not run.")
        return zip_update(log=log, cfg=cfg)
    raise UpdateError(
        "This install can't update itself automatically. "
        f"Download the latest release from {cfg.releases_url}."
    )
