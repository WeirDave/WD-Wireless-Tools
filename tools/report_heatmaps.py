"""Heat map images for the Report's AP Installation pages.

**Why images, and not a heat map drawn here.** An .esx holds no heat map. Ekahau
works one out each time from the access points, the walls, the attenuation
areas and the antenna patterns, with a propagation model of its own; a survey's
measured samples sit in binary members this suite does not decode. Anything
drawn here would be an approximation that disagrees with the design the
installer is building to. So the person exports the view from Ekahau - Signal
Strength, or whichever they want - and the report prints that image, unchanged,
on a page of its own after the floor it belongs to. Exports are PNG.

**Where the images are looked for.** A folder beside the .esx, ``images`` unless
Settings -> Report -> "Heat map folder" says otherwise: that is where the
Squirrel organizer puts a project's images. The setting may also be an absolute
path, for someone who keeps every export in one place.

**What travels.** Only file names go to the page, and only a file that is in
the listing of that one folder can be read back - a name is matched against the
directory, never joined to it as a path, so a request cannot reach anything
else. The bytes are sniffed, so a renamed document is not served as an image.

**What is remembered.** Which images go with which floor, keyed by the project's
own id and each floor plan's own id, beside the column grid in the user-data
directory - not in the .esx (Ekahau has no member for it, and a cloud round trip
would drop it) and not in the project folder (a synced tree Cloud Manager
scans). An empty list is kept on purpose: it means "this floor has none", which
is different from "not chosen yet", and the chooser only suggests images for the
second.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from tools import atomic_write
from tools import report_store
from tools.report_store import REPORT_DIR

DEFAULT_FOLDER = "images"

#: Heat maps are exported as PNG, and only PNG is listed. The folder they share
#: holds the site photographs too, which are JPEGs off a phone - listing those
#: would bury a few exports among a couple of hundred photos.
IMAGE_SUFFIXES = (".png",)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

#: A full-floor export at Ekahau's highest resolution is a few megabytes; the
#: cap is there so a mislabelled video fails as a sentence.
MAX_IMAGE_BYTES = 60 * 1024 * 1024
MAX_LISTED = 500

ASSIGN_PATH = REPORT_DIR / "heatmaps.json"
MAX_ASSIGN_BYTES = 2 * 1024 * 1024
MAX_PROJECTS = 500
MAX_FLOORS = 200
MAX_PER_FLOOR = 12
MAX_NAME = 255


def folder_setting() -> str:
    """Settings -> Report -> Heat map folder, or ``images``."""
    from tools import settings as suite_settings
    try:
        rp = suite_settings.load_settings().get("report") or {}
    except Exception:
        return DEFAULT_FOLDER
    raw = rp.get("heatmap_folder")
    raw = raw.strip() if isinstance(raw, str) else ""
    return raw or DEFAULT_FOLDER


def resolve_folder(project_dir: Path | None, setting: str | None = None) -> dict:
    """Where this project's heat maps are, as ``{"ok", "dir", "label"}``.

    ``label`` is what the chooser shows - the project folder's name and the
    subfolder, or the absolute path as it was typed - so the person can see
    which folder was searched without the page being handed a full path it
    has no use for.
    """
    setting = (setting if setting is not None else folder_setting()).strip() or DEFAULT_FOLDER
    given = Path(setting).expanduser()
    if given.is_absolute():
        folder, label = given, setting
    else:
        # A relative setting names a folder *inside* the project folder. ".."
        # would make it a way out of it, so it is refused rather than resolved.
        if any(part == ".." for part in given.parts):
            return {"ok": False, "reason": "bad_setting", "label": setting}
        if project_dir is None:
            return {"ok": False, "reason": "no_project_folder", "label": setting}
        folder = Path(project_dir) / given
        label = str(Path(Path(project_dir).name) / given)
    try:
        exists = folder.is_dir()
    except OSError:
        exists = False
    if not exists:
        return {"ok": False, "reason": "no_folder", "label": label}
    return {"ok": True, "dir": folder, "label": label}


def _is_image_name(name: str) -> bool:
    return name.lower().endswith(IMAGE_SUFFIXES) and not name.startswith(".")


def list_images(folder: Path) -> list:
    """The images directly in ``folder``, by name. Subfolders are not searched:
    an ``images`` folder holds site photographs too, and a heat map filed three
    levels down is not one anyone expects the report to find."""
    out = []
    try:
        with os.scandir(folder) as it:
            entries = list(it)
    except OSError:
        return out
    for entry in entries:
        try:
            if entry.is_file(follow_symlinks=False) and _is_image_name(entry.name):
                out.append({"name": entry.name, "bytes": entry.stat().st_size})
        except OSError:
            continue
    out.sort(key=lambda e: e["name"].lower())
    return out[:MAX_LISTED]


def read_image(folder: Path, name) -> dict:
    """The bytes of one listed image, as ``{"ok", "data", "type"}``.

    The name is looked up in the folder's own listing rather than joined onto
    the folder, so nothing outside it can be named.
    """
    if not isinstance(name, str) or not name or len(name) > MAX_NAME:
        return {"ok": False, "error": "No image was named."}
    match = None
    try:
        with os.scandir(folder) as it:
            for entry in it:
                if entry.name == name and entry.is_file(follow_symlinks=False):
                    match = Path(entry.path)
                    break
    except OSError:
        return {"ok": False, "error": "The heat map folder could not be read."}
    if match is None or not _is_image_name(name):
        return {"ok": False,
                "error": "%s is no longer in the heat map folder." % name}
    try:
        if match.stat().st_size > MAX_IMAGE_BYTES:
            return {"ok": False, "error": "%s is too large to print." % name}
        data = match.read_bytes()
    except OSError:
        return {"ok": False, "error": "%s could not be read." % name}
    if not data.startswith(PNG_SIGNATURE):
        return {"ok": False, "error": "%s is not a PNG image." % name}
    return {"ok": True, "data": data, "type": "image/png"}


# ── Which image goes with which floor ───────────────────────────────────────

def _blank() -> dict:
    return {"version": 1, "projects": {}}


def load_assignments() -> dict:
    """Everything remembered, or an empty structure. Unreadable reads as
    nothing chosen yet, which the chooser handles by asking."""
    try:
        if not ASSIGN_PATH.is_file() or ASSIGN_PATH.stat().st_size > MAX_ASSIGN_BYTES:
            return _blank()
        data = json.loads(ASSIGN_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _blank()
    if not isinstance(data, dict) or not isinstance(data.get("projects"), dict):
        return _blank()
    return data


def _clean_names(raw) -> list | None:
    if not isinstance(raw, list):
        return None
    out = []
    for n in raw:
        if not isinstance(n, str):
            continue
        n = n.strip()
        # A name, never a path: the folder decides where it is read from.
        if (not n or len(n) > MAX_NAME or "/" in n or "\\" in n
                or n in (".", "..") or not _is_image_name(n)):
            continue
        if n not in out:
            out.append(n)
    return out[:MAX_PER_FLOOR]


def assignments_for_project(project_id) -> dict:
    pid = project_id.strip() if isinstance(project_id, str) else ""
    floors = (load_assignments().get("projects") or {}).get(pid) or {}
    return {"ok": True, "floors": floors if isinstance(floors, dict) else {}}


@atomic_write.serialised(report_store._LOCK)
def save_assignments(project_id, floors) -> dict:
    """Replace what is remembered for the floors named; others are kept.

    Only the floors in the payload change, because the chooser lists the
    floors in this report, and a floor left out of it is still a floor of the
    project with its own choice.
    """
    pid = project_id.strip() if isinstance(project_id, str) else ""
    if not pid:
        return {"ok": False, "error": "That project could not be identified."}
    if not isinstance(floors, dict):
        return {"ok": False, "error": "Nothing was received to save."}
    data = load_assignments()
    projects = data.setdefault("projects", {})
    entry = projects.get(pid)
    if not isinstance(entry, dict):
        entry = {}
    for fid, names in floors.items():
        if not isinstance(fid, str) or not fid.strip() or len(fid) > MAX_NAME:
            continue
        clean = _clean_names(names)
        if clean is None:
            continue
        entry[fid.strip()] = clean
    if len(entry) > MAX_FLOORS:
        return {"ok": False, "error": "Too many floors to remember."}
    # Re-inserted so the order is most recently saved last.
    projects.pop(pid, None)
    projects[pid] = entry
    # The oldest projects make way rather than the save failing: the file
    # stays small, and a project not opened in a long time is asked again.
    while len(projects) > MAX_PROJECTS:
        projects.pop(next(iter(projects)))
    report_store._write_json(ASSIGN_PATH, data)
    return {"ok": True, "floors": entry}
