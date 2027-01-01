"""
WD Wireless Tools — local suite server.

Serves the suite home page and all five tools (Cloud Manager, Quick Walls,
Report, Scale, Squirrel) as browser pages, plus supporting pages (Settings,
Setup, Rename). Exposes Cloud Manager and Squirrel operations as JSON
endpoints. Runs a tiny local Flask server and opens your default browser to it.

    python server.py      (or just double-click "Start WD Wireless Tools.bat")

No pywebview, no WebView2 — so none of the desktop-window headaches.
"""
import getpass
import hashlib
import hmac
import json
import logging
import re
import shutil
import tempfile
import os
import platform
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime, timezone
from urllib.parse import quote
from pathlib import Path

from flask import Flask, request, jsonify, send_from_directory, redirect, send_file, make_response, Response, g

HERE = Path(__file__).resolve().parent
WEB = HERE / "web"
sys.path.insert(0, str(HERE))
from tools.cloud_manager import (CloudManager, redact_urls,
                                 unsafe_project_folder)
from tools.folder_organizer import FolderOrganizer
from tools.rename_manager import RenameManager
from tools.template_store import TemplateStore
from tools import browser_link
from tools import bug_report
from tools import capacity_profiles
from tools import cloud_realign
from tools import housekeeping
from tools import report_store
from tools import report_heatmaps
from tools import settings as suite_settings
from tools import settings_backup
from tools import terminal_tab
from tools import share_recipients
from tools import updater
from tools import current_project, project_health
from tools import applog
from tools import esx_guard
from tools import esx_trimmer
from tools import image_format
from tools import plantrim_store
from tools import plan_detect
from tools import prep_pipeline
from tools import reveal as reveal_tool

app = Flask(__name__, static_folder=None)
cm = CloudManager()
fo = FolderOrganizer()
rm = RenameManager()
ts = TemplateStore()
PORT = int(os.environ.get("PORT") or 8675)
API_REQUEST_HEADER = "X-WD-Wireless-Tools"
_LOCAL_API_HOSTS = {"localhost", "127.0.0.1"}

#: A ceiling on a request body, because there was none.
#:
#: Four routes read the whole body into memory before looking at it - the
#: PlanTrim, Capacity and Prep drop zones, and the report cover upload - so
#: a single POST could ask this process for as much memory as the sender
#: cared to send.
#:
#: **The number is chosen to be far above his real work, not near it.** His
#: projects run to a couple of hundred megabytes and a limit that fires on a
#: real project would be the guard-on-the-normal-case failure: he would hit
#: it on a Monday with a job to finish, and a refusal he cannot explain is
#: worse than the unbounded read this replaces. A gigabyte is about five
#: times the largest project seen here and still a bound.
MAX_REQUEST_BYTES = 1024 * 1024 * 1024
app.config["MAX_CONTENT_LENGTH"] = MAX_REQUEST_BYTES


def _load_startup_versions():
    try:
        with (WEB / "assets" / "versions.json").open("r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


_STARTUP_VERSIONS = _load_startup_versions()
_STARTED_AT = datetime.now(timezone.utc).isoformat()


def _on_disk_suite_version():
    """Read suite version from versions.json on disk, bypassing the frozen
    _STARTUP_VERSIONS — detects when files changed since the server started."""
    try:
        with (WEB / "assets" / "versions.json").open("r", encoding="utf-8") as f:
            return json.load(f).get("suite", "")
    except Exception:
        return None
fo.app_version = _STARTUP_VERSIONS.get("squirrel", "")
rm.app_version = _STARTUP_VERSIONS.get("squirrel", "")

if not suite_settings.SETTINGS_FILE.exists() and (
    suite_settings.LEGACY_ORGANIZER_CONFIG.exists()
    or suite_settings.LEGACY_CLOUD_CONFIG.exists()
):
    suite_settings.migrate_legacy()


_progress_lock = threading.Lock()
_progress = {}


from werkzeug.exceptions import HTTPException, RequestEntityTooLarge


@app.errorhandler(RequestEntityTooLarge)
def _too_large(exc):
    """The size ceiling, answered in words rather than as Werkzeug's HTML.

    Every page here reads a JSON body and shows `error`; a 413 carrying an
    HTML error page renders as nothing at all, which is the silent failure
    this suite keeps writing rules against.
    """
    return jsonify({
        "ok": False,
        "error": "That file is larger than this tool will accept in one "
                 f"request ({MAX_REQUEST_BYTES // (1024 * 1024)} MB). Open "
                 "it from disk instead - nothing is uploaded that way.",
    }), 413


@app.errorhandler(Exception)
def _unhandled(exc):
    """No route failure is allowed to print a stack to his terminal.

    Flask's default is to log the exception through `app.logger`, which writes
    a full traceback to stderr - so a single failing request filled the
    console with seventeen lines, the app carried on serving, and the only
    record of it was a window that later got closed. The traceback is the most
    useful thing we have and the terminal is the worst place to keep it.
    """
    if isinstance(exc, HTTPException):
        return exc
    applog.note_failure(f"{request.method} {request.path}", exc,
                        to_console=True)
    return jsonify({
        "ok": False,
        "error": "Something went wrong handling that request.",
        "logPath": str(applog.log_path()),
    }), 500


_TOOLS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools")


def _raised_inside_a_tool(exc):
    """True when the exception was raised by code in tools/, not by the route.

    A route answers a KeyError as "missing field" because most are the route
    table reading `d["name"]` from the request. A KeyError raised further in -
    a tool indexing its own data - is a defect that would otherwise be reported
    to the page as a bad request and leave nothing in the log.
    """
    tb = exc.__traceback__
    if tb is None:
        return False
    while tb.tb_next is not None:
        tb = tb.tb_next
    try:
        here = os.path.abspath(tb.tb_frame.f_code.co_filename)
    except (OSError, ValueError):
        return False
    return os.path.normcase(here).startswith(os.path.normcase(_TOOLS_DIR + os.sep))


def _route_failed(exc, status=500, *, ok_key=False, prefix=""):
    """The one way a route that caught an exception answers the page.

    The page shows the exception's message - the tool's rule is that a failure
    explains itself - and never a traceback. A 500 is a fault, so its stack
    goes to the log file first: a route that catches and returns is otherwise
    the one failure that leaves no trace. A 400 is the request being wrong and
    is not logged, which keeps the log to faults - unless it is a KeyError a
    tool raised, which is a fault answered as a bad request.
    """
    if status >= 500 or (isinstance(exc, KeyError) and _raised_inside_a_tool(exc)):
        applog.note_failure(f"{request.method} {request.path}", exc)
    body = {"ok": False} if ok_key else {}
    body["error"] = f"{prefix}{exc}"
    return jsonify(body), status


def _required_bool(data, key):
    """A boolean the request has to state. Raises KeyError - which the cloud
    route answers as a 400 naming the field - when it is absent or is anything
    but true or false."""
    value = data[key]
    if not isinstance(value, bool):
        raise KeyError(f"{key} (must be true or false)")
    return value


# Requests that are in the middle of doing something, counted so a second
# launcher can tell a server that is idle from one that is halfway through an
# upload or a rewrite - see tools/relaunch.py. Polling routes are not work:
# the page asks them every few seconds whatever the server is doing.
_inflight_lock = threading.Lock()
_inflight = 0
_NOT_WORK = ("/api/version", "/api/update/status", "/api/cloud/progress")
_restarting = False

# Set once anything has asked /api/version. After a restart, how long
# _open_browser gives a waiting page to do that.
_page_asked = threading.Event()
RESTART_PAGE_WAIT_S = 8.0


def _is_work(path: str) -> bool:
    return path.startswith("/api/") and path not in _NOT_WORK


def _busy() -> bool:
    """Is the server in the middle of something that stopping it would lose?"""
    with _inflight_lock:
        working = _inflight > 0
    with _progress_lock:
        reporting = bool(_progress)
    return working or reporting or updater.update_running()


@app.before_request
def _count_work():
    global _inflight
    if _is_work(request.path):
        with _inflight_lock:
            _inflight += 1
        g._wd_counted = True
    return None


@app.teardown_request
def _uncount_work(_exc):
    global _inflight
    # `g` flag, not a path test: this runs for a request an earlier hook
    # refused too, and it must only undo what _count_work did.
    if g.pop("_wd_counted", False):
        with _inflight_lock:
            _inflight -= 1


@app.before_request
def _protect_local_api():
    """Keep browser pages outside this local server from calling its API.

    A custom request header makes cross-site form submissions fail and forces
    cross-origin JavaScript through a CORS preflight, which this server never
    authorizes. The Host and Origin checks also close the DNS-rebinding route
    and reject forged cross-origin requests before an action is dispatched.
    """
    if not request.path.startswith("/api/"):
        return None

    hostname = request.host.partition(":")[0].lower().rstrip(".")
    if hostname not in _LOCAL_API_HOSTS:
        return jsonify({"error": "local API request rejected"}), 403

    origin = request.headers.get("Origin")
    if origin and origin.rstrip("/") != request.host_url.rstrip("/"):
        return jsonify({"error": "cross-origin API request rejected"}), 403

    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        if request.headers.get(API_REQUEST_HEADER) != "1":
            return jsonify({"error": "missing local API request header"}), 403

    return None


def _attachment(filename: str) -> str:
    """A `Content-Disposition` value that survives the filename it is given.

    Three routes built this header by interpolating a name straight into
    `attachment; filename="{stem} (trimmed).esx"`. The name comes from a
    query parameter, so a double quote in it closes the field early and
    everything after it parses as further header parameters - the same shape
    as the attribute-escaping bug v2.146.1 fixed in the markup, one layer
    down.

    It also produced a header the browser could not read for an ordinary
    reason: a project named in anything but Latin-1 - an accent is enough -
    cannot travel in `filename=` at all, and what arrived was mojibake or a
    dropped header.

    So: the quote and the backslash are escaped, control characters go, and
    the real name travels in RFC 5987 `filename*` where every browser since
    IE9 reads it in preference. `filename=` keeps an ASCII fallback.
    """
    name = "".join(ch for ch in str(filename or "")
                   if ch.isprintable() and ch not in "\r\n")
    name = name.strip() or "download"
    ascii_name = name.encode("ascii", "replace").decode("ascii")
    quoted = ascii_name.replace("\\", "_").replace('"', "_")
    return (f'attachment; filename="{quoted}"; '
            f"filename*=UTF-8''{quote(name, safe='')}")


def _progress_setter(op_id):
    """Return a progress_cb bound to op_id. Empty op_id → no-op (backward compat)."""
    if not op_id:
        return None

    def _cb(stage=None, current=None, total=None, message=None):
        with _progress_lock:
            slot = _progress.setdefault(op_id, {})
            if stage is not None: slot["stage"] = stage
            if current is not None: slot["current"] = current
            if total is not None: slot["total"] = total
            if message is not None: slot["message"] = message
    return _cb


@app.after_request
def _no_cache(resp):
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    resp.headers["Pragma"] = "no-cache"
    resp.headers["Expires"] = "0"


    # `setdefault`, for the same reason the policy below is: this runs after
    # the route, so a plain assignment silently overwrites what a route
    # decided. `/settings` sets SAMEORIGIN because the settings panel frames
    # it, and this line replaced that with DENY - the panel rendered an empty
    # box and the header said the opposite of the policy beside it. Everything
    # that does not ask for something else still gets DENY.
    resp.headers.setdefault("X-Frame-Options", "DENY")
    # Set rather than overwritten, because one route needs a stricter policy
    # of its own - see `api_report_cover_get`, where a stored SVG has to be
    # served as a picture and never as a document. Clobbering it here would
    # have quietly undone that.
    resp.headers.setdefault("Content-Security-Policy", "frame-ancestors 'none'")
    # The browser uses the type we declare and never guesses a better one.
    # Every response here has a type the server chose deliberately - sniffed
    # magic bytes for the cover image, the extension for a static asset - so
    # there is nothing for a guess to improve on, and a guess is how a file
    # stored as one thing gets run as another.
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    return resp


#: Pages whose every control is a delegated `data-action` rather than an
#: inline handler, and which therefore carry a policy that forbids inline
#: script. Backlog item 10.
#:
#: **This list only grows.** A page joins it when its last inline handler
#: goes, and `tests/test_pages_with_a_strict_policy.py` fails if a page on it
#: gains one back - which is the failure that would otherwise be invisible,
#: because the control keeps working in the developer's browser right up
#: until the header is applied and then silently stops for the user.
#:
#: The header is per response, so this is a page-by-page rollout rather than
#: one switch. The remaining pages keep the permissive default until their
#: controls are converted; a partial policy on a page that still needs inline
#: script would break it.
CSP_STRICT_PAGES = {
    "home.html",
    "scale.html",
    "manual.html",
    "plantrim.html",
    "ap-rename.html",
    # Joined in v2.159.0, once their scripts stopped writing handlers into
    # markup as well - a page cannot be strict while its JavaScript builds an
    # `onclick`, and the guard fails it if one does.
    "capacity.html",
    "prep.html",
    "rename.html",
    "settings.html",
    "setup.html",
    # Joined in v2.160.0. These two needed their *scripts* converted as well:
    # `organizer.js` wrote eleven handlers into `innerHTML` and `report.js`
    # seventeen, and a page carrying this policy cannot have any.
    "organizer.html",
    "report.html",
    # Joined in v2.165.0. Quick Walls needed its drag-and-drop keybind
    # slots and the visual-swap panel converted as well, and the shared
    # dispatcher needed the drag, hover and paste events before either
    # could be expressed without an inline handler.
    "walls.html",
    # Joined in v2.170.0, and with it the rollout is complete - every page
    # the server serves forbids inline script. Cloud Manager was last because
    # it was largest: 107 handlers in the page and 74 more written from
    # cloud.js, including the row menus, which built their call as a string.
    "cloud.html",
}

#: What a converted page gets.
#:
#: `script-src 'self'` with no `'unsafe-inline'` is the whole point: an
#: injected `<script>` does not run even when an escaper is missed, which is
#: the second line of defence behind this suite's 264 `innerHTML`
#: assignments. It also forbids `eval`, which is why the dispatcher resolves a
#: dotted name by walking `window` rather than evaluating it.
#:
#: **`style-src` keeps `'unsafe-inline'` and that is deliberate.** A style
#: attribute is not a script: the worst it does is move something on the page,
#: and several tools position elements by writing `style.left` at runtime.
#: Forbidding it would break them to close a hole nothing in the sweep found.
#:
#: `img-src` allows `data:` and `blob:` because every tool here renders floor
#: plans the browser built itself from an `.esx` in memory. `connect-src
#: 'self'` keeps a page from talking to anything but this server, which is
#: what the "no telemetry" promise means in practice.
STRICT_CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "font-src 'self'; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-ancestors 'none'"
)


#: The strict policy with framing narrowed to this origin instead of forbidden.
#: `/settings` is the only page a tool may frame, because the settings panel is
#: an iframe of it - see `settings_page`. Built from STRICT_CSP so a directive
#: added there is carried here without anybody remembering.
SETTINGS_CSP = STRICT_CSP.replace("frame-ancestors 'none'",
                                  "frame-ancestors 'self'")


def _page(filename: str):
    """Serve a tool page, with the strict policy if it has earned one."""
    resp = send_from_directory(WEB, filename)
    if filename in CSP_STRICT_PAGES:
        # Set rather than `setdefault`: `_no_cache` runs afterwards and uses
        # `setdefault`, so this wins and the permissive default never lands
        # on a converted page.
        resp.headers["Content-Security-Policy"] = STRICT_CSP
    return resp


@app.route("/")
def home():
    return _page("home.html")


@app.route("/cloud")
def cloud():
    if (WEB / "cloud.html").exists():
        return _page("cloud.html")
    return "Cloud Manager UI is being set up…", 200


@app.route("/walls")
def walls():
    return _page("walls.html")


@app.route("/squirrel")
def organizer():
    return _page("organizer.html")


@app.route("/organizer")
def organizer_legacy_redirect():
    return redirect("/squirrel", code=302)


@app.route("/scale")
def scale():
    return _page("scale.html")


@app.route("/report")
def report():
    return _page("report.html")


@app.route("/capacity")
def capacity():
    return _page("capacity.html")


@app.route("/plantrim")
def plantrim():
    return _page("plantrim.html")


@app.route("/prep")
def prep():
    return _page("prep.html")


@app.route("/aprename")
def aprename():
    return _page("ap-rename.html")



@app.route("/rename")
@app.route("/squirrel/rename")
def squirrel_rename():
    return _page("rename.html")


@app.route("/setup")
def setup():
    return _page("setup.html")


@app.route("/settings")
def settings_page():
    """The one document in the suite that may be framed, and only by us.

    Every tool opens settings in a panel over itself rather than navigating to
    it, because navigating away unloads the page - and a project dropped into
    Report lives in that page's memory, so changing one default cost the
    project and the configure step with it. The panel is an iframe of this
    page, which keeps one settings page rather than a copy of its controls per
    tool.

    `_no_cache` sends `X-Frame-Options: DENY` and `frame-ancestors 'none'` to
    everything, which is the right default and stays the default; this is the
    single exception and it is narrowed twice over. `SAMEORIGIN` and
    `frame-ancestors 'self'` allow only this origin, and the server binds to
    127.0.0.1, so "this origin" is this machine. Nothing else gains it: the
    cover image route sets its own stricter policy and is untouched.
    """
    resp = _page("settings.html")
    resp.headers["X-Frame-Options"] = "SAMEORIGIN"
    # Derived from the strict policy rather than written out, and only the one
    # directive changes. Replacing the header wholesale was the first version
    # of this line, and it silently dropped `default-src`, `script-src` and
    # every other protection `settings.html` earned when it joined
    # CSP_STRICT_PAGES - a framing change quietly undoing a hardening pass.
    resp.headers["Content-Security-Policy"] = SETTINGS_CSP
    return resp


@app.route("/manual")
def manual():
    """The whole user manual, rendered from `docs/USER_MANUAL.md`.

    Rendered per request rather than cached: the file is 1200 lines, the
    conversion is milliseconds, and a cache would mean editing the manual and
    not seeing it change - which is exactly the friction that let the manual
    drift out of date while nothing served it at all.
    """
    from tools import manual as manual_render
    resp = Response(manual_render.render_page(), mimetype="text/html")
    # Built from `web/manual.html`, which is on the converted list - but this
    # route never goes through `_page`, so the policy has to be applied here
    # too. A page that is strict as a file and permissive as a response is the
    # worst of both: it looks converted and is not.
    if "manual.html" in CSP_STRICT_PAGES:
        # SETTINGS_CSP rather than STRICT_CSP: identical but for framing, which
        # this origin is allowed. The guide is the other page a tool is
        # consulted from and returned to, so it opens in the same panel as
        # `/settings` - looking something up used to unload the project in
        # front of him exactly as changing a setting did.
        resp.headers["Content-Security-Policy"] = SETTINGS_CSP
        resp.headers["X-Frame-Options"] = "SAMEORIGIN"
    return resp


# There is one guide for the whole suite, with a chapter per tool, and it is the
# manual. These addresses used to be five separate pages covering four of the
# ten tools, under a menu name a hair away from the manual's own - so the same
# question had two answers and they drifted. By the time the two were merged,
# the manual was wrong about what applying a wall template does and about a
# backup copy that nothing had written since v2.141.0, and the guide pages were
# right; on other points it was the other way round. One document cannot
# disagree with itself.
#
# They redirect rather than 404: they were linked from every page for a long
# time and are bookmarkable. Each lands on its own chapter, which is what the
# reader wanted from the old address.
GUIDE_REDIRECTS = {
    "/guide": "/manual#quick-walls",
    "/guide-cloud": "/manual#cloud-manager",
    "/guide-squirrel": "/manual#squirrel",
    "/guide-organizer": "/manual#squirrel",
    "/guide-plantrim": "/manual#plantrim",
    "/guide-report": "/manual#report",
}


def _guide_redirect():
    return redirect(GUIDE_REDIRECTS[request.path], code=302)


for _rule in GUIDE_REDIRECTS:
    app.add_url_rule(_rule, "guide_redirect_" + _rule.strip("/").replace("-", "_"),
                     _guide_redirect)


@app.route("/assets/<path:fn>")
def assets(fn):
    resp = send_from_directory(WEB / "assets", fn)
    if fn.endswith((".js", ".css")):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.route("/favicon.ico")
def favicon():


    return send_from_directory(WEB, "favicon.ico", mimetype="image/vnd.microsoft.icon")


# PlanTrim posts the .esx itself rather than a path: the page is a drop zone
# like Quick Walls and Report, and a dropped file has no filesystem path. The
# bytes land in a temp file, the trimmer works on that, and the caller gets
# either a JSON report (analyze) or the trimmed archive (trim). The user's own
# file is never opened for writing.
# Quick Walls opens projects by drag and drop, and a dropped file gives the
# browser no filesystem path - so "open the folder this came from" needs the
# server to have opened it. "Open from disk" uses the native picker here and the
# path is kept server-side only: /api/walls/reveal takes no arguments at all, so
# the browser can never hand a path to a command line.
_WALLS_PROJECT = {"path": None}

def _choose_esx(use_current=False):
    """The project a tool is to open from disk: the current one, or one chosen
    in the native dialog. Returns (Path, None), or (None, a JSON response).

    Quick Walls and Prep each carried a copy of the dialog code, so a change to
    one - where it opens, what it says when it cannot - missed the other. The
    dialog starts in the current project's folder, because the next project is
    usually beside the last.
    """
    if use_current:
        path = current_project.current_path()
        if path is None:
            return None, jsonify({
                "ok": False,
                "error": "The current project is not where it was. Choose it "
                         "again."})
        return path, None

    from tools.folder_organizer import _tk_dialog_result
    start = current_project.current()
    initial = start["dir"] if start and os.path.isdir(start["dir"]) else ""
    code = (
        "import tkinter as tk\n"
        "from tkinter import filedialog\n"
        "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True)\n"
        "kw = {'title': 'Open an Ekahau project (.esx)', "
        "'filetypes': [('Ekahau project', '*.esx'), ('All files', '*.*')]}\n"
        "d = %r\n"
        "if d: kw['initialdir'] = d\n"
        "p = filedialog.askopenfilename(**kw)\n"
        "print(p or '')\n"
    ) % initial
    res = _tk_dialog_result(code)
    if not res["ran"]:
        # A picker that never opened is not a cancel. Saying so is what lets
        # the page offer the ordinary browse dialog instead of leaving a button
        # that does nothing.
        return None, jsonify({"ok": False, "code": "picker_unavailable",
                              "error": "Could not open the file picker — %s."
                                       % res["why"]})
    if not res["path"]:
        return None, jsonify({"ok": False, "code": "cancelled",
                              "error": "No file selected"})
    path = Path(res["path"])
    if not path.is_file():
        return None, jsonify({"ok": False, "error": "That file could not be opened"})
    return path, None


@app.route("/api/walls/<action>", methods=["POST"])
def api_walls(action):
    try:
        if action == "pick":
            data = request.get_json(silent=True) or {}
            path, refused = _choose_esx(bool(data.get("useCurrent")))
            if refused is not None:
                return refused
            _WALLS_PROJECT["path"] = str(path)
            current_project.set_current(path)
            return jsonify({"ok": True, "name": path.name, "dir": str(path.parent)})

        if action == "read":
            path = _WALLS_PROJECT.get("path")
            if not path or not Path(path).is_file():
                return jsonify({"error": "no project opened from disk"}), 404
            return send_file(path, mimetype="application/octet-stream")

        if action == "reveal":
            path = _WALLS_PROJECT.get("path")
            if not path:
                return jsonify({"ok": False, "error": "no source folder known"})
            # Cosmetic by design: a failure here never means the save failed.
            return jsonify(reveal_tool.reveal(path))

        if action == "forget":
            _WALLS_PROJECT["path"] = None
            return jsonify({"ok": True})

        if action == "audit":
            # Quick Walls holds the project open in the browser, so it posts
            # the two documents rather than a path. The rule stays in
            # tools/wall_audit.py - one implementation, reachable from both the
            # folder sweep and the editor.
            from tools import wall_audit
            payload = request.get_json(silent=True) or {}
            findings = wall_audit.audit_members(
                payload.get("wallTypes") or [],
                payload.get("wallSegments") or [],
                segment_counts=payload.get("segmentCounts") or None)
            return jsonify({"ok": True, "findings": [
                {"wallTypeId": f.wall_type_id,
                 "wallType": f.wall_type,
                 "segments": f.segments,
                 "dbTotal": round(f.db_total, 2),
                 "suggestedM": f.suggested_m,
                 "suggestedFt": (None if f.suggested_ft is None
                                 else round(f.suggested_ft, 1)),
                 "why": f.suggestion_source,
                 "severity": round(f.severity, 1)}
                for f in findings]})

        if action in ("area_presets", "area_preset_save", "area_preset_delete"):
            # Attenuation-area presets: the built-in two and the ones he keeps.
            # A refused preset is the request being wrong (a 400, not logged as
            # a fault); the reason is a sentence from tools/area_presets.py and
            # goes back through the one helper every route answers with.
            from tools import area_presets
            payload = request.get_json(silent=True) or {}
            try:
                if action == "area_preset_save":
                    items = area_presets.save(payload.get("preset"))
                elif action == "area_preset_delete":
                    items = area_presets.delete(payload.get("name"))
                else:
                    items = area_presets.all_presets()
            except ValueError as exc:
                return _route_failed(exc, 400, ok_key=True)
            return jsonify({"ok": True, "presets": items})

        return jsonify({"error": "unknown action: " + action}), 404
    except Exception as e:
        return _route_failed(e)


@app.route("/api/capacity/<action>", methods=["POST"])
def api_capacity(action):
    """Capture a capacity template, and preview applying one.

    Nothing here writes to a project. `analyze` and `plan` take the .esx as the
    request body because it is a whole archive; the rest are ordinary JSON.
    """
    if action in ("analyze", "plan", "apply"):
        blob = request.get_data(cache=False)
        if not blob:
            return jsonify({"error": "no file received"}), 400
        name = request.args.get("name") or "project.esx"
        tmpdir = tempfile.mkdtemp(prefix="wd-capacity-")
        try:
            src = Path(tmpdir) / "in.esx"
            src.write_bytes(blob)
            esx_guard.check(src)
            if action == "analyze":
                out = capacity_profiles.extract(str(src))
                out["source"] = name
                return jsonify(out)

            tpl_file = request.args.get("template") or ""
            tpl = next((t for t in capacity_profiles.list_templates()["templates"]
                        if t.get("_file") == tpl_file), None)
            if tpl is None:
                return jsonify({"ok": False, "error": "That template is no longer there."}), 404
            replace = request.args.get("replace") == "1"

            if action == "plan":
                out = capacity_profiles.plan_application(
                    str(src), tpl, request.args.get("occupants"), replace_existing=replace,
                    floor_occupants=request.args.get("floorOccupants"),
                    existing=request.args.get("existing"),
                    floor_existing=request.args.get("floorExisting"),
                    floor_areas=request.args.get("floorAreas"))
                out["source"] = name
                return jsonify(out)

            # apply: the uploaded copy is the source and a new archive is built
            # beside it. The project on the user's disk is never opened for
            # writing by this route at all - the result comes back as a
            # download, so saving over the original stays their decision.
            dest = Path(tmpdir) / "out.esx"
            out = capacity_profiles.apply_to(
                str(src), str(dest), tpl, request.args.get("occupants"),
                replace_existing=replace,
                floor_occupants=request.args.get("floorOccupants"),
                existing=request.args.get("existing"),
                floor_existing=request.args.get("floorExisting"),
                floor_areas=request.args.get("floorAreas"))
            out["source"] = name
            if not out.get("ok"):
                return jsonify(out), 400
            if not out.get("written"):
                # Nothing to write is a success with no file attached.
                return jsonify(out)

            stem = Path(name).stem or "project"
            response = make_response(dest.read_bytes())
            response.headers["Content-Type"] = "application/octet-stream"
            response.headers["Content-Disposition"] = _attachment(
                f"{stem} (capacity).esx")
            report = {k: out[k] for k in
                      ("ok", "occupants", "totalDevices", "floorsWritten",
                       "perFloor", "occupantsWritten", "devicesWritten",
                       "areasReshaped", "areasCleared", "areasDrawn",
                       "floorsSkipped", "areasReplaced", "areasLeftInPlace",
                       "profilesCreated", "orphanAreasIgnored")}
            response.headers["X-WD-Capacity-Report"] = quote(json.dumps(report))
            return response
        # A refusal, not a fault: the archive is answerable, it is just
        # not something it is safe to read. 400 rather than 500 so the
        # page shows the sentence instead of "something went wrong".
        except esx_guard.HostileArchive as e:
            return _route_failed(e, 400, ok_key=True)
        except Exception as e:
            return _route_failed(e, ok_key=True)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    data = request.get_json(silent=True) or {}
    try:
        if action == "templates":
            return jsonify(capacity_profiles.list_templates())
        if action == "derive":
            return jsonify(capacity_profiles.derive_template(
                data.get("extracted") or {}, data.get("occupants"), data.get("name") or ""))
        if action == "save":
            return jsonify(capacity_profiles.save_template(data.get("template") or {}))
        if action == "build":
            built = capacity_profiles.build_template(data.get("spec") or {})
            if not built.get("ok"):
                return jsonify(built)
            # `replaces` is the template being edited. Removing it when the
            # name moved on, and refusing a name another template already
            # has, both happen in `save_template`: deciding here compared the
            # two file names as strings, which on Windows and macOS deleted a
            # template renamed only in case, and nothing stopped a save over
            # a different template of the same name.
            saved = capacity_profiles.save_template(built, replaces=data.get("replaces"))
            if not saved.get("ok"):
                return jsonify(saved)
            return jsonify(dict(saved, template=built))
        if action == "delete":
            return jsonify(capacity_profiles.delete_template(data.get("file") or ""))
    except Exception as e:
        return _route_failed(e, ok_key=True)
    return jsonify({"error": f"unknown action: {action}"}), 404


def _plantrim_suggest(src: Path) -> dict:
    """Propose a keep-region per floor by comparing the sheets to each other.

    Suggestions are returned, never applied: the page fills the editor with them
    and the user confirms or drags. Detection that cannot be checked is exactly
    what the manual box exists to escape.
    """
    import zipfile

    try:
        with zipfile.ZipFile(src) as z:
            names = set(z.namelist())
            if "floorPlans.json" not in names:
                return {"ok": False, "error": "Not an Ekahau project"}
            plans = json.loads(z.read("floorPlans.json")).get("floorPlans", [])
            floors = []
            for plan in plans:
                member = "image-" + str(plan.get("imageId"))
                if member not in names:
                    continue
                blob = z.read(member)
                if esx_trimmer.image_kind(blob) not in ("PNG", "JPEG"):
                    continue  # nothing to compare pixel-wise
                floors.append((plan.get("id"), blob,
                               int(plan.get("width") or 0),
                               int(plan.get("height") or 0)))
        if not floors:
            return {"ok": True, "suggestions": []}
        return {"ok": True,
                "suggestions": [s.as_dict() for s in plan_detect.suggest(floors)]}
    except Exception as exc:
        # The detail goes to the log, never to the page: an exception's text
        # can carry his full path, and a response is not a place for it. What
        # he needs to know is that no box was proposed and that he can draw.
        applog.note_failure("comparing floor plan sheets", exc)
        return {"ok": False, "error": "Could not compare the sheets in this project. "
                                      "Draw the box on the plan instead."}


@app.route("/api/plantrim/<action>", methods=["POST"])
def api_plantrim(action):
    # The box store speaks JSON; analyze and trim carry the archive itself, so
    # they are handled below rather than sharing this path.
    if action in ("boxes_load", "boxes_save"):
        data = request.get_json(silent=True) or {}
        project_id = data.get("projectId") or ""
        if not project_id:
            return jsonify({"ok": True, "boxes": {}})
        if action == "boxes_load":
            return jsonify({"ok": True, "boxes": plantrim_store.load(project_id)})
        return jsonify({"ok": True,
                        "boxes": plantrim_store.save(project_id, data.get("boxes"))})

    if action not in ("analyze", "trim", "suggest"):
        return jsonify({"error": f"unknown action: {action}"}), 404

    blob = request.get_data(cache=False)
    if not blob:
        return jsonify({"error": "no file received"}), 400

    name = request.args.get("name") or "project.esx"
    stem = Path(name).stem or "project"
    # A preset name, "60.96m" for a custom distance, or a bare integer for the
    # legacy pixel form. One reader, so the two routes cannot disagree.
    margin = esx_trimmer.parse_margin(request.args.get("margin", ""))

    # Boxes the user drew, keyed by floorPlanId. They ride in a query parameter
    # because the body is already the raw .esx; a dozen floors of four integers
    # each is a few hundred characters, well inside what a URL carries.
    boxes = None
    raw_boxes = request.args.get("boxes")
    if raw_boxes:
        try:
            parsed = json.loads(raw_boxes)
        except ValueError:
            return jsonify({"error": "boxes was not valid JSON"}), 400
        if not isinstance(parsed, dict):
            return jsonify({"error": "boxes must be an object keyed by floor id"}), 400
        boxes = {}
        for fid, box in parsed.items():
            if not (isinstance(box, (list, tuple)) and len(box) == 4):
                return jsonify({"error": f"box for {fid} must be four numbers"}), 400
            boxes[fid] = box

    tmpdir = tempfile.mkdtemp(prefix="wd-plantrim-")
    try:
        src = Path(tmpdir) / "in.esx"
        src.write_bytes(blob)
        esx_guard.check(src)
        if action == "suggest":
            return jsonify(_plantrim_suggest(src))

        if action == "analyze":
            return jsonify(esx_trimmer.api_analyze(str(src), margin, boxes=boxes))

        dest = Path(tmpdir) / "out.esx"
        result = esx_trimmer.api_trim_to(str(src), str(dest), margin, boxes=boxes)
        if not result.get("ok"):
            return jsonify(result), 400

        payload = dest.read_bytes()
        response = make_response(payload)
        response.headers["Content-Type"] = "application/octet-stream"
        response.headers["Content-Disposition"] = _attachment(
            f"{stem} (trimmed).esx")
        # The report rides along in a header so the page can show the numbers
        # without a second round trip carrying the whole archive again.
        response.headers["X-PlanTrim-Report"] = quote(json.dumps({
            "trimmedCount": result["trimmedCount"],
            "repairedCount": result.get("repairedCount", 0),
            "floorCount": result["floorCount"],
            "bytesBefore": result["bytesBefore"],
            "bytesAfter": result["bytesAfter"],
            "droppedCount": sum(f.get("droppedCount") or 0 for f in result.get("floors") or []),
        }))
        return response
    # A refusal, not a fault: the archive is answerable, it is just not
    # something it is safe to read. 400 rather than 500 so the page shows
    # the sentence instead of "something went wrong".
    except esx_guard.HostileArchive as e:
        return _route_failed(e, 400, ok_key=True)
    except Exception as e:
        return _route_failed(e)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


ORGANIZER_ACTIONS = {
    "pick_folder":  lambda d: fo.pick_folder(),
    "set_folder":   lambda d: fo.set_folder(d["path"]),
    "scan":         lambda d: fo.scan(d.get("root"), d.get("excluded"),
                                      d.get("overrides")),
    "execute":      lambda d: fo.execute(d.get("root"), d.get("excluded"), d.get("overrides")),
    "undo":         lambda d: fo.undo(d.get("root")),
    "has_undo":     lambda d: fo.has_undo(d.get("root")),
    "suggest_groups": lambda d: fo.suggest_groups(d.get("root")),
    "apply_grouping": lambda d: fo.apply_grouping(d.get("root"), d.get("groups")),
    "migrate_subfolders": lambda d: fo.migrate_subfolders(d.get("root"), d.get("renames")),
    "detect_rename_style": lambda d: fo.detect_rename_style(d.get("root")),
    "preview_bulk_rename": lambda d: fo.preview_bulk_rename(d.get("root"), d.get("rename")),
    "execute_bulk_rename": lambda d: fo.execute_bulk_rename(d.get("items")),
    "get_config":   lambda d: fo.get_config(),
    "set_config":   lambda d: fo.set_config(d.get("config", {})),
    "reset_config": lambda d: fo.reset_config(),
    "create_project_folder": lambda d: fo.create_project_folder(d["name"], d.get("root"), d.get("subfolders")),
    "list_root_folders": lambda d: fo.list_root_folders(d.get("root")),
    "pick_esx_file": lambda d: _remember_picked_esx(fo.pick_esx_file()),
    "pick_output_folder": lambda d: fo.pick_output_folder(d.get("default")),
    "list_floorplans": lambda d: fo.list_floorplans(d["path"]),
    "extract_floorplans": lambda d: fo.extract_floorplans(d["path"], d.get("selections"), d.get("out_dir"), d.get("floor_ids")),
    "save_esx_info": lambda d: fo.save_esx_info(d["path"]),
}


# Paths the native .esx picker has handed to a page, keyed by the exact string
# the page was given. /api/report/open_esx serves only these: the page names a
# file the user chose in a dialog on this machine, and the path that is read
# is the one recorded here, never the one in the request.
_PICKED_ESX: dict[str, Path] = {}


def _remember_picked_esx(result: dict) -> dict:
    picked = result.get("path") if isinstance(result, dict) else None
    if result.get("ok") and picked:
        _PICKED_ESX[str(picked)] = Path(picked)
        current_project.set_current(picked)
    return result


@app.route("/api/organizer/<action>", methods=["POST"])
def api_organizer(action):
    fn = ORGANIZER_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404
    try:
        data = request.get_json(silent=True) or {}
        return jsonify(fn(data))
    except KeyError as e:
        return _route_failed(e, 400, prefix="missing field: ")
    except Exception as e:
        return _route_failed(e)



RENAME_ACTIONS = {
    "pick_folder":          lambda d: rm.pick_folder(),
    "get_default_root":     lambda d: rm.get_default_root(),
    "load_directory":       lambda d: rm.load_directory(d["csv_text"], d.get("column_map", {})),
    "get_directory":        lambda d: rm.get_directory(),
    "get_tokens":           lambda d: rm.get_tokens(),
    "preview_folder_rename": lambda d: rm.preview_folder_rename(
                                d["root"], d["format"], d.get("separator", " - "),
                                d.get("manual_values")),
    "execute_folder_rename": lambda d: rm.execute_folder_rename(d["root"], d["renames"]),
    "preview_file_rename":  lambda d: rm.preview_file_rename(
                                d["root"], d["format"], d.get("separator", " - "),
                                skip=set(d["skip"]) if "skip" in d else None,
                                subfolder_names=d.get("subfolder_names")),
    "execute_file_rename":  lambda d: rm.execute_file_rename(d["root"], d["renames"]),
    "detect_rename_style":  lambda d: rm.detect_rename_style(d.get("root")),
    "preview_bulk_rename":  lambda d: rm.preview_bulk_rename(
                                d.get("root"), d.get("rules"),
                                skip=set(d["skip"]) if "skip" in d else None,
                                subfolder_names=d.get("subfolder_names")),
    "execute_bulk_rename":  lambda d: rm.execute_bulk_rename(d.get("items"),
                                                             d.get("root")),
    "gap_report":           lambda d: rm.gap_report(d["root"]),
    "undo_last":            lambda d: rm.undo_last(d["type"], d.get("root")),
    "save_profile":         lambda d: rm.save_profile(
                                d["name"], d.get("folder_format", ""),
                                d.get("file_format", ""), d.get("separator", " - "),
                                d.get("file_rules"),
                                overwrite=d.get("overwrite") is True),
    "delete_profile":       lambda d: rm.delete_profile(d["name"]),
    "list_profiles":        lambda d: rm.list_profiles(),
    "generate_csv_template": lambda d: rm.generate_csv_template(d.get("format", "")),
    "prefill_from_folders": lambda d: rm.prefill_from_folders(
                                d["root"], d.get("format", "")),
}


@app.route("/api/rename/<action>", methods=["POST"])
def api_rename(action):
    fn = RENAME_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404
    try:
        data = request.get_json(silent=True) or {}
        return jsonify(fn(data))
    except KeyError as e:
        return _route_failed(e, 400, prefix="missing field: ")
    except Exception as e:
        return _route_failed(e)


TEMPLATE_ACTIONS = {
    "get_folder":   lambda d: ts.get_folder(),
    "scan":         lambda d: ts.scan(),
    "save":         lambda d: ts.save(d["name"], d["wallTypes"],
                                      overwrite=bool(d.get("overwrite"))),
    "delete":       lambda d: ts.delete(d["filename"]),
    "defaults":     lambda d: ts.get_defaults(),
}


@app.route("/api/templates/<action>", methods=["POST"])
def api_templates(action):
    fn = TEMPLATE_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404
    try:
        data = request.get_json(silent=True) or {}
        return jsonify(fn(data))
    except KeyError as e:
        return _route_failed(e, 400, prefix="missing field: ")
    except Exception as e:
        return _route_failed(e)


def _checked_patch(patch):
    """A settings patch, refused if it points the project folder somewhere
    that can never be one (see cloud_manager.unsafe_project_folder)."""
    section = patch.get("global") if isinstance(patch, dict) else None
    folder = section.get("output_dir") if isinstance(section, dict) else None
    if folder:
        why = unsafe_project_folder(folder)
        if why:
            raise ValueError(why)
    return patch


#: True only in a server the Start file launched; set by main(). See
#: browser_link.started_by_start_file.
_owns_browser_link = False


def _sync_browser_link():
    """Make the registration match the setting. Returns why it could not."""
    if not _owns_browser_link:
        return None
    try:
        # Strict: settings that cannot be read say nothing about this one, so
        # the registration is left as it is.
        settings = suite_settings.load_settings(strict=True)
        browser_link.sync(settings["global"].get("browser_link") is not False, PORT)
    except Exception as exc:
        applog.note_failure("changing the browser bookmark link", exc)
        return str(exc)
    return None


SETTINGS_ACTIONS = {
    "get":              lambda d: {"ok": True, "settings": suite_settings.load_settings(),
                                   "browserLink": browser_link.supported()},
    "update":           lambda d: {"ok": True, "settings": suite_settings.update_settings(_checked_patch(d.get("patch", {})))},
    "needs_setup":      lambda d: {"ok": True, "needed": suite_settings.needs_setup()},
    "complete_setup":   lambda d: {"ok": True, "settings": suite_settings.update_settings(
                            {"setup_complete": True, **_checked_patch(d.get("patch", {}))})},
    "reset_setup":      lambda d: {"ok": True, "settings": suite_settings.update_settings(
                            {"setup_complete": False})},
    # Backup and restore. `browser` carries the page's own localStorage, which
    # the server cannot see; export folds it into the bundle and import hands
    # the keys back for the page to write, because localStorage belongs to the
    # browser rather than to us.
    "export":         lambda d: {"ok": True,
                            "filename": settings_backup.suggested_filename(),
                            "bundle": settings_backup.export_bundle(
                                browser=d.get("browser") or {}),
                            "takenAt": settings_backup.note_export_taken()},
    "import_preview": lambda d: settings_backup.preview_import(
                            d.get("bundle"), browser=d.get("browser") or {}),
    "import_apply":   lambda d: settings_backup.apply_import(
                            d.get("bundle") or {},
                            sections=d.get("sections")
                                     or ("settings", "files", "browser")),
}

# Prep can work from a dropped file or from one opened through the native
# picker, and the difference is not cosmetic. His projects run to a couple of
# hundred megabytes; a dropped file has no filesystem path, so the browser has
# to upload the whole archive for the preview and again for the run. Opened from
# disk, the server reads the file where it already is and writes the prepared
# copy back beside it - no upload at all, and the result lands in the project
# folder he is about to reopen in Ekahau rather than in Downloads.
#
# Same rule as Quick Walls: the path lives here and only here. /api/prep/reveal
# takes no arguments, so the browser can never hand a path to a command line.
_PREP_PROJECT = {"path": None, "written": None}


def _prep_project_facts(src):
    """What the workbench needs to know about the project besides the plan.

    * ``projectId`` - the key PlanTrim stores drawn boxes under. The page saves
      the boxes it draws under the same key, so a box drawn in either tool is
      the same box in both.
    * ``boxes`` - the boxes already saved for it.
    * ``floors`` - every floor's id, name and size in plan units, which is the
      space a box is drawn in. A project opened from disk is never in the
      browser, so this is the only place the page can learn them.

    Any failure to read them is silent and means "none" - a convenience that
    cannot be loaded must never stop a prepare.
    """
    import zipfile
    facts = {"projectId": "", "boxes": {}, "floors": []}
    try:
        with zipfile.ZipFile(src) as z:
            names = set(z.namelist())
            if "project.json" in names:
                facts["projectId"] = str(
                    (json.loads(z.read("project.json")).get("project") or {}).get("id") or "")
            if "floorPlans.json" in names:
                facts["floors"] = [
                    {"id": f.get("id"), "name": f.get("name") or "(unnamed)",
                     "w": round(float(f.get("width") or 0)),
                     "h": round(float(f.get("height") or 0))}
                    for f in json.loads(z.read("floorPlans.json")).get("floorPlans") or []
                    if isinstance(f, dict) and f.get("id")]
    except Exception:
        return facts
    facts["boxesSetAside"] = {}
    if facts["projectId"]:
        try:
            facts["boxes"] = plantrim_store.load(facts["projectId"]) or {}
        except Exception:
            facts["boxes"] = {}
    # A cropped copy keeps the project id, so a box drawn on the full-size
    # original comes back for the smaller "(prepared)" sheet. Used there it
    # crops the plan a second time and cuts whatever was placed since. Such a
    # box is set aside - still stored, for the file it was drawn on - and named
    # to the page so it can say why it was not used.
    sheets = {f["id"]: (f["w"], f["h"]) for f in facts["floors"]}
    for fid in list(facts["boxes"]):
        size = sheets.get(fid)
        if size and not esx_trimmer.box_fits_sheet(facts["boxes"][fid], *size):
            facts["boxesSetAside"][fid] = facts["boxes"].pop(fid)
    return facts


def _prep_boxes_from(arg):
    """The boxes the page sent, as ``{floorId: [x0, y0, x1, y1]}``, or None.

    None means the page did not say, which is not the same as an empty map:
    empty is "every floor automatic", sent after he took his boxes away.
    """
    if arg is None:
        return None
    try:
        return plantrim_store.clean_boxes(json.loads(arg))
    except ValueError:
        return {}


_PREP_IMAGE_TYPES = {"png": "image/png", "jpeg": "image/jpeg", "gif": "image/gif",
                     "webp": "image/webp", "bmp": "image/bmp",
                     "svg": "image/svg+xml"}


def _prep_floor_image(floor_id):
    """One floor's plan image from the project opened from disk, for the map.

    A dropped project is already in the browser and is read there; one opened
    from disk never is, which is the point of that route. So this hands over
    one floor at a time, chosen by floor id out of the project's own
    floorPlans.json - never a member name from the request, so nothing but a
    listed plan image can come back.

    Served with a sandbox policy because a CAD import is SVG, and an SVG
    opened as a document can run script.
    """
    import zipfile
    path = _PREP_PROJECT.get("path")
    if not path or not Path(path).is_file():
        return jsonify({"ok": False, "error": "No project is open from disk."}), 404
    try:
        with zipfile.ZipFile(path) as z:
            plans = json.loads(z.read("floorPlans.json")).get("floorPlans") or []
            plan = next((p for p in plans if p.get("id") == floor_id), None)
            image_id = plan and plan.get("imageId")
            if not image_id:
                return jsonify({"ok": False, "error": "That floor has no plan image."}), 404
            blob = z.read("image-" + str(image_id))
    except KeyError:
        return jsonify({"ok": False, "error": "That floor's image is missing from the archive."}), 404
    except (zipfile.BadZipFile, ValueError, OSError) as e:
        # The detail goes to the log: an OSError carries his full path.
        applog.note_failure("prep floor image", e)
        return jsonify({"ok": False, "error": "Could not read the floor plan "
                                              "image from the project."}), 400
    kind = image_format.sniff(blob[:512])
    resp = Response(blob, mimetype=_PREP_IMAGE_TYPES.get(kind, "application/octet-stream"))
    resp.headers["Content-Security-Policy"] = "sandbox"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.route("/api/prep/<action>", methods=["POST"])
def api_prep(action):
    """Trim, area and wall-type a new project in one pass.

    Built out of the PlanTrim and Capacity routes: everything but the archive
    rides in query parameters. A dropped archive arrives in the body; one opened
    from disk is read where it lies, and `?source=disk` says which.

    The original is never written over either way. Dropped, the result comes
    back as a download; opened from disk, it is written alongside as
    "<name> (prepared).esx" - a new file, so keeping or discarding it stays the
    user's decision. That naming *is* the safety here, and it is why nothing
    in this suite copies a project aside any more.

    The order the steps run in is the pipeline's business, not this route's.
    Whatever set of steps arrives is passed through as a set for exactly that
    reason - see tools/prep_pipeline.py, where getting it wrong is a refusal
    rather than a project that was quietly never cropped.
    """
    if action == "pick":
        data = request.get_json(silent=True) or {}
        path, refused = _choose_esx(bool(data.get("useCurrent")))
        if refused is not None:
            return refused
        _PREP_PROJECT["path"] = str(path)
        _PREP_PROJECT["written"] = None
        current_project.set_current(path)
        return jsonify({"ok": True, "name": path.name, "dir": str(path.parent),
                        "bytes": path.stat().st_size})

    if action == "reveal":
        # Whatever was produced last, falling back to where it came from.
        # Cosmetic by design: a failure here never means the save failed.
        target = _PREP_PROJECT.get("written") or _PREP_PROJECT.get("path")
        if not target:
            return jsonify({"ok": False, "error": "no folder known"})
        return jsonify(reveal_tool.reveal(target))

    if action == "forget":
        _PREP_PROJECT["path"] = None
        _PREP_PROJECT["written"] = None
        return jsonify({"ok": True})

    if action == "templates":
        return jsonify({
            "ok": True,
            "wall": [{"name": t["name"], "file": t["file"],
                      "builtin": t["builtin"], "count": len(t.get("wallTypes") or [])}
                     for t in ts.scan().get("templates", [])],
            "capacity": capacity_profiles.list_templates().get("templates", []),
        })

    if action == "image":
        return _prep_floor_image(request.args.get("floor") or "")

    if action not in ("plan", "run", "suggest"):
        return jsonify({"error": f"unknown action: {action}"}), 404

    # Opened from disk, the archive is read where it lies and nothing is
    # uploaded. His projects run to a couple of hundred megabytes and the
    # preview re-runs on every change, so this is the difference between a
    # page that responds and one that does not.
    from_disk = request.args.get("source") == "disk"
    on_disk = Path(_PREP_PROJECT["path"]) if (from_disk and _PREP_PROJECT["path"]) else None
    if from_disk and (on_disk is None or not on_disk.is_file()):
        return jsonify({"ok": False, "error": "That project is no longer where it "
                                              "was opened from. Open it again."}), 404

    blob = None
    if not from_disk:
        blob = request.get_data(cache=False)
        if not blob:
            return jsonify({"ok": False, "error": "no file received"}), 400

    name = (on_disk.name if on_disk else None) or request.args.get("name") or "project.esx"
    steps = [s for s in (request.args.get("steps") or "").split(",") if s]
    # A preset name, "60.96m" for a custom distance, or a bare integer for the
    # legacy pixel form. One reader, so the two routes cannot disagree.
    margin = esx_trimmer.parse_margin(request.args.get("margin", ""))
    retighten = request.args.get("retighten") != "0"

    wall_types = None
    wall_file = request.args.get("wallTemplate") or ""
    if wall_file:
        tpl = next((t for t in ts.scan().get("templates", [])
                    if t.get("file") == wall_file), None)
        if tpl is None:
            return jsonify({"ok": False,
                            "error": "That wall template is no longer there."}), 404
        wall_types = tpl.get("wallTypes") or []

    capacity_tpl = None
    cap_file = request.args.get("capacityTemplate") or ""
    if cap_file:
        capacity_tpl = next(
            (t for t in capacity_profiles.list_templates().get("templates", [])
             if t.get("_file") == cap_file), None)
        if capacity_tpl is None:
            return jsonify({"ok": False,
                            "error": "That capacity template is no longer there."}), 404

    tmpdir = tempfile.mkdtemp(prefix="wd-prep-api-")
    try:
        if on_disk is not None:
            src = on_disk
        else:
            src = Path(tmpdir) / "in.esx"
            src.write_bytes(blob)
        # Both branches: a project opened from disk is read where it lies, and
        # the preview re-reads it on every change. The check reads only the
        # central directory.
        esx_guard.check(src)
        if action == "suggest":
            # PlanTrim's Suggest, on whichever copy Prep has: the one on disk
            # or the one just sent. Proposals only - the page puts them on the
            # plan to be checked, and nothing is written.
            return jsonify(_plantrim_suggest(src))

        # The boxes to crop to. The workbench sends the ones on its canvas as
        # `boxes`, an empty map meaning "every floor automatic". Before it has
        # any, `useBoxes=1` asks for the ones already saved for this project -
        # drawn here or in PlanTrim, keyed by the project's own id - so a box
        # drawn once is used by both tools. Neither means automatic.
        facts = _prep_project_facts(src)
        saved = facts["boxes"]
        boxes = _prep_boxes_from(request.args.get("boxes"))
        if boxes is None:
            boxes = saved if (saved and request.args.get("useBoxes") == "1") else None
        boxes = boxes or None

        common = dict(steps=steps or None, wall_types=wall_types,
                      template=capacity_tpl, occupants=request.args.get("occupants"),
                      floor_occupants=request.args.get("floorOccupants"),
                      existing=request.args.get("existing"),
                      floor_existing=request.args.get("floorExisting"),
                      floor_areas=request.args.get("floorAreas"),
                      margin=margin, retighten=retighten, boxes=boxes)

        if action == "plan":
            out = prep_pipeline.plan(str(src), **common)
            out["source"] = name
            out["fromDisk"] = on_disk is not None
            out["savedBoxes"] = len(saved or {})
            out["project"] = facts
            return jsonify(out), (200 if out.get("ok") else 400)

        if on_disk is not None:
            # Beside the original, never over it. A new name means keeping or
            # discarding the result stays his decision, and the file lands in
            # the folder he is about to reopen in Ekahau.
            dest = on_disk.with_name(on_disk.stem + " (prepared)" + on_disk.suffix)
            # A second run re-derives everything from the original, which is
            # untouched and therefore still has all the work to do - so it would
            # write this file again. By then it may be the file he opened in
            # Ekahau and has been drawing in for an hour. Nothing in the archive
            # distinguishes "output I made" from "output I have since worked
            # in", so replacing it is asked for rather than assumed.
            if dest.exists() and request.args.get("replace") != "1":
                return jsonify({
                    "ok": False, "code": "exists",
                    "filename": dest.name, "dir": str(dest.parent),
                    "error": f"{dest.name} is already in that folder. If you have "
                             f"opened it in Ekahau and drawn in it, preparing again "
                             f"would overwrite that work.",
                }), 409
        else:
            dest = Path(tmpdir) / "out.esx"
        out = prep_pipeline.run(str(src), dest=dest, **common)
        out["source"] = name
        if not out.get("ok"):
            return jsonify(out), 400
        if on_disk is not None:
            # No download: the page gets the path and an offer to show it.
            if out.get("written"):
                _PREP_PROJECT["written"] = str(dest)
                # What Prep made is what the next tool should open, not the
                # file it started from.
                current_project.set_current(dest)
                out["path"] = str(dest)
                out["dir"] = str(dest.parent)
                out["filename"] = dest.name
            return jsonify(out)
        if not out.get("written"):
            # Already prepared. A success with no file attached, so the page
            # can say so rather than handing back a copy of what he already has.
            return jsonify(out)

        stem = Path(name).stem or "project"
        response = make_response(dest.read_bytes())
        response.headers["Content-Type"] = "application/octet-stream"
        response.headers["Content-Disposition"] = _attachment(
            f"{stem} (prepared).esx")
        # A summary, not the whole report. A dozen floors of trim detail runs
        # past what a header is allowed to carry, and a truncated header is a
        # page that silently renders nothing.
        step = out.get("step") or {}
        trim = step.get("trim") or {}
        areas = step.get("areas") or {}
        walls = step.get("walls") or {}
        response.headers["X-WD-Prep-Report"] = quote(json.dumps({
            "ok": True,
            "ran": out.get("ran"),
            "trimmed": trim.get("trimmedCount"),
            "repaired": trim.get("repairedCount") or 0,
            "floorCount": trim.get("floorCount"),
            "bytesBefore": trim.get("bytesBefore"),
            "bytesAfter": trim.get("bytesAfter"),
            "areasWritten": areas.get("floorsWritten"),
            "areasSkipped": areas.get("floorsSkipped"),
            "areasDrawn": areas.get("areasDrawn") or 0,
            "areasRetightened": [r.get("floorName") for r in (step.get("retighten") or [])],
            "wallTypesAdded": [a.get("name") for a in (walls.get("add") or [])],
            "wallTypesSkipped": len(walls.get("skip") or []),
            # The download path builds its summary from this header, so a step
            # that added nothing has to be able to say so here too - otherwise
            # the dropped-file route stays silent about it while the
            # open-from-disk route explains itself.
            "wallTypesPresent": walls.get("unchanged") or 0,
            "wallTypesUpdated": [u.get("name") for u in (walls.get("update") or [])],
            "ran": out.get("ran"),
            # A step that refused has to travel with the file. Without this the
            # page said what it had done and nothing about what it had not, and
            # he opened a project expecting areas that were never written. The
            # reason is trimmed because this is a header, not a report - enough
            # to name the problem and act on it.
            "failed": [{"step": f.get("step"),
                        "error": (f.get("error") or "")[:300]}
                       for f in (out.get("failed") or [])[:3]],
        }))
        return response
    # A refusal, not a fault: the archive is answerable, it is just not
    # something it is safe to read. 400 rather than 500 so the page shows
    # the sentence instead of "something went wrong".
    except esx_guard.HostileArchive as e:
        return _route_failed(e, 400, ok_key=True)
    except Exception as e:
        return _route_failed(e, ok_key=True)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


@app.route("/api/report/cover", methods=["GET"])
def api_report_cover_get():
    """Serve the stored cover image.

    The page asks for it with the ?v= token from cover_info so a replaced image
    is picked up immediately instead of being served from cache.

    **SVG is one of the formats this accepts, and an SVG is a document.**
    `report_store._sniff` deliberately allows it - a company logo is usually
    an SVG and that is exactly what a report cover is - so the bytes on disk
    here can contain `<script>`. Rendered through the `<img>` tag the report
    uses, that script never runs. Opened directly at this address, it does,
    and it runs **on this server's origin**, which is where every `/api/*`
    endpoint lives: the Ekahau session, the project folder, the update.

    A logo handed over by somebody else, uploaded as the cover, is an
    ordinary thing to do, so this is reachable without anybody doing
    anything odd. The headers below are what make it a picture and only a
    picture:

    * `default-src 'none'` - no script, no fetch, no subresource of any kind,
      whatever the file contains. `<img>` rendering is unaffected, because a
      page's CSP governs what the *image response* may load and an image
      loads nothing.
    * `sandbox` - and it is not redundant. Were a policy ever loosened, the
      sandbox still puts the document in an opaque origin, so it could not
      reach this one.
    * `frame-ancestors 'none'` - carried over from the default policy, which
      this replaces rather than adds to.

    `X-Content-Type-Options: nosniff` comes from `_no_cache` and matters here
    too: the type is decided from the file's magic bytes when it is saved,
    and a browser re-deciding would put that work back in play.
    """
    path = report_store.cover_path()
    if not path:
        return jsonify({"error": "no cover image"}), 404
    resp = send_file(str(path), max_age=0)
    resp.headers["Content-Security-Policy"] = (
        "default-src 'none'; style-src 'unsafe-inline'; sandbox; "
        "frame-ancestors 'none'")
    return resp


@app.route("/api/report/cover", methods=["POST", "DELETE"])
def api_report_cover_write():
    if request.method == "DELETE":
        return jsonify(report_store.delete_cover())
    upload = request.files.get("file")
    if upload is None:
        return jsonify({"ok": False, "error": "No file was received."}), 400
    data = upload.read()
    result = report_store.save_cover(data, upload.filename or "")
    return jsonify(result), (200 if result.get("ok") else 400)


@app.route("/api/report/cover/info", methods=["GET"])
def api_report_cover_info():
    return jsonify(report_store.cover_info())


GRID_ACTIONS = {
    "get": lambda d: report_store.grids_for_project(d.get("projectId")),
    "save": lambda d: report_store.save_grid(
        d.get("projectId"), d.get("floorId"), d.get("grid")),
    "clear": lambda d: report_store.clear_grid(
        d.get("projectId"), d.get("floorId")),
}


@app.route("/api/report/grid/<action>", methods=["POST"])
def api_report_grid(action):
    """The column grid calibration for a floor: two labelled intersections.

    It lives on this side rather than in the .esx because Ekahau has no member
    for it - a round trip through the cloud would drop it silently and the
    reference would stop appearing with nothing to say why. See
    report_store.save_grid, which re-derives every field rather than trusting
    the payload: a calibration that is nonsense prints a wrong bay number on an
    installer's drawing.
    """
    fn = GRID_ACTIONS.get(action)
    if not fn:
        return jsonify({"ok": False, "error": f"unknown action: {action}"}), 404
    try:
        return jsonify(fn(request.get_json(silent=True) or {}))
    except Exception as e:
        applog.note_failure("report grid " + action, e)
        return _route_failed(e, ok_key=True)


SECTION_GRID_ACTIONS = {
    "get": lambda d: report_store.section_grid_for_project(d.get("projectId")),
    "save": lambda d: report_store.save_section_grid(d.get("projectId"), d),
}


@app.route("/api/report/sections/<action>", methods=["POST"])
def api_report_sections(action):
    """What a project's section grid was last left at: columns by rows, the
    crop on each floor and the combined cells, plus the most recent size set
    on any project.

    Kept here and not in the .esx for the same reason as the column grid
    above, and not in the project folder because that is a synced tree Cloud
    Manager scans. See report_store.save_section_grid, which re-derives every
    field rather than trusting the payload.
    """
    fn = SECTION_GRID_ACTIONS.get(action)
    if not fn:
        return jsonify({"ok": False, "error": f"unknown action: {action}"}), 404
    try:
        return jsonify(fn(request.get_json(silent=True) or {}))
    except Exception as e:
        applog.note_failure("report sections " + action, e)
        return _route_failed(e, ok_key=True)


@app.route("/api/report/find_folder", methods=["POST"])
def api_report_find_folder():
    """Name the folder a dropped .esx came from.

    The drop zone is the front page of the Report tool and a browser file input
    cannot say where the file came from, so every report opened that way was
    named without its site. The bytes are already on this machine, so the
    question is answerable here rather than in the page: look the file up under
    the Local project folder and hand back the folder name.

    Only the folder *name* travels back, and only when exactly one file of that
    name and byte size was found. See report_store.locate_project_folder.
    """
    data = request.get_json(silent=True) or {}
    return jsonify(report_store.locate_project_folder(
        (data.get("name") or "").strip(), data.get("size")))


def _report_project_dir(data: dict):
    """The folder the Report's open project is in, as (dir, "") or
    (None, reason).

    A file chosen in the picker names itself, and is believed only if it is
    one the person chose (see _PICKED_ESX). A dropped file is looked up under
    the Local project folder, under report_store.locate_project_dir's rule:
    one folder or no answer.
    """
    raw = data.get("path")
    raw = raw.strip() if isinstance(raw, str) else ""
    if raw:
        picked = _PICKED_ESX.get(raw)
        if picked is None and current_project.is_known(raw):
            picked = Path(raw)
        if picked is not None:
            try:
                return picked.resolve(strict=True).parent, ""
            except (OSError, ValueError, RuntimeError):
                return None, "not_found"
    found = report_store.locate_project_dir(
        (data.get("name") or "").strip(), data.get("size"))
    if found.get("ok"):
        return found["dir"], ""
    return None, found.get("reason") or "not_found"


@app.route("/api/report/heatmaps/<action>", methods=["POST"])
def api_report_heatmaps(action):
    """Heat map images exported from Ekahau, for the AP Installation report.

    `list` names the images in the project's heat map folder; `image` sends
    one of them; `get` and `save` are which image goes with which floor. See
    tools/report_heatmaps.py for why these are images and not drawn here.
    """
    data = request.get_json(silent=True) or {}
    try:
        if action == "get":
            return jsonify(report_heatmaps.assignments_for_project(data.get("projectId")))
        if action == "save":
            return jsonify(report_heatmaps.save_assignments(
                data.get("projectId"), data.get("floors")))
        if action not in ("list", "image"):
            return jsonify({"ok": False, "error": f"unknown action: {action}"}), 404

        # A setting that is an absolute path needs no project folder, so the
        # lookup's failure only matters when the setting is relative.
        project_dir, why = _report_project_dir(data)
        where = report_heatmaps.resolve_folder(project_dir)
        if not where["ok"]:
            reason = where["reason"]
            if reason == "no_project_folder" and why:
                reason = "project_" + why
            return jsonify({"ok": False, "reason": reason, "label": where["label"]})
        if action == "list":
            return jsonify({"ok": True, "label": where["label"],
                            "images": report_heatmaps.list_images(where["dir"])})
        got = report_heatmaps.read_image(where["dir"], data.get("file"))
        if not got["ok"]:
            return jsonify({"ok": False, "error": got["error"]}), 404
        response = Response(got["data"], mimetype=got["type"])
        response.headers["Cache-Control"] = "no-store"
        return response
    except Exception as e:
        applog.note_failure("report heatmaps " + action, e)
        return _route_failed(e, ok_key=True)


@app.route("/api/report/open_esx", methods=["POST"])
def api_report_open_esx():
    """Hand the Report page the bytes of an .esx the user picked themselves.

    Report parses the archive in the browser, so it needs the contents; the
    native picker gives back a path. Going through here is the only way the
    page can learn which *folder* the project lives in, and the folder name is
    what names the saved report - a browser file input hands over a bare file
    name and nothing else, which is why the name was derived from the .esx stem
    before this existed.

    The page names the file, but only a file the native picker handed out in
    this run can be read (see _PICKED_ESX), so a request cannot turn this into
    a way to read any path on the machine. A stale path still comes back as a
    sentence rather than a traceback.
    """
    data = request.get_json(silent=True) or {}
    raw = (data.get("path") or "").strip()
    if not raw:
        return jsonify({"error": "No file was chosen."}), 400
    picked = _PICKED_ESX.get(raw)
    if picked is None and current_project.is_known(raw):
        # Chosen earlier, in this run or a previous one, and still on the list.
        picked = Path(raw)
    if picked is None:
        return jsonify({"error": "Choose the file again."}), 403
    try:
        path = picked.resolve(strict=True)
    except (OSError, ValueError, RuntimeError):
        return jsonify({"error": "That file could not be found any more."}), 404
    if not path.is_file() or path.suffix.lower() != ".esx":
        return jsonify({"error": "That is not an .esx project file."}), 400

    response = send_file(path, mimetype="application/octet-stream",
                         as_attachment=False, conditional=False)
    # Headers are latin-1 only and these are real folder names - addresses,
    # commas, the occasional accent - so they travel percent-encoded.
    response.headers["X-WD-Project-Folder"] = quote(path.parent.name)
    response.headers["X-WD-File-Name"] = quote(path.name)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/project/<action>", methods=["POST"])
def api_project(action):
    """The project the person is working on, shared by every tool.

    `pick` opens the native dialog and makes the choice current; `use` makes one
    from the recent list current again; `file` sends the current project's bytes
    to a tool that takes an upload; `health` is the read-only Preflight check.
    Every path read here is one the person chose (tools/current_project.py), and
    is checked again at the moment it is read.
    """
    data = request.get_json(silent=True) or {}

    if action == "current":
        return jsonify({"ok": True, "current": current_project.current(),
                        "recent": current_project.recent()})

    if action == "pick":
        path, refused = _choose_esx(False)
        if refused is not None:
            return refused
        result = current_project.set_current(path)
        if result.get("ok"):
            _PICKED_ESX[str(path)] = Path(path)
        return jsonify(result)

    if action == "use":
        result = current_project.use(data.get("path"))
        if result.get("ok"):
            _PICKED_ESX[result["project"]["path"]] = Path(result["project"]["path"])
        return jsonify(result)

    if action == "forget":
        return jsonify(current_project.forget(data.get("path")))

    if action == "clear":
        return jsonify(current_project.clear())

    if action == "reveal":
        path = current_project.current_path()
        if path is None:
            return jsonify({"ok": False, "error": "no folder known"})
        return jsonify(reveal_tool.reveal(str(path)))

    if action == "file":
        path = current_project.current_path()
        if path is None:
            return jsonify({"ok": False, "error": "The current project is not "
                                                  "where it was."}), 404
        response = send_file(path, mimetype="application/octet-stream",
                             as_attachment=False, conditional=False)
        response.headers["X-WD-Project-Folder"] = quote(path.parent.name)
        response.headers["X-WD-File-Name"] = quote(path.name)
        response.headers["Cache-Control"] = "no-store"
        return response

    if action == "health":
        # A project dropped into a tool arrives as the body; otherwise the
        # check reads the current one where it lies.
        body = (request.get_data(cache=False)
                if request.mimetype == "application/octet-stream" else b"")
        if body:
            result = project_health.check_bytes(body)
            result["source"] = "dropped"
        else:
            path = current_project.current_path()
            if path is None:
                return jsonify({"ok": False, "error": "No project is open. "
                                "Choose one first."}), 404
            result = project_health.check_path(path)
            result["source"] = path.name
        return jsonify(result)

    return jsonify({"error": f"unknown action: {action}"}), 404


@app.route("/api/settings/<action>", methods=["POST"])
def api_settings(action):
    fn = SETTINGS_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404
    try:
        data = request.get_json(silent=True) or {}
        result = fn(data)
        if action in ("update", "complete_setup", "import_apply"):
            problem = _sync_browser_link()
            if problem:
                result["browserLinkError"] = problem
        return jsonify(result)
    except KeyError as e:
        return _route_failed(e, 400, prefix="missing field: ")
    except Exception as e:
        return _route_failed(e)


CLOUD_ACTIONS = {
    "status": lambda d: cm.status(),
    # The page header's Ekahau Cloud state. `session` answers from memory and
    # never contacts Ekahau; `session_check` does, and runs only on a click.
    "session": lambda d: cm.session_state(),
    "session_check": lambda d: cm.session_check(),
    "open_login": lambda d: cm.open_login(),
    "forget_login": lambda d: cm.forget_login(),
    "get_data": lambda d: cm.get_data(d.get("kind", "sites")),
    "rename_cloud": lambda d: cm.rename_cloud(d["kind"], d["id"], d["name"]),
    # Gives a cloud project its local file's name. The name is not taken from
    # the page: it is read from the file on disk.
    "copy_name_to_cloud": lambda d: cm.copy_name_to_cloud(
        d["path"], d.get("cloudId"), _progress_setter(d.get("opId"))),
    "delete_cloud": lambda d: cm.delete_cloud(d["kind"], d["id"]),
    "create_site": lambda d: cm.create_site(d["name"]),
    # Upload a local .esx over an existing cloud project: upload, verify, then
    # delete the old. Never the other way round - see replace_cloud_project.
    # Read-only: downloads the cloud copy into memory and diffs it against
    # the local file. Writes nothing on either side.
    # Rewrite the project name stored inside a local .esx. Backs up first.
    "set_internal_project_name": lambda d: cm.set_internal_project_name(
        d["path"], d.get("name"), _progress_setter(d.get("opId"))),
    "compare_with_cloud": lambda d: cm.compare_with_cloud(
        d["path"], d.get("cloudId"), _progress_setter(d.get("opId")),
        cloud_mtime=d.get("cloudMtime"),
        data_only=d.get("dataOnly") is True,
        with_values=d.get("withValues") is True),
    # Aligns local files whose cloud twin was renamed and is therefore
    # reported newer, scoped to the rows he picked.
    #
    # `dryRun` defaults to True on purpose: `bool(d.get("dryRun"))` would make
    # an absent field mean "write to his projects", so only an explicit
    # `false` starts a live run.
    "reconcile_pairs": lambda d: cloud_realign.realign(
        cm, dry_run=d.get("dryRun", True) is not False,
        progress_cb=_progress_setter(d.get("opId")),
        only=d.get("cloudIds") or []),
    "replace_cloud_project": lambda d: cm.replace_cloud_project(
        d["path"], d.get("cloudId"), _progress_setter(d.get("opId")),
        overwrite_newer=d.get("overwriteNewer") is True,
        allow_missing_survey_data=d.get("allowShort") is True),
    "upload_project": lambda d: cm.upload_project(d["path"], d.get("siteId"),
                                                     progress_cb=_progress_setter(d.get("opId"))),
    "download_project": lambda d: cm.download_project(
        d["projectId"], d["folder"],
        progress_cb=_progress_setter(d.get("opId")),
        #: `.get`, so an older page that does not send it still refuses
        #: rather than inheriting a choice it never made.
        on_exists=d.get("onExists") or "refuse"),
    "assign_to_site": lambda d: cm.assign_to_site(d["siteId"], d["datasetId"]),
    "rename_local": lambda d: cm.rename_local(d["path"], d["name"]),
    "delete_local": lambda d: cm.delete_local(d["path"]),
    "create_local_folder": lambda d: cm.create_local_folder(d["name"]),
    "move_local_to_site": lambda d: cm.move_local_to_site(
        d["path"], d["folder"], tidy_source=bool(d.get("tidySource"))),
    "merge_preview": lambda d: cm.merge_preview(d["src"], d["dst"]),
    "merge_execute": lambda d: cm.merge_execute(d["src"], d["dst"], d.get("ops", [])),
    "merge_preview_many": lambda d: cm.merge_preview_many(d.get("srcs", []), d["dst"]),
    "merge_execute_many": lambda d: cm.merge_execute_many(d.get("merges", []), d["dst"]),
    "pick_folder": lambda d: cm.pick_folder(),
    "set_folder": lambda d: cm.set_folder(d["path"]),
    "reveal_in_explorer": lambda d: cm.reveal_in_explorer(d["path"]),
    "get_duplicates": lambda d: cm.get_duplicates(),
    "mark_not_match": lambda d: cm.mark_not_match(d.get("cloudId"), d.get("localPath"),
                                                    d.get("cloudName", ""), d.get("localName", "")),
    "unmark_not_match": lambda d: cm.unmark_not_match(d.get("cloudId"), d.get("localPath")),
    "list_not_matches": lambda d: cm.list_not_matches(),
    "mark_manual_match": lambda d: cm.mark_manual_match(d.get("cloudId"), d.get("localPath"),
                                                        d.get("cloudName", ""), d.get("localName", "")),
    "unmark_manual_match": lambda d: cm.unmark_manual_match(d.get("cloudId"), d.get("localPath")),
    "list_manual_matches": lambda d: cm.list_manual_matches(),
    "set_external_override": lambda d: cm.set_external_override(d.get("items"), d.get("value")),
    "clear_external_override": lambda d: cm.clear_external_override(d.get("items")),
    #: `is True`, so a page that does not send it keeps the refusal.
    "verify_replace_local": lambda d: cm.verify_replace_local(
        d.get("cloudId"), d.get("localPath"),
        overwrite_local=d.get("overwriteLocal") is True),
    "list_shares": lambda d: cm.list_shares(d.get("projectId")),
    "add_share": lambda d: cm.add_share(d.get("projectId"), d.get("email"), d.get("role", "READ_USER")),
    # Several recipients in one go. The endpoint always accepted an array;
    # the one-at-a-time limit was the form, not Ekahau.
    "add_shares": lambda d: cm.add_shares(d.get("projectId"), d.get("emails") or [],
                                          d.get("role", "READ_USER")),
    # The people he has shared with before, so he stops retyping addresses
    # from memory. Local to this machine and never sent anywhere.
    "recent_recipients": lambda d: {"ok": True,
                                    "recipients": share_recipients.recent()},
    "forget_recipient": lambda d: share_recipients.forget(d.get("email")),
    "forget_all_recipients": lambda d: share_recipients.forget_all(),
    "remove_share": lambda d: cm.remove_share(d.get("projectId"), d.get("email")),
    "change_share_role": lambda d: cm.change_share_role(d.get("projectId"), d.get("email"), d.get("role")),
    # `enable` must be stated. It defaulted to False, so a request that left
    # it out *removed* the group's access - the destructive reading of silence.
    "toggle_group_share": lambda d: cm.toggle_group_share(d.get("projectId"), d.get("groupId"),
                                                          d.get("groupName", ""), d.get("role", "READ_USER"),
                                                          _required_bool(d, "enable")),
    "transfer_ownership": lambda d: cm.transfer_ownership(d.get("projectId"), d.get("newOwnerEmail")),
    "bulk_share": lambda d: cm.bulk_share(
        d.get("projectIds") or [],
        d.get("emails") or [],
        d.get("role") or "READ_USER",
        bool(d.get("shareWithGroup")),
        d.get("groupId"),
        d.get("groupName") or "",
        d.get("groupRole") or "READ_USER"),
    "get_my_group": lambda d: cm.get_my_group(d.get("groupName") or "My Sharing Group"),
    "add_group_member": lambda d: cm.add_group_member(d.get("email"), d.get("groupName") or "My Sharing Group"),
    "remove_group_member": lambda d: cm.remove_group_member(d.get("email"), d.get("groupName") or "My Sharing Group"),
    # A missing `dryRun` is a dry run. `bool(None)` was False, which ran the
    # live OFF-then-ON re-toggle across every owned project.
    "refresh_group_shares": lambda d: cm.refresh_group_shares(
        d.get("groupName") or "My Sharing Group",
        d.get("dryRun", True) is not False,
        d.get("projectIds")),
}


#: One entry a minute for the same answer: a polled action that keeps saying
#: "Not connected" would otherwise fill the log with it.
ANSWER_REPEAT_S = 60
_answers_logged = {}


def _log_answered_error(action, result):
    """A tool that refuses answers with a dict rather than raising, so nothing
    reached the log. Record what the page was told."""
    if not isinstance(result, dict) or not result.get("error"):
        return
    said = " ".join(_one_line(result.get(k))
                    for k in ("error", "message", "note") if result.get(k))
    key = (action, said)
    now = time.time()
    if now - _answers_logged.get(key, 0) < ANSWER_REPEAT_S:
        return
    if len(_answers_logged) > 500:
        _answers_logged.clear()
    _answers_logged[key] = now
    applog.get_logger().warning("cloud %s answered: %s", action, said)


@app.route("/api/cloud/<action>", methods=["POST"])
def api_cloud(action):
    fn = CLOUD_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404
    try:
        data = request.get_json(silent=True) or {}
        op_id = data.get("opId")
        try:
            result = fn(data)
            _remember_names(result)
            _log_answered_error(action, result)
            return jsonify(result)
        finally:
            if op_id:
                with _progress_lock:
                    _progress.pop(op_id, None)
    except KeyError as e:
        return _route_failed(e, 400, prefix="missing field: ")
    except Exception as e:
        return _route_failed(e)


def _session_paths():
    """Paths belonging to this running server, which must never be offered
    for deletion. The log directory is the obvious one: it is inside the
    user directory, and during a test run `WD_USER_DIR` points it at a temp
    folder that would otherwise look exactly like debris."""
    out = []
    try:
        out.append(str(applog.log_dir()))
    except Exception:
        pass
    return [p for p in out if p]


def _project_folders():
    """The folder Cloud Manager is pointed at, so housekeeping refuses to
    scan or touch it. Failing quietly is correct - `SAFE_ROOTS` is what
    actually bounds deletion, and this is the extra guard on top."""
    try:
        folder = (cm.config or {}).get("output_dir", "")
        return [folder] if folder else []
    except Exception:
        return []


# ── the dev toolbar's own actions, and the half of the gate that is here ────
#
# **The client was the whole gate, and the client is not the guard.** Dev mode
# is `localStorage['wd_dev'] === '1'`, set by a password modal in `wd-dev.js`,
# and `wd-dev.js` says plainly what that is worth: "obfuscation, not security
# ... anyone with a browser console can set the flag directly". The server
# agreed with nothing. `/api/dev/<action>` ran whatever arrived, and the
# password hash it is checked against sits in two public repositories.
#
# What that was worth in practice is narrower than it sounds, and the honest
# version matters for deciding how much to build:
#
#  * A local process running as him can already do anything these actions do,
#    directly. A gate here does not change that.
#  * Cross-site is already closed - `_protect_local_api` rejects a foreign
#    Host, a foreign Origin, and any state-changing request without the
#    custom header, which a form cannot set and CORS will not grant.
#  * What is left is **script running inside a page this server served** -
#    the crafted-`.esx` XSS class the v2.146.1 fix was about. That script is
#    same-origin and passes every check above.
#
# So the gate that is worth having is the one that makes the two *writing*
# actions unavailable unless somebody has proved the password to the server
# in this run. Dev mode is off almost always; with it off, a script that gets
# into a page can no longer delete anything through here or stop a process.
#
# **It is deliberately not put in front of the survey.** That is a read, it
# returns counts rather than values, and the toolbar's whole purpose is
# answering "is there junk everywhere" in five seconds. Charging a password
# for a read is the guard-on-the-normal-case failure this repository has paid
# for before.
#
# **And it does not pretend to be more than it is.** `/api/cloud/*` can
# delete cloud projects and `/api/update` installs code, and neither is
# behind this. Locking the dev panel while those stay open would be theatre.
# The boundary that actually holds for those is the one the audit already
# established: every destructive action re-derives its target server-side at
# the moment it writes. See `housekeeping.sweep` and `stop_processes`.

#: How long one unlock lasts. Long enough for a housekeeping pass, short
#: enough that an unlocked server left running overnight re-locks itself.
DEV_UNLOCK_SECONDS = 30 * 60

#: Actions that change something, and therefore need the password. The survey
#: is absent on purpose - see the note above.
DEV_ACTIONS_NEEDING_UNLOCK = {"housekeeping_sweep", "housekeeping_stop"}

_dev_lock = threading.Lock()
_dev_unlocked_until = 0.0
_dev_failed_attempts = 0


def _dev_password_kdf():
    """`(salt, iterations, hash)`, read out of `web/assets/js/wd-dev.js`.

    **One copy, and it stays in the portable file.** `wd-dev.js` is written to
    be copied to his other products unchanged, and these are the values in it
    that deliberately do not change - it is the same password WaxFrame
    Professional uses, at his request. Keeping a second copy here would be a
    value that can drift from the one the modal actually checks.

    Unreadable means locked. A gate that fails open is not a gate.
    """
    try:
        text = (WEB / "assets" / "js" / "wd-dev.js").read_text(encoding="utf-8")
    except OSError:
        return None
    found = re.search(
        r"DEV_PW_KDF\s*=\s*\{\s*salt:\s*'((?:[0-9a-fA-F]{2})+)',\s*"
        r"iterations:\s*(\d+),\s*hash:\s*'([0-9a-fA-F]{64})'", text)
    if not found:
        return None
    return (bytes.fromhex(found.group(1)), int(found.group(2)),
            found.group(3).lower())


def dev_is_unlocked():
    with _dev_lock:
        return time.time() < _dev_unlocked_until


def _dev_unlock(password):
    """Verify the password and open the writing actions for this process.

    Compared with `hmac.compare_digest` rather than `==`: the timing of a
    string comparison leaks how much of a digest matched, and this costs
    nothing to get right.

    A wrong password earns a delay that grows with the number of wrong ones,
    because the only attacker this can see is a local script that can try
    thousands a second against a hash published in two public repositories.
    It is a speed bump, and the ceiling keeps it from becoming a way to hang
    the server's thread pool.
    """
    global _dev_unlocked_until, _dev_failed_attempts

    kdf = _dev_password_kdf()
    if not kdf:
        return False, ("Dev actions are locked: this install has no readable "
                       "dev password. Reinstall to restore web/assets/js/wd-dev.js.")

    salt, iterations, expected = kdf
    got = hashlib.pbkdf2_hmac("sha256", str(password or "").encode("utf-8"),
                              salt, iterations, 32).hex()
    if not hmac.compare_digest(got, expected):
        with _dev_lock:
            _dev_failed_attempts += 1
            attempts = _dev_failed_attempts
        time.sleep(min(2.0, 0.25 * attempts))
        # The modal says nothing on a wrong password and neither does this -
        # telling a guesser they were close is worse than silence. The page
        # needs to know it failed, so it gets that and no more.
        return False, "Wrong password."

    with _dev_lock:
        _dev_unlocked_until = time.time() + DEV_UNLOCK_SECONDS
        _dev_failed_attempts = 0
    return True, ""


def _dev_relock():
    global _dev_unlocked_until
    with _dev_lock:
        _dev_unlocked_until = 0.0


#: Dev toolbar actions that are not about the cloud. Same shape as
#: CLOUD_ACTIONS, and separate because a housekeeping sweep has nothing to do
#: with Ekahau and should not be reachable at a URL that says it does.
DEV_ACTIONS = {
    "housekeeping_survey": lambda d: housekeeping.survey(
        own_paths=_session_paths(), project_folders=_project_folders()),
    # The list is re-derived inside `sweep`; what arrives here is a request,
    # not an instruction. See the module docstring.
    "housekeeping_sweep": lambda d: housekeeping.sweep(
        d.get("paths") or [], own_paths=_session_paths(),
        project_folders=_project_folders()),
    # Same rule as `sweep`, and it was missing here until the 2026-09-20
    # sweep: the ids are re-derived from a fresh process survey and anything
    # not on it is refused. This used to hand every id in the request body
    # straight to `taskkill /F`.
    "housekeeping_stop": lambda d: housekeeping.stop_processes(
        d.get("pids") or []),
}


@app.route("/api/dev/<action>", methods=["POST"])
def api_dev(action):
    data = request.get_json(silent=True) or {}

    if action == "unlock":
        ok, why = _dev_unlock(data.get("password"))
        return jsonify({"ok": ok, "error": ("" if ok else why),
                        "secondsValid": DEV_UNLOCK_SECONDS if ok else 0})
    if action == "lock":
        _dev_relock()
        return jsonify({"ok": True})
    if action == "state":
        return jsonify({"ok": True, "unlocked": dev_is_unlocked()})

    fn = DEV_ACTIONS.get(action)
    if not fn:
        return jsonify({"error": f"unknown action: {action}"}), 404

    if action in DEV_ACTIONS_NEEDING_UNLOCK and not dev_is_unlocked():
        # `code` rather than only prose, so the panel can offer the password
        # box instead of showing him a failure he has to interpret. A control
        # that refuses without saying how to proceed is the thing this
        # repository calls a wall across the main road.
        return jsonify({
            "ok": False,
            "code": "dev_locked",
            "error": "This action needs the dev password. It is asked for "
                     "once per run of the server.",
        }), 403

    try:
        return jsonify(fn(data))
    except Exception as e:
        return _route_failed(e)


@app.route("/api/logs/reveal", methods=["POST"])
def api_logs_reveal():
    """Open the log folder. Takes no arguments, deliberately.

    Same rule as Quick Walls and Prep: the path lives server-side and the
    client cannot name one, so there is nothing here to point at somebody
    else's folder. He reads this panel on a phone at work - a path he has to
    transcribe is not an instruction he can follow, and a button is.
    """
    target = applog.log_path()
    if not target.exists():
        target = applog.log_dir()
    return jsonify(reveal_tool.reveal(target))


#: The most one recorded message may take, and the most "Copy recent log" reads.
NOTICE_MAX_CHARS = 2000
RECENT_LOG_BYTES = 64 * 1024


def _one_line(value, limit=NOTICE_MAX_CHARS):
    """A value as it goes into the log: one line, no signed URLs, bounded."""
    return redact_urls(" ".join(str(value or "").split()))[:limit]


@app.route("/api/logs/notice", methods=["POST"])
def api_logs_notice():
    """Write down an error or warning the page showed.

    What he saw on screen is often the only account of a fault, and it was
    recorded nowhere: the log held the server's own crashes, while a refusal a
    tool answered with, or anything the page decided for itself, left no trace.
    """
    data = request.get_json(silent=True) or {}
    message = _one_line(data.get("message"))
    if not message:
        return jsonify({"ok": False, "error": "no message"}), 400
    kind = "warn" if data.get("kind") == "warn" else "error"
    applog.get_logger().warning("shown on %s [%s]: %s",
                                _one_line(data.get("page"), 80), kind, message)
    return jsonify({"ok": True})


def _recent_log_text():
    """The end of the log in whole lines; empty when there is no log yet."""
    try:
        with open(applog.log_path(), "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - RECENT_LOG_BYTES))
            raw = handle.read()
    except FileNotFoundError:
        return ""
    text = raw.decode("utf-8", errors="replace")
    if size > RECENT_LOG_BYTES:
        text = text.split("\n", 1)[-1]      # drop the line cut in half
    return text


@app.route("/api/logs/recent", methods=["POST"])
def api_logs_recent():
    """The end of the log, for "Copy recent log" in About. Takes no arguments:
    the path is the server's, so there is nothing to point elsewhere."""
    try:
        return jsonify({"ok": True, "text": _recent_log_text()})
    except OSError as exc:
        return _route_failed(exc, ok_key=True)


#: Names Cloud Manager has been told about this run, so that a bug report can
#: take them out even where a message does not quote them.
_NAME_KEYS = {"name", "projectName", "siteName", "cloudName", "localName",
              "folder", "siteFolder", "owner", "currentUser"}
MAX_SEEN_NAMES = 20000
_seen_names = set()


def _remember_names(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if key in _NAME_KEYS and isinstance(item, str):
                if len(_seen_names) < MAX_SEEN_NAMES:
                    _seen_names.add(item)
            else:
                _remember_names(item)
    elif isinstance(value, list):
        for item in value:
            _remember_names(item)


def _private_names():
    """Everything this machine knows that a bug report must not carry: the
    account and computer names, the site folders and projects on disk, and
    whatever Cloud Manager has listed."""
    names = set(_seen_names)
    for read in (getpass.getuser, platform.node):
        try:
            names.add(read())
        except Exception:
            pass
    folder = _project_folders()
    for root in folder:
        try:
            for dirpath, dirs, files in os.walk(root):
                names.update(dirs)
                names.update(os.path.splitext(f)[0] for f in files
                             if f.lower().endswith(".esx"))
                if os.path.relpath(dirpath, root) != ".":
                    dirs[:] = []
                if len(names) > MAX_SEEN_NAMES:
                    break
            names.add(os.path.basename(os.path.normpath(root)))
        except OSError:
            pass
    #: The suite's own words. A folder called "Cloud" or "Report" must not
    #: blank them out of every message.
    own = {"cloud", "local", "report", "reports", "tools", "projects",
           "documents", "design", "survey", "floor", "plans"}
    return {n for n in names if n and n.strip().lower() not in own}


@app.route("/api/logs/report", methods=["POST"])
def api_logs_report():
    """Versions and recent errors with private details removed, to paste into
    a public bug report. The page shows it before anything is posted."""
    try:
        log = _recent_log_text()
    except OSError as exc:
        return _route_failed(exc, ok_key=True)
    facts = {"WD Wireless Tools": _STARTUP_VERSIONS.get("suite", "unknown")}
    facts.update({k: v for k, v in _STARTUP_VERSIONS.items() if k != "suite"})
    facts["System"] = "%s %s" % (platform.system(), platform.release())
    facts["Python"] = platform.python_version()
    return jsonify({"ok": True,
                    "text": bug_report.build(log, facts, _private_names())})


@app.route("/api/version", methods=["GET"])
def api_version():
    """Startup snapshot of versions.json + process metadata. The frontend
    polls this and shows a stale-code banner when the on-disk version
    differs from the running version (meaning code changed since startup)."""
    _page_asked.set()
    on_disk = _on_disk_suite_version()
    startup = _STARTUP_VERSIONS.get("suite", "")
    return jsonify({
        "version": startup,
        "versions": _STARTUP_VERSIONS,
        "startedAt": _STARTED_AT,
        "onDiskVersion": on_disk,
        "restartReady": bool(on_disk and on_disk != startup),
        "pid": os.getpid(),
        # What a second launcher needs to decide between opening a tab on this
        # server and replacing it (tools/relaunch.py). The server answers for
        # itself so the launcher never has to guess from a process list.
        "busy": _busy(),
        "restarting": _restarting,
        # About shows these so that "send me the log" is one action rather
        # than a hunt through a hidden folder, and so the panel can say how
        # long it keeps and how large it can get - he asked, and a number the
        # code enforces beats an estimate. This route touches nothing but
        # local state, so it answers even when the update check cannot.
        "logPath": str(applog.log_path()),
        "logRetentionDays": applog.RETAIN_DAYS,
        "logMaxBytes": applog.HARD_CEILING_BYTES,
    })


@app.route("/api/update/status", methods=["GET"])
def api_update_status():
    """What this install is and whether a newer release exists.

    The frontend uses `method` to decide which single action to offer, rather
    than making the user choose between git and ZIP.  A network failure here
    is not an error state: the install info is still useful, so the release
    lookup degrades to `latest: null` with a reason.
    """
    # Even working out what kind of install this is shells out to git, and
    # that is the call that actually failed on his machine. An update check
    # that cannot answer is a normal thing to be; it reports what it knows and
    # says so on screen. It is never a reason to fail the request.
    try:
        info = updater.detect_install()
    except Exception as exc:
        applog.note_failure("update check (identifying this install)", exc)
        return jsonify({
            "install": {"method": "unknown", "isGitInstall": False},
            "latest": None,
            "updateAvailable": False,
            "tracking": "unknown",
            "trackingLabel": "couldn't check for updates",
            "checkError": "Could not check for updates on this machine.",
            "logPath": str(applog.log_path()),
        })

    payload = {"install": info, "latest": None, "updateAvailable": False,
               "logPath": str(applog.log_path())}
    current = info.get("currentVersion") or ""

    # Ask git before asking the GitHub API. They are not equally reachable: a
    # network can carry git to github.com and still block api.github.com, and
    # this check used the API for every install - so on a machine where
    # `git pull` worked from a terminal, opening this panel waited a minute and
    # then reported a timeout. Git already has a working route; use it.
    # A checkout that follows a branch is asked a different question. "Is there
    # a tag newer than my versions.json" is permanently false for it, because
    # the bump lands on the branch before the tag is pushed - so a pull leaves
    # the version equal to or ahead of the newest release, and no amount of
    # refreshing will ever offer anything.
    branch = None
    tag = None
    if info.get("isGitInstall"):
        # Neither lookup is allowed to fail the request. Both already return
        # None for anything git can report, and both are optimisations over
        # the API path - so there is no answer either can give that is worth
        # a 500. What is left is the unreportable: a git binary that cannot be
        # executed at all, a folder that disappeared mid-request. Those used to
        # escape, and a status check that 500s is exactly how "couldn't check
        # for updates" turns into a wall of traceback on the page.
        try:
            branch = updater.remote_branch_state()
        except Exception as exc:
            applog.note_failure("update check (reading the remote branch)", exc)
            branch = None
        if branch:
            payload["branch"] = branch
        try:
            tag = updater.remote_release_tag()
        except Exception as exc:
            applog.note_failure("update check (reading the newest tag)", exc)
            tag = None

    # Which question this install is being asked, in one word, because not
    # knowing it is what made this confusing for a week: a checkout that
    # follows a branch is compared against that branch, and everything else is
    # compared against the newest release.
    payload["tracking"] = ("branch" if branch else
                           ("releases" if info.get("isGitInstall") else "zip"))
    payload["trackingLabel"] = (
        f"tracking {branch['branch']}" if branch else
        "tracking releases" if info.get("isGitInstall") else
        "installed from a ZIP")
    if tag:
        version = tag.lstrip("v")
        payload["latest"] = {
            "tag": tag,
            "version": version,
            "url": f"{info['releasesUrl']}/tag/{tag}",
            "notes": "",
        }
        payload["latestSource"] = "git"
        # Either a newer release, or the branch he follows has moved. For a
        # detached install at a tag - which is what an ordinary git install
        # looks like - `branch` is None and this is the tag comparison as
        # before.
        payload["updateAvailable"] = (
            updater.cmp_version(version, current) > 0
            or bool(branch and branch.get("behind")))
        # The notes are the only thing left that needs the API, and nothing
        # depends on them, so a short wait and a quiet failure.
        notes_answered = False
        try:
            release = _latest_release_or_raise(timeout=updater.NOTES_TIMEOUT)
            notes_answered = True
            if release["tag"] == tag:
                payload["latest"]["notes"] = release["notes"][:4000]
                payload["latest"]["url"] = release["url"]
        except updater.UpdateError as e:
            payload["notesError"] = str(e)
        # The API just answered, so ask it for the releases in between. When it
        # did not, a second question would only be a second wait.
        if notes_answered and updater.cmp_version(version, current) > 0:
            _attach_changes(payload, current)
        return jsonify(payload)

    try:
        release = _latest_release_or_raise()
        payload["latest"] = {
            "tag": release["tag"],
            "version": release["version"],
            "url": release["url"],
            "notes": release["notes"][:4000],
        }
        payload["latestSource"] = "api"
        payload["updateAvailable"] = updater.cmp_version(release["version"], current) > 0
        if payload["updateAvailable"]:
            _attach_changes(payload, current)
    except updater.UpdateError as e:
        payload["latestError"] = str(e)
    return jsonify(payload)


def _attach_changes(payload, current):
    """Add `latest.changes`: every release newer than `current`, newest first.

    Each entry is {version, title, notes, url} - the shape the shared
    `release-changelog.js` draws above the Update button. `changesTruncated`
    says a full page came back with every release on it newer, so there may be
    more than were listed. This is optional data: a failure leaves `changes`
    out, says why in `changesError`, and never fails the status check.
    """
    try:
        found = updater.releases_since(current, timeout=updater.NOTES_TIMEOUT)
    except updater.UpdateError as e:
        payload["changesError"] = str(e)
        return
    except Exception as exc:
        applog.note_failure("update check (reading the releases since this version)", exc)
        payload["changesError"] = "Could not read what changed in the releases since this version."
        return
    payload["latest"]["changes"] = found["changes"]
    payload["latest"]["changesTruncated"] = bool(found["more"])


def _latest_release_or_raise(**kw):
    """`fetch_latest_release`, with "no answer" turned into "could not check".

    Anything but a release with a tag - None, an empty body - was indexed as
    one and took the status check down with a 500, when what it means is the
    same as GitHub not answering: the page's "could not check" path.
    """
    release = updater.fetch_latest_release(**kw)
    if not isinstance(release, dict) or not release.get("tag"):
        raise updater.UpdateError("GitHub did not say which release is the newest.")
    release = dict(release)
    release.setdefault("version", str(release["tag"]).lstrip("v"))
    release.setdefault("url", updater.CONFIG.releases_url)
    release["notes"] = release.get("notes") or ""
    return release


def _install_info_or_none():
    """`detect_install()` shells out to git and can itself raise. Called from
    inside an `except` block an exception here escapes the sibling handler, so
    the real refusal was replaced by a generic 500."""
    try:
        return updater.detect_install()
    except Exception:
        return None


@app.route("/api/update", methods=["POST"])
def api_update():
    """Run the update.  Steps are echoed to the launcher console as they
    happen, so the terminal window doubles as a progress log, and returned
    together so the page can show what was done."""
    data = request.get_json(silent=True) or {}
    mode = data.get("mode")
    channel = data.get("channel") or "release"
    if channel != "release":
        # `main` checks out the tip of the branch with no tag or version gate.
        # The page never sends a channel, so the only way here is a direct call.
        return jsonify({"ok": False,
                        "error": f"unknown update channel: {channel}"}), 400
    install_git = bool(data.get("installGit"))
    # "dev_pull" is the only mode a development checkout accepts, and it has to
    # be named: perform_update still refuses a bare update on a working copy.
    if mode not in (None, "git", "zip", "convert", "dev_pull"):
        return jsonify({"ok": False, "error": f"unknown update mode: {mode}"}), 400

    steps = []

    def say(message):
        steps.append(message)
        print(f"  [update] {message}", flush=True)

    print("\n=== WD Wireless Tools: update requested ===", flush=True)
    try:
        result = updater.perform_update(mode=mode, channel=channel, log=say,
                                        install_git_if_missing=install_git)
    except updater.UpdateError as e:
        print(f"  [update] FAILED: {e}", flush=True)
        # A refusal is part of normal use, so a warning; but it goes in the one
        # log, which is what is left once the terminal line has scrolled away.
        applog.note_failure("update", e, level=logging.WARNING)
        return jsonify({
            "ok": False,
            "error": str(e),
            # Whether the install folder is as it was. The page says "nothing
            # was left half-installed" only on this, never by default.
            "intact": bool(getattr(e, "intact", False)),
            "steps": steps,
            "install": _install_info_or_none(),
            "releasesUrl": updater.CONFIG.releases_url,
        }), 200
    except Exception as e:
        print(f"  [update] FAILED: {e}", flush=True)
        applog.note_failure("update", e)
        return jsonify({
            "ok": False,
            "error": f"Unexpected error during update: {e}",
            "intact": False,
            "steps": steps,
            "releasesUrl": updater.CONFIG.releases_url,
        }), 200

    result["steps"] = steps
    print("=== update complete ===\n", flush=True)
    return jsonify(result)


LAUNCHER_SCRIPT_WIN = "Start WD Wireless Tools.bat"
LAUNCHER_SCRIPT_MAC = "Start WD Wireless Tools.command"


def _close_old_launcher_window(pid: int) -> None:
    """Kill the old cmd.exe launcher window so a restart doesn't leave a dead
    'Press any key' console behind.  Only acts on a PID positively identified
    as the launcher: a cmd.exe whose command line names our .bat file."""
    if os.name != "nt" or pid <= 0:
        return
    script = (
        f"$p = Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\" -ErrorAction SilentlyContinue; "
        f"if ($p -and $p.Name -eq 'cmd.exe' -and $p.CommandLine -like '*{LAUNCHER_SCRIPT_WIN}*') {{ "
        f"Stop-Process -Id {pid} -Force -ErrorAction SilentlyContinue }}"
    )
    try:
        subprocess.run(
            ["powershell", "-NoProfile", "-Command", script],
            timeout=10, capture_output=True, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        pass


def _restart_server():
    """Start the app again, in the window it is already running in.

    The launcher that started this process does that itself: it is told by the
    exit code and runs again where it is. Only a server no launcher is waiting
    on (`python server.py` by hand) has to open one - a Windows Terminal tab or
    a console of its own, or a Terminal window on macOS.
    Runs in a background thread so the HTTP response flushes first."""
    global _restarting
    # Before any new launcher exists: it asks this process whether to attach,
    # and must hear that this one is on its way out.
    _restarting = True
    install_root = HERE
    old_window_pid = os.getppid()

    time.sleep(0.3)

    if os.environ.get(terminal_tab.RESTART_IN_PLACE_ENV) == "1":
        os._exit(terminal_tab.RESTART_EXIT_CODE)

    if os.name == "nt":
        bat = install_root / LAUNCHER_SCRIPT_WIN
        if bat.is_file() and terminal_tab.restart_in_tab(str(bat)):
            os._exit(terminal_tab.RESTART_EXIT_CODE)
        if bat.is_file():
            subprocess.Popen(
                ["cmd.exe", "/c", str(bat)],
                cwd=str(install_root),
                close_fds=True,
                creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
            )
            time.sleep(0.5)
            _close_old_launcher_window(old_window_pid)
    else:
        sh = install_root / LAUNCHER_SCRIPT_MAC
        if sh.is_file():
            subprocess.Popen(
                ["open", "-a", "Terminal", str(sh)],
                cwd=str(install_root),
            )

    os._exit(0)


@app.route("/api/restart", methods=["POST"])
def api_restart():
    """Restart the server. The launcher runs again in the window it is in."""
    if updater.update_running():
        # Restarting mid-update ends the process between the steps of an
        # install.
        return jsonify({"ok": False,
                        "error": "An update is running. Restart when it has "
                                 "finished."}), 409
    threading.Thread(target=_restart_server, daemon=True).start()
    return jsonify({"ok": True, "message": "restarting"})


@app.route("/api/cloud/progress", methods=["GET"])
def api_cloud_progress():
    op_id = request.args.get("id", "")
    if not op_id:
        return jsonify({"error": "missing id"}), 400
    with _progress_lock:
        snap = dict(_progress.get(op_id) or {})

    return jsonify(snap)


def _open_browser():
    """Open the app in the browser, unless a page is already waiting for it.

    After a restart the page that asked for it polls /api/version and reloads
    itself, so a tab opened here would be a second copy. Hearing nothing within
    the wait means no page is coming back - it was closed, or it gave up while
    packages installed - and one is opened after all."""
    if os.environ.get(terminal_tab.RESTARTED_ENV) == "1":
        if _page_asked.wait(RESTART_PAGE_WAIT_S):
            return
    else:
        time.sleep(1.0)
    webbrowser.open(f"http://localhost:{PORT}/")


def _print_banner():


    logo = [
        " __          __  _____ ",
        " \\ \\        / / |  __ \\",
        "  \\ \\  /\\  / /  | |  | |",
        "   \\ \\/  \\/ /   | |  | |",
        "    \\  /\\  /    | |__| |",
        "     \\/  \\/     |_____/ ",
    ]
    version = _STARTUP_VERSIONS.get("suite")
    title = "WIRELESS TOOLS" + (f"  v{version}" if version else "")
    lines = [
        title,
        "A suite of Ekahau workflow tools.",
        "",
        f"Open http://localhost:{PORT}/ in your browser to get started.",
        "Press CTRL+C in this window to stop the server.",
        "",
        f"Log file: {applog.log_path()}",
    ]
    width = max([len(line) for line in lines] + [len(l) for l in logo]) + 4
    border = "=" * width
    print("\n" + border)
    for l in logo:
        print("  " + l)
    print()
    for line in lines:
        print("  " + line if line else "")


    print(border + "\n", flush=True)


# ── waitress queue noise ─────────────────────────────────────────────────────
# waitress logs "Task queue depth is N" at warning level every time a request
# arrives with no idle thread free to take it. On a single-user local tool that
# is a momentary burst - the browser firing parallel requests while one long
# one (parsing a large .esx, a Cloud sync) holds a thread - and a depth of 1 or
# 2 means nothing is wrong and there is nothing to do about it.
#
# The launcher window stays open while the server runs and is something the
# user watches, so anything printed there has to be something they can act on.
# A raw internal counter reads as a fault; it was reported as one.
#
# `_quiet=True` on serve() only suppresses the startup banner, not the loggers,
# so the message is filtered at its own logger instead. Real saturation still
# gets through, in words, at a depth that actually means something.
QUEUE_SATURATION_DEPTH = 10


class _QueueDepthFilter(logging.Filter):
    def filter(self, record):
        depth = record.args[0] if record.args else 0
        if not isinstance(depth, int) or depth < QUEUE_SATURATION_DEPTH:
            return False
        record.msg = ("Server busy: %d requests are waiting for a free thread. "
                      "If this does not clear, something is holding a "
                      "connection open.")
        return True


def _quieten_queue_warnings():
    logging.getLogger("waitress.queue").addFilter(_QueueDepthFilter())


def _warn_about_stale_dependencies():
    """Say so if a dependency is older than this version needs.

    The installers check this and fix it, and an install can still drift:
    somebody downgrades a package for another project, a system Python gets
    replaced, a `pip install` for something else resolves one of ours
    backwards. Pillow is the one that matters - it decodes floor-plan images
    out of archives that arrive by email - so an install running an old one
    should say so rather than look identical to a current one.

    One line, and it never stops the server: being unable to start is a
    worse outcome than being out of date, and he is the only person who can
    decide which of those he has time for this morning.
    """
    try:
        from tools import deps
        result = deps.check()
        if not result["ok"]:
            applog.console("Dependencies need attention: " + deps.summary(result))
            applog.console("  Run the installer again, or: "
                           "python -m pip install --upgrade -r requirements.txt")
    except Exception as exc:
        applog.note_failure("dependency check", exc)


def main():
    # Before the banner, so that anything the startup itself hits is recorded.
    # An import-time failure is still only visible on the console - by then
    # this module has not finished loading - which is what the tracked-module
    # test exists to prevent.
    applog.install(app_version=_STARTUP_VERSIONS.get("suite"))
    global _owns_browser_link
    _owns_browser_link = browser_link.started_by_start_file()
    _sync_browser_link()
    _print_banner()
    _warn_about_stale_dependencies()
    threading.Thread(target=_open_browser, daemon=True).start()


    try:
        from waitress import serve
        _quieten_queue_warnings()
        serve(app, host="127.0.0.1", port=PORT, threads=8, _quiet=True)
    except ImportError:

        print("  (waitress not installed — falling back to Flask dev server)\n")
        app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)


if __name__ == "__main__":
    main()
