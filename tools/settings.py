"""
Unified settings for WD Wireless Tools.

Single source of truth at ~/.wd_wireless_tools/settings.json.
Replaces the per-module config files (organizer_config.json, config.json)
while leaving data stores (cookies, matches, undo logs) untouched.
"""
import copy
import json
import os
import tempfile
from pathlib import Path
from tools.user_dir import user_dir
import threading
from tools import atomic_write

#: Serialises this store's read-modify-write; see atomic_write.serialised.
_LOCK = threading.RLock()

SETTINGS_DIR = user_dir()
SETTINGS_FILE = SETTINGS_DIR / "settings.json"
LEGACY_ORGANIZER_CONFIG = SETTINGS_DIR / "organizer_config.json"
LEGACY_CLOUD_CONFIG = SETTINGS_DIR / "config.json"

_BUILTIN_KEYS = ("images", "floorplans", "reports")

DEFAULTS = {
    "_version": 1,
    "setup_complete": False,
    "global": {
        "output_dir": "",
        "subfolders": ["images", "floorplans", "reports"],
        "subfolder_names": {
            "images": "images",
            "floorplans": "floorplans",
            "reports": "reports",
        },
        "custom_destinations": [],
        # When Settings was last exported to a file, so the page can say
        # how stale the backup is. A record rather than a choice - it is
        # in the registry's "internal" list and has no control.
        "last_settings_export": "",
        # Windows only: open the launcher in a tab of the Windows Terminal
        # window that is already open instead of a console of its own. On by
        # default because the console is the thing nobody asked for; a switch
        # because a person who launches from somewhere else on purpose should
        # be able to say so. Read by tools/terminal_tab.py, which the launcher
        # runs before anything else, so it has to be readable without the
        # server.
        "terminal_tab": True,
        # Windows only: register `wdwirelesstools:start`, so a browser
        # bookmark can start the app. See tools/browser_link.py.
        "browser_link": True,
    },
    "organizer": {
        "image_ext": [
            ".png", ".jpg", ".jpeg", ".gif", ".bmp",
            ".tif", ".tiff", ".svg", ".webp", ".heic",
        ],
        "plan_ext": [".dwg", ".dxf", ".vsd", ".vsdx", ".pcp"],
        "report_ext": [
            ".docx", ".doc", ".xlsx", ".xls", ".xlsm", ".csv",
            ".pptx", ".ppt", ".html", ".htm", ".txt", ".rtf",
        ],
        "report_keywords": [
            "report", "audit", "coverage", "validation",
            "bom", "as-built", "asbuilt", "summary",
        ],
        "json_report_keywords": [
            "waxframe", "checkpoint", "assessment", "report",
        ],
        "skip_dirs": [
            "backups", "backup", "output", "outputs",
            "archive", "archives", ".git",
            "images", "floorplans", "reports",
        ],
        "create_folder_template": "",
        "rename": {
            "strip_prefix": "",
            "strip_suffix": "",
            "regex_from": "",
            "regex_to": "",
            "separator": "",
            "case": "",
            "prefix": "",
            "suffix": "",
        },
    },
    "cloud": {
        "merge_rule": "ask",
        "live_interval_ms": 30000,
        # Which owner filter the Files list opens on: "all", "mine" or
        # "others".  Only the *starting* point.  Clicking the toolbar toggle
        # changes what is on screen until the page is reloaded and is not
        # written here.
        #
        # That asymmetry is the whole point.  This filter used to persist
        # whatever was last clicked, so one stray click left a machine stuck
        # on "Mine" for good while another machine showed everything, and a
        # full site list looked like three sites.  Choosing what to look at
        # for a minute and choosing what to open on are different decisions,
        # and only the second one is recorded.
        # "the default for this whole entire thing should always be the user's
        # files, not everyone else's files... I've hated it - that's why I
        # always hit it on Mine."
        #
        # It is also the safer default, which is what settled it: on All the
        # list carries colleagues' projects, and an action offered on one of
        # those is an action Ekahau refuses. Auto-assign proposed three and
        # got three 403s. Opening on his own work is both what he wants and
        # the state in which every offered action can succeed.
        "default_owner_filter": "mine",
        # How the Sites tree opens. "I want them expanded - all of them - and
        # I want it to stick."
        #
        # `attention` is what the site-first redesign shipped: a site with
        # something needing a decision opens and the rest stay shut, because
        # opening ninety-odd sites at once was the wall that change was for.
        # It is kept as the default so nobody else's install changes, and it
        # is no longer the only answer - the reasoning behind it was about
        # the first thing on screen, which is a judgement about his list
        # rather than a fact about it.
        #
        # Deliberately three values rather than a checkbox. "Expanded" and
        # "only what needs me" are the two he has asked for at different
        # times, and Collapse all already exists as a button, so the third
        # costs nothing and makes the set complete.
        "tree_default_open": "attention",
    },
    "rename": {
        "folder_format": "",
        "file_format": "",
        "separator": " - ",
        "file_rules": {
            "strip_prefix": "",
            "strip_suffix": "",
            "regex_from": "",
            "regex_to": "",
            "separator": "",
            "case": "",
            "prefix": "",
            "suffix": "",
        },
    },
    "report": {
        # Defaults every report starts from. An individual report may diverge
        # from these without changing them.
        "client_name": "",
        "prepared_by": "",
        "project_ref": "",
        "revision": "",
        # Per-page paper orientation, keyed by page ("cover", "loc-table",
        # "placement:<floor id>"). Only pages someone has actually turned are
        # stored; everything else decides for itself from its content.
        "page_orient": {},
        # The revision is a version number, so it earns a place in the saved
        # filename -- but not everyone names files that way, hence the switch.
        "include_revision_in_filename": True,
        # Every checkbox, radio and select in the report sidebar, remembered
        # per report type: {"<report id>": {"<option id>": value}}.
        #
        # Keyed by report type rather than shared by option id, because the
        # shipped defaults deliberately differ - the Antenna Aim Sheet starts
        # with omni APs excluded and every other report includes them - and
        # because the same option id means different things in different
        # reports ("overview" is per-floor mini-maps on the Aim Sheet and a
        # detection map on Interference). Sharing by id would corrupt values
        # rather than merely surprise someone.
        #
        # Only options deliberately saved appear here. Anything absent falls
        # back to the option's own shipped default, so a new report or a new
        # option needs no migration and nothing can be stranded.
        "report_defaults": {},
        # How much ground one section sheet covers when a large floor is split.
        # "standard" is what the tool has always produced, so nobody's output
        # changes by upgrading; the coarser settings are what construction asked
        # for - fewer pages, more context around each AP.
        "segment_granularity": "standard",
        # Where AP Installation looks for heat map images exported from Ekahau:
        # a folder beside the .esx, or an absolute path. "images" is the folder
        # the Squirrel organizer gives a project's images.
        "heatmap_folder": "images",
        # Feet or metres for heights and distances. An .esx stores everything
        # in metres, so this is purely how the report is written; Ekahau keeps
        # its own display preference in the application, not the project file,
        # so it cannot be read from the .esx.
        "units": "feet",
    },
    # AP Labeler already saved here through settings/update, but the key was
    # never declared, so nothing checked it and the registry could not see it.
    "aprename": {
        # The whole naming setup as one blob - segments, separators, scope and
        # the colour sequence - because "save as defaults" is a single act.
        "defaults": {},
        "templates": [],
    },
    "plantrim": {
        # A preset name, or "custom" to use the distance below. Shared with
        # Prep's trim step - one setting, so the two tools cannot crop the same
        # project differently.
        "margin_preset": "normal",
        # The custom distance, in feet, because feet is what he chooses in.
        # It exists because the presets cannot all be right: "I don't know if
        # 200 ft is the magic number, I just threw it out."
        "margin_custom_ft": 200,
    },
    "capacity": {
        # What Capacity starts on for a floor that already carries devices:
        # "keep", "devices" (new counts, outline kept) or "reshape" (new
        # counts, outline redrawn). Only the starting point - the dropdown on
        # the Capacity page changes one run and writes nothing here. Ships as
        # "keep" because the other two change numbers he set.
        "existing_devices": "keep",
        # The template Capacity picks the moment a project is opened, by file
        # name. Empty means none is picked until one is chosen. Set with
        # "Make default" on the Capacity page.
        "default_template": "",
    },
    "walls": {
        # Opening a project from disk lets Quick Walls show you the folder it
        # came from after a save, which is otherwise hard to find again. Not
        # everyone wants a window appearing, so it is a switch.
        "reveal_source_after_save": True,
        # "imperial", "metric", or "" to follow the browser locale. These three
        # were per-browser while Quick Walls also ran hosted with no server to
        # save to; hosted mode is retired, so they are ordinary preferences and
        # are the same whichever browser the suite is opened in.
        "units": "",
        "default_template": "",
        "auto_apply_template": False,
    },
}


def _deep_merge(base, override):
    """Recursively merge *override* into *base*, returning a new dict."""
    result = dict(base)
    for k, v in override.items():
        if k in result and isinstance(result[k], dict) and isinstance(v, dict):
            result[k] = _deep_merge(result[k], v)
        else:
            result[k] = v
    return result


_CREATE_TOKEN_MIGRATION = {
    "{code}": "{site_code}",
    "{name}": "{site_name}",
}


def _restore_section_types(settings, defaults=None):
    """Put the shipped default back wherever a section is not the kind of
    value it has to be.

    A section that ships as an object must stay an object. A saved file with
    ``"organizer": null`` merged over the defaults replaced the whole section,
    `_migrate_settings` then called `.get` on `None`, and every load and every
    save failed - including the save that could have repaired it - until the
    file was edited by hand. A file already in that state heals on the next
    load; `update_settings` refuses to write one (see `_check_patch_types`).
    """
    defaults = DEFAULTS if defaults is None else defaults
    for key, default in defaults.items():
        if not isinstance(default, dict):
            continue
        if not isinstance(settings.get(key), dict):
            settings[key] = copy.deepcopy(default)
        else:
            _restore_section_types(settings[key], default)
    return settings


def _check_patch_types(patch, defaults=None, path=""):
    """Refuse a patch that turns an object section into anything else.

    Raises ValueError naming the section. Applied before anything is merged,
    so a refused patch changes nothing on disk.
    """
    defaults = DEFAULTS if defaults is None else defaults
    if not isinstance(patch, dict):
        return
    for key, value in patch.items():
        default = defaults.get(key)
        if isinstance(default, dict):
            here = f"{path}{key}"
            if not isinstance(value, dict):
                raise ValueError(
                    f"Setting '{here}' holds a group of settings and cannot "
                    "be replaced with a single value.")
            _check_patch_types(value, default, here + ".")


def _migrate_settings(settings):
    """In-place migration of legacy keys to current schema."""
    org = settings.get("organizer")
    if not isinstance(org, dict):
        org = {}
    rn_section = settings.setdefault("rename", copy.deepcopy(DEFAULTS["rename"]))

    old_rename = org.get("rename")
    if old_rename and isinstance(old_rename, dict):
        has_rules = any(old_rename.get(k) for k in (
            "strip_prefix", "strip_suffix", "regex_from",
            "separator", "case", "prefix", "suffix"))
        current_rules = rn_section.get("file_rules", {})
        current_has = any(current_rules.get(k) for k in (
            "strip_prefix", "strip_suffix", "regex_from",
            "separator", "case", "prefix", "suffix"))
        if has_rules and not current_has:
            rn_section["file_rules"] = {
                **DEFAULTS["rename"]["file_rules"], **old_rename}

    tmpl = org.get("create_folder_template", "")
    if tmpl:
        for old_tok, new_tok in _CREATE_TOKEN_MIGRATION.items():
            tmpl = tmpl.replace(old_tok, new_tok)
        org["create_folder_template"] = tmpl

    return settings


class SettingsUnreadable(Exception):
    """settings.json exists but could not be read as a JSON object.

    Nothing is ever written over such a file. This used to be swallowed:
    load returned the defaults, setup_complete read False, and the next save
    of any preference wrote the defaults over his file - a UTF-8 byte-order
    mark from a text editor was enough to lose every setting.
    """


_reported_unreadable = set()


def _read_saved(path):
    """The saved dict, None when there is no file, or SettingsUnreadable."""
    if not path.exists():
        return None
    try:
        # utf-8-sig: Notepad and other editors save UTF-8 with a BOM, and a
        # BOM is not a reason to treat the file as unreadable.
        with open(path, encoding="utf-8-sig") as f:
            saved = json.load(f)
        if not isinstance(saved, dict):
            raise ValueError("it does not hold a JSON object")
        return saved
    except Exception as exc:
        problem = SettingsUnreadable(
            f"Your settings file {path} could not be read ({exc}). Nothing "
            "was saved, so it is left exactly as it is. Fix or move that file, "
            "then try again.")
        try:
            st = path.stat()
            stamp = (st.st_mtime_ns, st.st_size)
        except OSError:
            stamp = None
        # Logged once per version of the file, not on every page load.
        if (str(path), stamp) not in _reported_unreadable:
            _reported_unreadable.add((str(path), stamp))
            try:
                from tools import applog
                applog.note_failure("reading settings", exc)
            except Exception:
                pass
        raise problem from exc


def settings_unreadable(_path=None):
    """The plain-language problem with settings.json, or None if it is fine."""
    try:
        _read_saved(Path(_path) if _path else SETTINGS_FILE)
    except SettingsUnreadable as exc:
        return str(exc)
    return None


def load_settings(_path=None, strict=False):
    """Load settings.json, filling in defaults for any missing keys.

    *_path* overrides SETTINGS_FILE so callers with a patched config
    directory can pass their own location.

    A file that exists but cannot be read gives the defaults to a reader, so
    every page still opens, unless *strict*, which raises SettingsUnreadable.
    Anything that writes loads strictly.
    """
    path = Path(_path) if _path else SETTINGS_FILE
    settings = copy.deepcopy(DEFAULTS)
    try:
        saved = _read_saved(path)
    except SettingsUnreadable:
        if strict:
            raise
        saved = None
    if saved is not None:
        settings = _restore_section_types(_deep_merge(settings, saved))
    return _migrate_settings(settings)


def save_settings(settings, _path=None, replace_unreadable=False):
    """Write settings.json atomically.

    Refuses to write over a settings.json that exists and cannot be read,
    unless *replace_unreadable* - which only an import passes, after it has
    copied the file aside.
    """
    path = Path(_path) if _path else SETTINGS_FILE
    if not replace_unreadable:
        _read_saved(path)
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp_fd, tmp_path = tempfile.mkstemp(
        dir=str(parent), suffix=".tmp", prefix="settings_"
    )
    try:
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
            json.dump(settings, f, indent=2)
        tmp = Path(tmp_path)
        tmp.replace(path)
    except Exception:
        try:
            Path(tmp_path).unlink(missing_ok=True)
        except Exception:
            pass
        raise


# Values that are a complete set rather than a bag of independent keys.
#
# Deep-merging one of these makes removal impossible: merging
# {"report_defaults": {}} into an existing map keeps every old entry, so
# "use the shipped defaults again" saved successfully and changed nothing.
# For these paths the patch replaces the stored value outright.
REPLACE_NOT_MERGE = (
    ("report", "report_defaults"),
    # Per-page orientation is keyed by page, and the keys embed floor ids from
    # one particular .esx. Merged, a saved orientation could never be cleared
    # and keys from every project ever opened would pile up for good.
    ("report", "page_orient"),
)


def _replace_whole_values(merged, patch):
    """Undo the merge for paths that are sets, not bags."""
    for path in REPLACE_NOT_MERGE:
        src, dst = patch, merged
        for key in path[:-1]:
            if not isinstance(src, dict) or key not in src:
                src = None
                break
            src = src[key]
            dst = dst.setdefault(key, {})
        if isinstance(src, dict) and path[-1] in src:
            dst[path[-1]] = copy.deepcopy(src[path[-1]])
    return merged


@atomic_write.serialised(_LOCK)
def update_settings(patch, _path=None, replace_unreadable=False):
    """Deep-merge *patch* into current settings, save, and return the result.

    Deep merge everywhere except REPLACE_NOT_MERGE - see the note there for
    why a keyed store cannot be merged.

    Raises SettingsUnreadable rather than merging into the defaults when the
    file on disk cannot be read; see that class.
    """
    _check_patch_types(patch)
    current = load_settings(_path=_path, strict=not replace_unreadable)
    merged = _replace_whole_values(_deep_merge(current, patch), patch)
    save_settings(merged, _path=_path, replace_unreadable=replace_unreadable)
    return merged


def needs_setup():
    """True when the first-run wizard should be shown.

    Not for a file that exists and cannot be read: that is someone's
    configured install with a damaged file, and Setup would save defaults.
    """
    if not SETTINGS_DIR.exists() or not SETTINGS_FILE.exists():
        return True
    if settings_unreadable():
        return False
    settings = load_settings()
    return not settings.get("setup_complete", False)


def migrate_legacy():
    """One-time migration from per-module config files to unified settings.

    Reads organizer_config.json and config.json, splits keys into the
    unified schema, writes settings.json with setup_complete=True
    (existing user has already been using the app).  Legacy files are
    left in place as inert backups.

    Returns the new settings dict.  If settings.json already exists,
    returns it unchanged (idempotent).
    """
    if SETTINGS_FILE.exists():
        return load_settings()

    settings = copy.deepcopy(DEFAULTS)
    settings["setup_complete"] = True

    _GLOBAL_KEYS = {"subfolders", "subfolder_names", "custom_destinations"}

    if LEGACY_ORGANIZER_CONFIG.exists():
        try:
            with open(LEGACY_ORGANIZER_CONFIG, encoding="utf-8") as f:
                org = json.load(f)
            for key in _GLOBAL_KEYS:
                if key in org:
                    settings["global"][key] = org[key]
            for key, val in org.items():
                if key in _GLOBAL_KEYS:
                    continue
                if key in settings["organizer"]:
                    settings["organizer"][key] = val
        except Exception:
            pass

    if LEGACY_CLOUD_CONFIG.exists():
        try:
            with open(LEGACY_CLOUD_CONFIG, encoding="utf-8") as f:
                cloud = json.load(f)
            if cloud.get("output_dir"):
                settings["global"]["output_dir"] = cloud["output_dir"]
        except Exception:
            pass

    save_settings(settings)
    return settings


def get_destinations():
    """Canonical subfolder resolver — returns the effective destination list.

    Delegates to folder_organizer._get_destinations() with a cfg dict
    assembled from the unified settings, so the resolution logic stays
    in one place.
    """
    from tools.folder_organizer import _get_destinations

    settings = load_settings()
    g = settings.get("global", {})
    o = settings.get("organizer", {})

    cfg = dict(o)
    cfg["subfolders"] = g.get("subfolders", DEFAULTS["global"]["subfolders"])
    cfg["subfolder_names"] = g.get("subfolder_names", DEFAULTS["global"]["subfolder_names"])
    cfg["custom_destinations"] = g.get("custom_destinations", [])
    return _get_destinations(cfg)
