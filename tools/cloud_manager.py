"""
WD Cloud Manager — backend logic for the browser-based suite.

This is the pywebview app.py's proven logic, minus all the pywebview/window
machinery. It exposes a CloudManager class whose methods the Flask server
turns into JSON HTTP endpoints. Auth still uses browser_cookie3 server-side.
"""
import base64
import binascii
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
from pathlib import Path

import requests

from tools.user_dir import user_dir
from tools import sync_state
from tools.settings import get_destinations as _get_suite_destinations
from tools import esx_guard
from tools import share_recipients
from tools import applog
from tools.settings import load_settings as _load_suite_settings
from tools.settings import update_settings as _update_suite_settings
import threading
from tools import atomic_write

#: Serialises this store's read-modify-write; see atomic_write.serialised.
_LOCK = threading.RLock()

#: Loaded when the server starts, on the main thread. On Windows it imports
#: win32com, whose type-library cache is a file that two processes starting
#: together can catch half-written - CI saw `EOFError: Ran out of input` from
#: `import server`. That failure no longer stops the server: the name stays
#: _NOT_LOADED and the sign-in tries again. Loading it lazily instead, inside
#: a request thread, was tried and hung CI's Windows / Python 3.10 job, so the
#: first attempt stays here. Tests replace this name with None or a fake.
_NOT_LOADED = object()
try:
    import browser_cookie3
except ImportError:
    browser_cookie3 = None
except Exception as _e:  # noqa: BLE001 - a broken import is not a crash
    applog.note_failure("loading the browser cookie reader", _e)
    browser_cookie3 = _NOT_LOADED


def _cookie_reader():
    """The browser_cookie3 module, None when it is not installed.

    A failure other than "not installed" is logged and not remembered, so the
    next sign-in tries again rather than treating the reader as missing for
    the rest of the session."""
    global browser_cookie3
    if browser_cookie3 is _NOT_LOADED:
        try:
            import browser_cookie3 as module
        except ImportError:
            module = None
        except Exception as e:  # noqa: BLE001 - a broken import is not a crash
            applog.note_failure("loading the browser cookie reader", e)
            return None
        browser_cookie3 = module
    return browser_cookie3

try:
    import keyring
except ImportError:
    keyring = None

try:
    from cryptography.fernet import Fernet, InvalidToken
except ImportError:
    Fernet = None
    InvalidToken = Exception

EKAHAU_URL = "https://www.ekahau.cloud"
API_BASE = "/projectapi/v1/projects"
CONFIG_DIR = user_dir()
CONFIG_FILE = CONFIG_DIR / "config.json"
COOKIE_FILE = CONFIG_DIR / "cookies.json"
ENCRYPTED_COOKIE_FILE = CONFIG_DIR / "cookies.enc"
KEYRING_SERVICE = "WD Wireless Tools Cloud Manager"
KEYRING_USERNAME = "session-encryption-key"
NOT_MATCH_FILE = CONFIG_DIR / "not_matches.json"
MANUAL_MATCH_FILE = CONFIG_DIR / "manual_matches.json"
EXTERNAL_OVERRIDE_FILE = CONFIG_DIR / "external_overrides.json"


def _assert_inside(path, root):
    """Raise ValueError if *path* is outside *root*.

    Asked two ways, because one of them refused his own project folder.

    `Path.resolve()` goes to the filesystem: it opens the path to follow
    reparse points, and a cloud-synced folder is full of them. When the file
    resolves through one and the root does not - or when the path is long
    enough that resolving it fails and it silently falls back to something
    else - the two come back rooted differently and `relative_to` says a file
    sitting inside the configured folder is outside it. "Could not confirm the
    result: Local path is outside the configured folder", on the folder the
    tool itself is configured with.

    So the resolved comparison is tried first, because following links is the
    stricter question and the right one when it works; and a purely textual
    comparison of the absolute, case-folded paths is accepted as well. This is
    a sanity check on a path this app's own page supplied, not a boundary
    against an attacker, and a guard that refuses his normal case is worse than
    no guard - he stops believing the ones that matter.
    """
    def _inside(a, b):
        try:
            Path(a).relative_to(Path(b))
            return True
        except ValueError:
            return False

    try:
        if _inside(Path(path).resolve(), Path(root).resolve()):
            return
    except OSError:
        pass
    #: No filesystem access, so a reparse point cannot move one side and not
    #: the other. `normcase` folds case and separators on Windows.
    a = os.path.normcase(os.path.abspath(str(path)))
    b = os.path.normcase(os.path.abspath(str(root)))
    if _inside(a, b):
        return
    raise ValueError(f"Path is outside the allowed directory: {path}")


_URL_QUERY_RE = re.compile(r"(https?://[^\s'\"?#]+)\?[^\s'\"]*")


def redact_urls(text):
    """*text* with the query string removed from every URL in it.

    `requests` puts the full URL into the text of its exceptions. For a
    presigned S3 address the query string **is** the credential - the
    signature that lets anybody holding it read or write that object - and the
    text went into the toast the page shows and the log file. The host and path
    stay, because they say which call failed.
    """
    return _URL_QUERY_RE.sub(r"\1?...", str(text))


def _remember_recipients(addresses):
    """Record who was just shared with, without ever failing the share.

    The shares have already happened by the time this runs. A damaged
    recipients file used to raise from here, which turned a successful share
    into a 500 - or into "Nothing was shared" - for a list that exists only to
    save typing.
    """
    try:
        share_recipients.remember(addresses)
    except Exception as e:
        applog.get_logger().warning("could not remember share recipients: %s", e)


def unsafe_project_folder(path):
    """Why *path* can never be the project folder, or None when it can.

    Every local delete, rename and move is checked against this folder, so the
    folder is the boundary. A drive root or the home directory made "delete
    this site" mean "delete anything on the drive", and a folder holding the
    user-data directory put the cookie store and settings inside reach of it.
    None of those is somebody's project folder, so they are refused; this does
    not ask about anything he can see and decide for himself.
    """
    try:
        p = Path(path).resolve()
    except (OSError, ValueError, RuntimeError):
        return None
    if p == p.parent:
        return "That is the top of a drive, not a project folder."
    try:
        if p == Path.home().resolve():
            return "That is your home folder, not a project folder."
    except (OSError, RuntimeError):
        pass
    try:
        CONFIG_DIR.resolve().relative_to(p)
        return ("That folder contains this app's own settings, so it cannot "
                "be the project folder.")
    except (ValueError, OSError):
        pass
    return None


def load_config():
    unified = CONFIG_DIR / "settings.json"
    if unified.exists():
        s = _load_suite_settings(_path=unified)
        return {"output_dir": s.get("global", {}).get("output_dir", "")}
    cfg = {"output_dir": ""}
    if CONFIG_FILE.exists():
        try:
            with open(CONFIG_FILE) as f:
                cfg.update(json.load(f))
        except Exception:
            pass
    return cfg


def save_config(cfg):
    unified = CONFIG_DIR / "settings.json"
    if unified.exists():
        _update_suite_settings({"global": {"output_dir": cfg.get("output_dir", "")}},
                               _path=unified)
        return
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    with open(CONFIG_FILE, "w") as f:
        json.dump(cfg, f, indent=2)


def _cookie_payload(raw):
    """Validate and unpack a serialized Cloud session without exposing it."""
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    cookies = data.get("cookies") if isinstance(data, dict) else None
    csrf = data.get("csrfToken") if isinstance(data, dict) else None
    if not isinstance(cookies, list) or not isinstance(csrf, str):
        return None
    return cookies, csrf


def _keyring_key(create=False):
    """Return the per-user encryption key, optionally creating it.

    Only this small random key goes into Credential Manager / Keychain. The
    cookie jar itself can grow without running into a system-vault size limit.
    Any backend or permission failure is treated as unavailable secure storage;
    callers must never compensate by writing a new plaintext credential file.
    """
    if keyring is None or Fernet is None:
        return None
    try:
        value = keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME)
        if value:
            try:

                Fernet(value.encode("ascii"))
                return value.encode("ascii")
            except (UnicodeError, ValueError):


                if not create:
                    return None
        if not create:
            return None
        value = Fernet.generate_key().decode("ascii")
        keyring.set_password(KEYRING_SERVICE, KEYRING_USERNAME, value)


        if keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME) != value:
            return None
        return value.encode("ascii")
    except Exception:
        return None


def _atomic_private_write(path, data):
    """Atomically write bytes with owner-only POSIX permissions."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        try:
            os.chmod(temporary, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as stream:
            fd = None
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if fd is not None:
            os.close(fd)
        try:
            Path(temporary).unlink(missing_ok=True)
        except OSError:
            pass


def _atomic_json_write(path, obj):
    """Write a decisions file whole or not at all.

    These files hold his pairing decisions. Opened in place with "w", a write
    that failed partway - a value that would not serialise, a full disk, a
    killed process - had already truncated the file, and every decision in it
    was gone on the next read. The JSON is built in memory first, so a value
    that will not serialise never reaches the disk.
    """
    data = json.dumps(obj, indent=2).encode("utf-8")
    _atomic_private_write(Path(path), data)


def _decrypt_cookie_data(key, token):
    """Decrypt only a canonical Fernet token.

    Python 3.10's Base64 decoder accepts trailing characters that newer
    Python versions reject. Fernet still authenticates the decoded payload,
    but accepting a byte-modified cache on one supported runtime and rejecting
    it on another is surprising. A strict decode + round trip makes tamper
    behavior identical across every supported Python version.
    """
    try:
        decoded = base64.b64decode(token, altchars=b"-_", validate=True)
    except (binascii.Error, TypeError, ValueError) as exc:
        raise InvalidToken from exc
    if base64.urlsafe_b64encode(decoded) != token:
        raise InvalidToken
    return Fernet(key).decrypt(token)


def save_cookies_to_disk(cookies, csrf):
    """Encrypt and persist a Cloud session; return whether it was saved.

    Failure intentionally leaves the session memory-only. In particular, this
    function never recreates the legacy plaintext ``cookies.json`` file.
    """
    key = _keyring_key(create=True)
    if key is None:
        return False
    try:
        raw = json.dumps({"cookies": cookies, "csrfToken": csrf},
                         separators=(",", ":")).encode("utf-8")
        encrypted = Fernet(key).encrypt(raw)
        _atomic_private_write(ENCRYPTED_COOKIE_FILE, encrypted)


        verified = _decrypt_cookie_data(key, ENCRYPTED_COOKIE_FILE.read_bytes())
        return _cookie_payload(verified.decode("utf-8")) == (cookies, csrf)
    except Exception:
        return False


def _load_encrypted_cookies():
    if not ENCRYPTED_COOKIE_FILE.exists():
        return None
    key = _keyring_key(create=False)
    if key is None:
        return None
    try:
        raw = _decrypt_cookie_data(key, ENCRYPTED_COOKIE_FILE.read_bytes())
        return _cookie_payload(raw.decode("utf-8"))
    except (OSError, UnicodeError, InvalidToken, ValueError):
        return None


def load_cookies_from_disk():
    encrypted = _load_encrypted_cookies()
    if encrypted is not None:


        if COOKIE_FILE.exists():
            try:
                legacy = _cookie_payload(COOKIE_FILE.read_text(encoding="utf-8"))
                if legacy == encrypted:
                    COOKIE_FILE.unlink()
            except Exception:
                pass
        return encrypted


    if COOKIE_FILE.exists():
        try:
            payload = _cookie_payload(COOKIE_FILE.read_text(encoding="utf-8"))
            if payload is not None:
                if save_cookies_to_disk(*payload):
                    COOKIE_FILE.unlink()
                return payload
        except Exception:
            pass
    return None, None


def clear_saved_cookies():
    """Forget both current and legacy saved Cloud credentials."""
    errors = []
    for path in (ENCRYPTED_COOKIE_FILE, COOKIE_FILE):
        try:
            path.unlink(missing_ok=True)
        except OSError as exc:
            errors.append(str(exc))
    if keyring is not None:
        try:
            if keyring.get_password(KEYRING_SERVICE, KEYRING_USERNAME) is not None:
                keyring.delete_password(KEYRING_SERVICE, KEYRING_USERNAME)
        except Exception as exc:
            errors.append(str(exc))
    return not errors


def _nm_pair_key(cloud_id, local_path):
    return f"{cloud_id or ''}||{(local_path or '').replace(chr(92), '/').lower()}"


def load_not_matches():
    if NOT_MATCH_FILE.exists():
        try:
            with open(NOT_MATCH_FILE) as f:
                data = json.load(f) or {}
            pairs = data.get("pairs", []) or []
            return [p for p in pairs if p.get("cloudId") and p.get("localPath")]
        except Exception:
            pass
    return []


def save_not_matches(pairs):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    _atomic_json_write(NOT_MATCH_FILE, {"pairs": pairs})


def not_matches_set():
    return {_nm_pair_key(p["cloudId"], p["localPath"]) for p in load_not_matches()}


def load_manual_matches():
    if MANUAL_MATCH_FILE.exists():
        try:
            with open(MANUAL_MATCH_FILE) as f:
                data = json.load(f) or {}
            pairs = data.get("pairs", []) or []
            return [p for p in pairs if p.get("cloudId") and p.get("localPath")]
        except Exception:
            pass
    return []


def save_manual_matches(pairs):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    _atomic_json_write(MANUAL_MATCH_FILE, {"pairs": pairs})


def _ov_key(cloud_id, local_path):
    """One key for a project however it is reachable.

    Ekahau's cloud id where there is one, because it survives a rename on
    either side; the normalised local path otherwise, which is all a
    local-only file has. The same shape ``_nm_pair_key`` uses, and for the
    same reason.
    """
    if cloud_id:
        return "c:" + str(cloud_id)
    return "l:" + str(local_path or "").replace(chr(92), "/").lower()


def load_external_overrides():
    """Projects he has said are External, or are his, whatever the file says.

    Ownership metadata answers "whose account is this in", and that is not
    always the same question as "is this somebody else's work". A project can
    come back with no owner at all - and when the account reports no current
    user, *nothing* looks external, which is a confident empty answer rather
    than an unknown one. This is the override for both.
    """
    if EXTERNAL_OVERRIDE_FILE.exists():
        try:
            with open(EXTERNAL_OVERRIDE_FILE) as f:
                data = json.load(f) or {}
            entries = data.get("entries", []) or []
            return [e for e in entries
                    if e.get("key") and e.get("value") in ("external", "mine")]
        except Exception:
            pass
    return []


def save_external_overrides(entries):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    _atomic_json_write(EXTERNAL_OVERRIDE_FILE, {"entries": entries})


def external_overrides_map():
    """key -> "external" | "mine"."""
    return {e["key"]: e["value"] for e in load_external_overrides()}


def manual_matches_map():
    """cloud_id → normalized local_path. Reverse-lookup by local_path is also
    needed (to skip that local file when other passes consider it), so we
    return the raw list too."""
    pairs = load_manual_matches()
    by_cloud = {p["cloudId"]: (p["localPath"] or "").replace(chr(92), "/").lower()
                for p in pairs}
    return by_cloud, pairs


def _repoint_one(local_path, moves):
    """Where *local_path* is after *moves* ([(old, new)], in the order they
    happened), or None if none of them touched it. A move of a folder carries
    everything under it."""
    cur = str(local_path or "")
    hit = False
    for old, new in moves:
        norm = cur.replace(chr(92), "/").lower()
        o = str(old).replace(chr(92), "/").lower().rstrip("/")
        if norm == o:
            cur, hit = str(new), True
        elif norm.startswith(o + "/"):
            # The tail keeps its own spelling where lower() kept the length,
            # which it does for every name but a few non-Latin ones.
            tail = cur[len(o):] if len(norm) == len(cur) else norm[len(o):]
            # The tail takes the new path's separator: "/" glued onto a
            # Windows path stored "New Pier/Survey.esx", which no other
            # path in the stores is written as.
            sep = chr(92) if chr(92) in str(new) else "/"
            cur, hit = str(new) + tail.replace(chr(92), "/").replace("/", sep), True
    return cur if hit else None


def repoint_pairings(moves):
    """Make his pairing decisions follow a file or folder that moved.

    Not-a-match, the manual links and a local-only External/mine mark are all
    keyed by local path. Every operation here that moves or renames a local
    .esx or folder - Rename, Flag for review, Move to site, Merge - left them
    naming the old path, so a pair he had split was auto-paired again after
    Move to site, and a link he made broke on the next rename. Each store is
    rewritten whole (atomically) and only when something in it changed.

    Never raises: the move has already happened by the time this runs, and
    reporting it as failed would be the worse lie.
    """
    moves = [(o, n) for o, n in (moves or []) if o and n and str(o) != str(n)]
    if not moves:
        return
    try:
        _repoint_stores(moves)
    except Exception as e:  # noqa: BLE001 - see the docstring
        applog.note_failure("carrying pairing decisions to a moved file", e)


@atomic_write.serialised(_LOCK)
def _repoint_stores(moves):
    for load, save in ((load_not_matches, save_not_matches),
                       (load_manual_matches, save_manual_matches)):
        pairs, changed, seen, kept = load(), False, set(), []
        for p in pairs:
            np_ = _repoint_one(p["localPath"], moves)
            if np_ is not None:
                p = dict(p, localPath=np_)
                changed = True
            key = _nm_pair_key(p["cloudId"], p["localPath"])
            if key in seen:
                changed = True
                continue
            seen.add(key)
            kept.append(p)
        if changed:
            save(kept)
    entries, changed = load_external_overrides(), False
    for e in entries:
        if e.get("cloudId") or not e.get("localPath"):
            continue          # keyed by cloud id, which a local move cannot touch
        np_ = _repoint_one(e["localPath"], moves)
        if np_ is not None:
            e["localPath"], e["key"], changed = np_, _ov_key("", np_), True
    if changed:
        by_key = {e["key"]: e for e in entries}
        save_external_overrides(list(by_key.values()))


class EkahauAPI:
    def __init__(self, cookies, csrf_token):
        self.http = requests.Session()
        self.csrf_token = csrf_token
        self.user_email = ""
        self.failure = ""
        #: True only when Ekahau answered and turned the session away (a login
        #: redirect or a 401). A network that is not up yet, a timeout or a
        #: 5xx say nothing about the cookie, so they never set it - it is what
        #: licenses throwing a saved session away.
        self.refused = False
        if isinstance(cookies, list):
            for c in cookies:
                self.http.cookies.set(c["name"], c["value"],
                                      domain=c.get("domain", ".ekahau.cloud"),
                                      path=c.get("path", "/"))
        else:
            self.http.cookies = cookies
        self.http.headers.update({
            "csrfToken": csrf_token,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Gecko/20100101",
            "Referer": "https://www.ekahau.cloud/",
            "Accept": "*/*",
        })

    def test_connection(self):
        """Whether this session is accepted. `self.failure` says why not, in
        words fit for the sign-in screen: a 302 or 401 is Ekahau refusing the
        cookie, anything else is the network or Ekahau itself, and the two
        need different advice - waking from sleep leaves the network down for
        a while, and "log in again" does nothing for that."""
        self.failure = ""
        self.refused = False
        try:
            r = self.http.get(f"{EKAHAU_URL}/site-management-api/v1/sites",
                              allow_redirects=False, timeout=15)
            if r.status_code == 200:
                data = r.json()
                if isinstance(data, list) and data:
                    self.user_email = data[0].get("ownerEmail", "")
                return True
            if r.status_code in (301, 302, 303, 307, 308, 401, 403):
                self.failure = "Ekahau did not accept the sign-in it was given"
                self.refused = r.status_code != 403
            else:
                self.failure = f"Ekahau answered {r.status_code}"
        except requests.exceptions.RequestException:
            self.failure = "could not reach Ekahau Cloud (network not ready?)"
        except Exception:
            self.failure = "Ekahau's reply could not be read"
        return False

    def get(self, path):
        r = self.http.get(f"{EKAHAU_URL}{path}", allow_redirects=True, timeout=120)
        r.raise_for_status()
        return r

    def _write(self, method, path, json_body=None):
        r = self.http.request(method, f"{EKAHAU_URL}{path}", json=json_body,
                              headers={"csrftoken": self.csrf_token,
                                       "Accept": "application/json, text/plain, */*",
                                       "Content-Type": "application/json"}, timeout=30)
        if not r.ok:


            body = (r.text or "").strip()
            snippet = body[:300] + ("…" if len(body) > 300 else "") if body else "no response body"
            # Lead with what it means, not with the status and the path.
            #
            # "I got the failures that are listed there and I don't know what
            # those failures are all about." What he was shown was
            # `403 Forbidden on POST /site-management-api/v1/...` - which
            # reads like a fault in this tool, and is not one: Ekahau
            # understood the request and refused it. The plain sentence goes
            # first and the endpoint stays afterwards, because it is still
            # what makes a report diagnosable.
            plain = {
                401: "Ekahau did not accept the sign-in. Reconnect and try again.",
                403: ("Ekahau refused this. The usual reason is that the "
                      "project belongs to someone else - only its owner can "
                      "change a project."),
                404: "Ekahau no longer has that item. Refresh the list.",
                409: "Ekahau says that conflicts with something already there.",
                429: "Ekahau is rate-limiting; wait a moment and try again.",
            }.get(r.status_code)
            lead = (plain + " ") if plain else ""
            raise requests.HTTPError(
                f"{lead}[{r.status_code} {r.reason} on {method} {path} — {snippet}]",
                response=r,
            )
        return r

    def get_sites(self):     return self.get("/site-management-api/v1/sites").json()
    def get_projects(self):  return self.get(API_BASE).json()
    def get_dataset_listing(self):  return self.get("/site-management-api/v1/datasetListing").json()

    def rename_site(self, sid, name):
        r = self._write("PUT", f"/site-management-api/v1/sites/{sid}", {"name": name})
        return r.json() if (r.text or "").strip() else {"ok": True}

    def create_site(self, name):
        r = self._write("POST", "/site-management-api/v1/sites", {"name": name})
        return r.json() if (r.text or "").strip() else {"ok": True}

    def delete_sites(self, ids):
        r = self._write("DELETE", "/site-management-api/v1/sites", ids)
        return r.json() if (r.text or "").strip() else {"ok": True}

    def rename_project(self, pid, name):
        proj = self.get(f"{API_BASE}/{pid}").json()
        proj["name"] = name
        proj["title"] = name
        proj["status"] = "UPDATED"
        r = self._write("PUT", f"{API_BASE}/{pid}/batch/update", {"project": proj})

        return r.json() if (r.text or "").strip() else {"ok": True}

    def get_dataset(self, dataset_id):
        return self.get(f"/site-management-api/v1/datasets/{dataset_id}").json()

    def delete_project(self, project_id):
        """Delete a cloud project via the batch-delete endpoint."""
        r = self._write("PUT", f"{API_BASE}/batch-delete",
                         {"projects": [project_id]})
        try:
            return r.json()
        except Exception:
            return {"ok": True, "status": r.status_code}

    def assign_to_site(self, site_id, dataset_id, dtype=None):
        """Move/assign a project (dataset) into a site."""
        if not dtype:
            try:
                dtype = self.get_dataset(dataset_id).get("type", "SIMULATED_PROJECT")
            except Exception:
                dtype = "SIMULATED_PROJECT"
        r = self._write("POST", f"/site-management-api/v1/sites/{site_id}/datasets",
                         [{"datasetId": dataset_id, "type": dtype}])
        try:
            return r.json()
        except Exception:
            return {"ok": True, "status": r.status_code}


    def list_project_shares(self, project_id):
        """Returns {project_id: [user_dict, ...]}. Each user has username
        (email), role, firstName, lastName, startTime, optional groupId."""
        r = self._write("POST", "/shareapi/v1/projects/users/list", [project_id])
        return r.json() if (r.text or "").strip() else {}

    def add_project_share(self, project_id, email, role="READ_USER"):
        """Add a user to a project's share list. Role choices in the
        Ekahau UI: READ_USER, WRITE_USER, WRITE_SHARE_USER. External emails
        will land as READ_USER regardless of what's requested."""
        r = self._write("POST", "/shareapi/v1/projects/users", {
            "projectIds": [project_id],
            "emailAddresses": [email],
            "userGroupIds": [],
            "role": role,
        })
        return r.json() if (r.text or "").strip() else [{"projectId": project_id, "success": True}]

    def remove_project_share(self, project_id, email):
        """Remove a single user from a project's share list. Owner cannot
        be removed via this endpoint (would 4xx)."""
        r = self._write("POST", "/shareapi/v1/projects/users/delete", {
            "projectIds": [project_id],
            "email": email,
        })
        return r.json() if (r.text or "").strip() else [{"projectId": project_id, "success": True}]


    def transfer_ownership(self, project_id, current_owner_email, new_owner_email):
        body = {
            "projectOwnershipTransferDetails": [{
                "projectIds": [project_id],
                "currentOwnerEmailAddress": current_owner_email,
            }],
            "newOwnerEmailAddress": new_owner_email,
        }
        r = self._write("POST", "/shareapi/v1/projects/users/transfer-ownership", body)
        try:
            data = r.json() if (r.text or "").strip() else {}
        except Exception:
            data = {}
        return {"status": r.status_code, "result": data}


    def get_user_group(self, group_name="My Sharing Group"):
        """GET /userapi/v1/userGroups?groupName=<name>. Response is an array
        of group objects — usually just one for the standard 'My Sharing
        Group' every user has. Returns the FIRST match or None."""
        from urllib.parse import quote
        r = self.get(f"/userapi/v1/userGroups?groupName={quote(group_name)}")
        try:
            data = r.json() if (r.text or "").strip() else []
        except Exception:
            data = []
        if isinstance(data, list) and data:
            return data[0]
        return None

    def update_user_group(self, group_id, group_name, added=None, deleted=None, current_members=None):
        """PUT /userapi/v1/userGroups. Body shape captured from the manage
        page: addedMemberList for adds, deletedMemberList + full current
        members for removes. We normalize the two forms so callers just pass
        `added=[emails]` or `deleted=[emails]`.

        The `members` field in the payload is echoed back to Ekahau's server
        so it knows the pre-update state. Empty for pure adds, full for
        deletes, per the captured pattern."""
        body = {
            "addedMemberList": list(added or []),
            "createdBy": "",
            "deletedMemberList": list(deleted or []),
            "groupId": group_id,
            "groupName": group_name,
            "members": list(current_members or []),
        }
        r = self._write("PUT", "/userapi/v1/userGroups", body)

        return {"ok": True, "status": r.status_code}

    def bulk_add_shares(self, project_ids, emails, role="READ_USER"):
        """Add M emails to N projects in a single request. Ekahau's endpoint
        takes both projectIds AND emailAddresses as arrays — every project
        gets every email at the specified role. External emails silently
        downgrade to READ_USER (same as the single-project version)."""
        r = self._write("POST", "/shareapi/v1/projects/users", {
            "projectIds": list(project_ids),
            "emailAddresses": list(emails),
            "userGroupIds": [],
            "role": role,
        })
        try:
            return r.json() if (r.text or "").strip() else []
        except Exception:
            return []

    def toggle_project_group_share(self, project_id, group_id, group_name, role, enable):
        """Add or remove the entire "My Sharing Group" from a project's shares.
        toggleGroupShare=True adds the group + gives every group member the
        specified role; False removes the group.

        We captured this endpoint from Ekahau's web UI's "Share with My Group"
        toggle. The role sticks to every group member; individual per-user
        role changes for group members would require removing them from the
        group entirely (a manage-page action, not per-project)."""
        r = self._write("PUT", "/shareapi/v1/projects/users/toggle-userGroup", {
            "projectIds": [project_id],
            "projectUserGroupDto": {
                "userGroupId": group_id,
                "userGroupName": group_name,
                "role": role,
                "toggleGroupShare": bool(enable),
            },
        })
        return r.json() if (r.text or "").strip() else [{"projectId": project_id, "success": True}]

    def download_project(self, project_id, progress_cb=None, data_only=False):
        """Download a cloud project as .esx bytes.

        Ekahau's web UI builds the .esx client-side in a worker; there's no
        server endpoint that hands out a finished file. We reproduce that
        flow, member for member: batch → floor-plan images → survey files →
        track and spectrum binaries → ZIP assembly.

        **The survey half is not optional, and was missing.** A survey record
        names its samples (`wifiTracks[].binaryFileId`,
        `spectrumSessions[].chunks`) but does not contain them: they are
        separate members, `track-<id>.bin` and `spectrum-<id>.bin`, fetched
        from `binaryFiles/<id>`. This used to write the batch and the images
        and stop, plus a merged `surveys.json` that Ekahau never writes - so
        every project downloaded, pulled or synced back arrived with its
        survey records and none of their signal-strength or noise samples,
        and Ekahau Pro showed surveys with nothing behind them. Ekahau's own
        worker writes one `survey-<id>.json` per survey and fetches every
        binary; a deleted survey (`status: DELETED`) is left out.

        **A download that came out short is an error, never a file.** Any
        binary that cannot be fetched fails the whole download, as Ekahau's
        does, and the finished archive is checked against its own survey
        records before it is returned: a hollow copy written over a complete
        local file is the one outcome here that cannot be undone.

        `data_only` stops after the batch: every data record, none of the
        images or survey files. It is for comparing, never for saving.

        progress_cb(stage=..., current=..., total=..., message=...) is called
        at stage boundaries. Downloads spend most of their time fetching
        files, so we emit per-file progress there with a real N-of-N total.

        Returns {"esx": bytes, "name": str} or {"error": str}.
        """
        import io as _io
        import zipfile as _zip
        from tools import esx_survey_data as _sd

        if progress_cb:
            progress_cb(stage="batch", current=5, total=100,
                        message="Fetching project data from Ekahau…")
        try:
            batch = self.get(f"{API_BASE}/{project_id}/batch").json()
        except Exception as e:
            return {"error": f"Could not fetch project data: {e}",
                    "sessionDead": _session_is_dead(e)}

        proj_name = ((batch.get("project") or {}).get("name")
                     or (batch.get("project") or {}).get("title")
                     or f"project-{project_id}")

        images = [img for img in (batch.get("images") or []) if img.get("id")]
        surveys = _sd.live(batch.get("surveys"))
        tracks = [t for s in surveys for t in (s.get("wifiTracks") or [])
                  if isinstance(t, dict) and t.get("binaryFileId")]
        chunks = [c for s in surveys for sess in (s.get("spectrumSessions") or [])
                  if isinstance(sess, dict) for c in (sess.get("chunks") or []) if c]
        wcs = [fp for fp in _sd.live(batch.get("floorPlans"))
               if fp.get("ciscoWcsRadioMappingDataId")]

        #: (member name, URL) for everything fetched rather than read from the
        #: batch. One list, so the total the progress bar shows is the number
        #: of files that will actually be fetched.
        fetches = [(f"image-{img['id']}",
                    f"{API_BASE}/{project_id}/imageFiles/{img['id']}?redirect=true",
                    "floor plan image") for img in images]
        fetches += [(_sd.track_member(t["binaryFileId"]),
                     f"{API_BASE}/{project_id}/binaryFiles/{t['binaryFileId']}?redirect=true",
                     "survey track") for t in tracks]
        fetches += [(_sd.spectrum_member(c),
                     f"{API_BASE}/{project_id}/binaryFiles/{c}?redirect=true",
                     "spectrum chunk") for c in chunks]
        fetches += [(_sd.wcs_member(fp["ciscoWcsRadioMappingDataId"]),
                     f"{API_BASE}/{project_id}/binaryFiles/{fp['ciscoWcsRadioMappingDataId']}?redirect=true",
                     "radio-mapping file") for fp in wcs]
        #: A file can be named twice (two tracks sharing a binary); fetch once.
        seen_members = set()
        fetches = [f for f in fetches
                   if not (f[0] in seen_members or seen_members.add(f[0]))]
        if data_only:
            fetches = []
        n_fetch = len(fetches)

        base_pct = 10

        buf = _io.BytesIO()
        with _zip.ZipFile(buf, "w", _zip.ZIP_DEFLATED) as zf:
            zf.writestr("version", "2.0")
            for key, value in batch.items():
                if key == "surveys":
                    continue  # one survey-<id>.json each, below
                zf.writestr(f"{key}.json", json.dumps({key: value}, ensure_ascii=False))
            for survey in surveys:
                if survey.get("id"):
                    zf.writestr(_sd.survey_member(survey["id"]),
                                json.dumps({"surveys": [survey]}, ensure_ascii=False))
            if progress_cb:
                what = f"{len(images)} floor plan image{'s' if len(images) != 1 else ''}"
                extra = len(fetches) - len(images)
                if extra:
                    what += f" and {extra} survey file{'s' if extra != 1 else ''}"
                progress_cb(stage="images", current=base_pct, total=100,
                            message=f"Downloading {what}…")
            done = 0
            for member, path, kind in fetches:
                try:
                    r = self.http.get(f"{EKAHAU_URL}{path}",
                                      allow_redirects=True, timeout=180)
                    r.raise_for_status()
                    zf.writestr(member, r.content)
                except Exception as e:
                    return {"error": f"Failed fetching {kind} {member}: "
                                     f"{redact_urls(e)}",
                            "sessionDead": _session_is_dead(e)}
                done += 1
                if progress_cb and n_fetch > 0:
                    pct = base_pct + int(85 * done / n_fetch)
                    progress_cb(current=pct,
                                message=f"Downloading file {done} of {n_fetch}…")

            if progress_cb:
                progress_cb(stage="assemble", current=95, total=100,
                            message="Assembling .esx…")

        data = buf.getvalue()
        gaps = [] if data_only else _sd.missing_in_bytes(data)
        if gaps:
            return {"error": "The downloaded project is missing %d survey "
                             "file%s its own surveys refer to, so it was not "
                             "saved. Nothing was changed."
                             % (len(gaps), "" if len(gaps) == 1 else "s")}
        return {"esx": data, "name": proj_name}

    def upload_project(self, esx_path, progress_cb=None):
        """Upload a local .esx file to Ekahau Cloud (3-step presigned flow).

        1. POST /esxfileapi/v1/projects/upload/initiate  →  presigned S3 URL + id
        2. PUT  the raw bytes to S3
        3. POST /esxfileapi/v1/projects/upload/commit?fileUploadId=…

        progress_cb(stage=..., current=..., total=..., message=...) is called
        at stage boundaries. The S3 PUT is a single blocking call inside
        requests, so we can only report before/after — not per-byte.
        """
        p = Path(esx_path)
        if not p.is_file():
            return {"error": f"File not found: {esx_path}"}
        file_name = p.name
        file_size = p.stat().st_size

        #: **Whole and readable before an upload slot is even asked for.** A
        #: file Ekahau is still writing, or one cut short by a sync client, is
        #: sent as it is - and a replace then deletes the good cloud project
        #: on the strength of an upload that "succeeded". Opening the archive
        #: and finding its project record is cheap next to that.
        try:
            import zipfile
            with zipfile.ZipFile(p) as zf:
                if "project.json" not in zf.namelist():
                    return {"error": "That file is not a complete Ekahau "
                                     "project (it has no project record), so "
                                     "it was not uploaded. If Ekahau is still "
                                     "saving it, wait and try again."}
        except (OSError, zipfile.BadZipFile) as e:
            return {"error": "That file could not be read as an Ekahau "
                             "project (%s), so it was not uploaded. If Ekahau "
                             "or a sync client is still writing it, wait and "
                             "try again." % e}


        if progress_cb:
            progress_cb(stage="initiate", current=5, total=100,
                        message="Requesting upload slot from Ekahau…")
        init_r = self._write("POST", "/esxfileapi/v1/projects/upload/initiate",
                             {"fileName": file_name, "fileExtension": "esx"})
        init_data = init_r.json()


        upload_url = (init_data.get("url")
                      or init_data.get("uploadUrl")
                      or init_data.get("presignedUrl"))
        file_upload_id = (init_data.get("fileUploadId")
                          or init_data.get("id")
                          or init_data.get("uploadId"))

        if not upload_url or not file_upload_id:

            return {"error": "Could not parse initiate response — check raw fields",
                    "raw_initiate_response": init_data}


        if progress_cb:
            size_mb = file_size / (1024 * 1024)
            progress_cb(stage="upload", current=15, total=100,
                        message=f"Uploading {size_mb:.1f} MB to Ekahau…")
        if not str(upload_url).startswith("https://"):
            return {"error": "Ekahau answered with an upload address that is "
                             "not HTTPS, so nothing was uploaded."}
        # A bare request, not the signed-in session: the upload goes to
        # storage that is not Ekahau's API, and the session's default headers
        # carry the CSRF token and a Referer that have no business there. The
        # file is streamed from the open handle rather than read into memory.
        try:
            with open(p, "rb") as f:
                s3_r = requests.put(upload_url, data=f,
                                    headers={"Content-Type": "application/esx"},
                                    timeout=max(300, file_size // 50000))
            s3_r.raise_for_status()
        except requests.exceptions.RequestException as e:
            return {"error": "The upload to Ekahau's storage failed: "
                             f"{redact_urls(e)}",
                    "sessionDead": False}
        if progress_cb:
            progress_cb(current=85, message="Upload complete — finalizing…")


        if progress_cb:
            progress_cb(stage="commit", current=90, total=100,
                        message="Committing upload to Ekahau…")
        commit_r = self._write("POST",
                               f"/esxfileapi/v1/projects/upload/commit"
                               f"?fileUploadId={file_upload_id}", {})
        if progress_cb:
            progress_cb(stage="done", current=95, total=100,
                        message="Waiting for cloud listing to update…")

        try:
            return commit_r.json()
        except Exception:
            return {"ok": True, "status": commit_r.status_code}


#: Why the last look for a session came back empty, one short line per place
#: looked. The sign-in screen shows it while it waits: "I logged in and it
#: still does not find it" had no answer anywhere, because every failure along
#: the way - a locked cookie file, a browser not installed, a cookie Ekahau
#: refuses, a network that is not up yet - was swallowed and looked the same.
#: Names of browsers and plain reasons only: no paths, no cookie values.
_session_search_notes = []
_session_search_logged = ""
_saved_session_note = ""
#: True once Ekahau has answered and turned a saved sign-in away, until a sign-in
#: is accepted. It is what lets the page header say "your sign-in went stale"
#: rather than "you are not signed in" - the saved files are deleted when they
#: are refused, so afterwards there is nothing on disk to tell the two apart.
_saved_session_refused = False


def session_search_summary():
    return "; ".join(_session_search_notes)


def _record_session_search(notes):
    """Keep the notes for the page, and log them when they change - the page
    asks every couple of seconds and a log line each time would bury the file."""
    global _session_search_notes, _session_search_logged
    _session_search_notes = ([_saved_session_note] if _saved_session_note else []) + list(notes)
    line = session_search_summary()
    if line and line != _session_search_logged:
        applog.get_logger().info("Cloud sign-in not found: %s", line)
    _session_search_logged = line


def _why_a_browser_failed(exc):
    if isinstance(exc, PermissionError):
        return "its cookie file is locked while the browser is open"
    if type(exc).__name__ == "BrowserCookieError":
        return "not installed, or its cookies cannot be read"
    return f"could not be read ({type(exc).__name__})"


def _host_is_within(host, domain):
    """Is a cookie's host the domain itself or one of its subdomains?"""
    bare = str(domain or "").lstrip(".").lower()
    h = str(host or "").lstrip(".").lower()
    return bool(bare) and (h == bare or h.endswith("." + bare))


def _firefox_cookies_including_wal(reader, domain):
    """Firefox's cookies as they are *now*, including what is still in its
    write-ahead log.

    `browser_cookie3` copies `cookies.sqlite` alone before reading it. Firefox
    keeps that database in WAL mode, so a cookie it wrote a moment ago - the
    AccessToken from the login he has just completed - sits in
    `cookies.sqlite-wal` until the next checkpoint, and the copy has no sign
    of it. The result is the symptom of "I logged in and it still says I am
    not": the old, expired AccessToken is found, Ekahau refuses it, and the
    new one only turns up once Firefox happens to checkpoint. Copying the
    `-wal` beside the database lets SQLite replay it on open."""
    source = Path(reader.Firefox(domain_name=domain).cookie_file)
    wal = Path(str(source) + "-wal")
    with tempfile.TemporaryDirectory(prefix="wd-ff-cookies-") as tmp:
        copy = Path(tmp) / "cookies.sqlite"
        shutil.copyfile(source, copy)
        if wal.exists():
            shutil.copyfile(wal, Path(str(copy) + "-wal"))
        con = sqlite3.connect(str(copy))
        try:
            rows = con.execute(
                "select host, path, isSecure, expiry, name, value, isHttpOnly "
                "from moz_cookies where host like ?",
                (f"%{domain}%",)).fetchall()
        finally:
            con.close()
    # The query is a substring match, so `.ekahau.cloud.example.org` came back
    # too - and a lookalike host's AccessToken could win. Only the domain and
    # its subdomains are Ekahau's.
    rows = [r for r in rows if _host_is_within(r[0], domain)]
    return [reader.create_cookie(*row) for row in rows]


def _add_firefox_wal_cookies(reader, jar, domain):
    """Lay the log-inclusive Firefox cookies over the jar `browser_cookie3`
    returned. Best effort: the jar already read is still a valid answer."""
    try:
        for cookie in _firefox_cookies_including_wal(reader, domain):
            jar.set_cookie(cookie)
    except Exception as e:
        applog.get_logger().info(
            "Firefox cookie log not read: %s", type(e).__name__)


def _cookie_is_expired(c, now=None):
    expires = getattr(c, "expires", None)
    return (isinstance(expires, (int, float)) and not isinstance(expires, bool)
            and expires <= (time.time() if now is None else now))


def _live_cookies(jar):
    """What a browser would actually send: nothing expired, and one cookie
    per name.

    `browser_cookie3` hands back every row it finds, expired ones included,
    and a profile that has been signed in on and off for months can hold an
    old AccessToken beside the current one, under another domain or path. The
    session built from that jar sent Ekahau whichever it met first. Expired
    rows are dropped, and where several live ones share a name the one that
    expires last wins; a session cookie (no expiry) is live by definition and
    beats a dated one.

    Returns `(live, expired_names)`: the second is what was thrown away, so
    "your sign-in has expired" can be said instead of "not found"."""
    now = time.time()
    best, expired = {}, set()
    for c in jar:
        if _cookie_is_expired(c, now):
            expired.add(c.name)
            continue
        expires = getattr(c, "expires", None)
        rank = float("inf") if expires is None else expires
        kept = best.get(c.name)
        if kept is None or rank > kept[0]:
            best[c.name] = (rank, c)
    return [c for _rank, c in best.values()], expired - set(best)


def try_browser_cookies():
    reader = _cookie_reader()
    notes = []
    if reader is None:
        _record_session_search(["the browser cookie reader is not available"])
        return None
    browsers = [("Chrome", reader.chrome), ("Firefox", reader.firefox),
                ("Edge", reader.edge), ("Opera", reader.opera)]
    for name, func in browsers:
        try:
            jar = func(domain_name=".ekahau.cloud")
            if name == "Firefox":
                _add_firefox_wal_cookies(reader, jar, ".ekahau.cloud")
            live, expired = _live_cookies(jar)
            names = [c.name for c in live]
            csrf = next((c.value for c in live if c.name == "CSRF-Token"), "")
            if "AccessToken" not in names:
                if "AccessToken" in expired:
                    notes.append(f"{name}: its Ekahau sign-in has expired - log in again")
                else:
                    notes.append(f"{name}: no Ekahau sign-in found")
                continue
            if not csrf:
                notes.append(f"{name}: sign-in found but no CSRF token")
                continue
            cookie_list = [{"name": c.name, "value": c.value,
                            "domain": c.domain, "path": c.path} for c in live]
            api = EkahauAPI(cookie_list, csrf)
            if api.test_connection():
                save_cookies_to_disk(cookie_list, csrf)
                _record_session_search([])
                return api
            notes.append(f"{name}: {api.failure or 'sign-in not accepted'}")
        except Exception as e:
            notes.append(f"{name}: {_why_a_browser_failed(e)}")
            continue
    _record_session_search(notes)
    return None


def _saved_session_stamp():
    """Which saved session this is, cheaply: size and modification time of the
    files that hold it. Nothing is read, so nothing secret is held."""
    stamp = []
    for path in (ENCRYPTED_COOKIE_FILE, COOKIE_FILE):
        try:
            st = path.stat()
            stamp.append((str(path), st.st_size, st.st_mtime_ns))
        except OSError:
            continue
    return tuple(stamp)


def discard_saved_session(only_if_stamp=None):
    """Delete the saved Cloud session files; True when none is left.

    Only the files - the key in the system vault stays, so the next sign-in is
    saved without asking the OS for anything. `only_if_stamp` is the stamp
    taken before the session was tried: if another thread has saved a new one
    since (a poll and a second tab both landing here), that file is not the
    one that was refused and it is left alone."""
    if only_if_stamp is not None and _saved_session_stamp() != only_if_stamp:
        return False
    ok = True
    for path in (ENCRYPTED_COOKIE_FILE, COOKIE_FILE):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            ok = False
    return ok


def try_saved_cookies():
    global _saved_session_note, _saved_session_refused
    stamp = _saved_session_stamp()
    cookies, csrf = load_cookies_from_disk()
    if not cookies or not csrf:
        return None
    api = EkahauAPI(cookies, csrf)
    if api.test_connection():
        _saved_session_note = ""
        _saved_session_refused = False
        return api
    if api.refused:
        _saved_session_refused = True
        # Ekahau answered and turned it away: this session is dead, and it
        # would be tried first, and refused again, on every start and every
        # poll until something replaced it. A browser sign-in replaces it the
        # moment one is found. Only for a refusal - a network that is not up
        # yet proves nothing about the cookie, and that one is kept.
        gone = discard_saved_session(only_if_stamp=stamp)
        _saved_session_note = ("Saved sign-in: Ekahau no longer accepts it" +
                               (", so it was removed" if gone else ""))
        applog.get_logger().info("Saved Cloud sign-in refused by Ekahau; %s",
                                 "removed" if gone else "could not be removed")
    else:
        _saved_session_note = f"Saved sign-in: {api.failure or 'not accepted'}"
    return None


def extract_site_code(name):
    m = re.match(r"([A-Z]{2,}[0-9]+)", name.strip())
    return m.group(1) if m else None


def fuzzy_similarity(a, b):
    aw = set(re.findall(r'\w+', a.lower()))
    bw = set(re.findall(r'\w+', b.lower()))
    if not aw or not bw:
        return 0.0
    return len(aw & bw) / len(aw | bw)


#: **The word boundary after the keyword is load-bearing, and so is the
#: unbounded digit run.** This was `(?:bldg|bld|building)\.?\s*(\d{1,2}|[A-Za-z])`.
#: On "Bldg 100" the two-digit cap made the digit branch fail its lookahead,
#: the engine backtracked into the `bld` alternative, and `[A-Za-z]` then
#: matched the **g** of "Bldg". Every three-digit building therefore read as
#: "G", two different buildings at one address produced the same token, the
#: guard saw no conflict, and they auto-paired - which is the one case the
#: guard exists for. "Building 100" came back as nothing at all by the same
#: route. "Bldg 3" against "Bldg 5" was unaffected, which is why it looked
#: correct.
_BUILDING_RE = re.compile(
    r'\b(?:building|bldg|bld)\b\.?\s*(\d+|[A-Za-z])(?![A-Za-z0-9])', re.I)


def _building_token(name):
    m = _BUILDING_RE.search(name)
    return m.group(1).upper() if m else None


#: A year is not a street number. The first run of 3-6 digits was taken as
#: one, so "Survey 2025" and "Survey 2026" - two ordinary survey names a year
#: apart - were held back with "Street numbers don't match", a refusal he then
#: has to overrule by hand on a pair that was never in doubt.
_YEARISH = re.compile(r'^(?:19|20)\d{2}$')


def _street_number(name):
    stripped = re.sub(r'^\s*[A-Za-z]{2,}\d+', '', name.strip())
    for m in re.finditer(r'\b(\d{3,6})\b', stripped):
        if not _YEARISH.match(m.group(1)):
            return m.group(1)
    return None


_SURVEY_PHASE_TOKENS = [
    ("baseline",     "baseline"),
    ("remediation",  "remediation"),
    ("cleanroom",    "cleanroom"),
    ("predictive",   "predictive"),
    ("post-install", "postinstall"),
    ("postinstall",  "postinstall"),
    ("post_install", "postinstall"),
    ("pre-install",  "preinstall"),
    ("preinstall",   "preinstall"),
    ("as-built",     "asbuilt"),
    ("asbuilt",      "asbuilt"),
    ("as-ran",       "asran"),
    ("asran",        "asran"),
    ("validation",   "validation"),
    ("tvr",          "validation"),
]


def _survey_phase(name):
    n = name.lower()
    for token, phase in _SURVEY_PHASE_TOKENS:
        if re.search(r"(?<![A-Za-z0-9])" + re.escape(token) + r"(?![A-Za-z0-9])", n):
            return phase
    return None


def discriminators_reason(a, b):
    """Checks building/street/survey-phase discriminators for a conflict and
    returns a plain-English reason string (or None if no conflict). Fuels the
    "Held back" UI section so users see WHY a pair was auto-rejected."""
    ba, bb = _building_token(a), _building_token(b)
    if ba and bb and ba != bb:
        return f"Building numbers don't match ({ba} vs {bb})"
    sa, sb = _street_number(a), _street_number(b)
    if sa and sb and sa != sb:
        return f"Street numbers don't match ({sa} vs {sb})"
    pa, pb = _survey_phase(a), _survey_phase(b)
    if pa and pb and pa != pb:
        return f"Survey phases don't match ({pa} vs {pb})"
    return None


def human_size(b):
    if not b:
        return "0 B"
    if b < 1024:
        return f"{b} B"
    if b < 1048576:
        return f"{b / 1024:.0f} KB"
    return f"{b / 1048576:.1f} MB"


def _fmt_short_datetime(ts):
    """Compact absolute date+time for row meta:
    · same year   → 'Jul 24, 5:53 PM'
    · older year  → 'Jul 24, 2025, 5:53 PM'

    Time-of-day is included because two files with the SAME internal
    modifiedAt (down to the minute) are the same snapshot — that's a strong
    at-a-glance signal that "these two are identical copies." Windows-safe
    (no %-d / %-I format codes)."""
    if not ts:
        return ""
    from datetime import datetime as _dt
    try:
        d = _dt.fromtimestamp(int(ts))
    except (ValueError, OSError, OverflowError):
        return ""
    day = str(d.day)
    month = d.strftime("%b")

    hour12 = d.hour % 12 or 12
    time_str = f"{hour12}:{d.minute:02d} {'PM' if d.hour >= 12 else 'AM'}"
    if d.year == _dt.now().year:
        return f"{month} {day}, {time_str}"
    return f"{month} {day}, {d.year}, {time_str}"


def _row_meta(size, mtime, tail=None):
    """Build a row meta string: 'DATE [· TAIL]'. Size is deliberately EXCLUDED.

    Why no size: cloud files are stored uncompressed at rest; local .esx are
    ZIP-deflated. Same project shows up as 5-10× different in size — a signal
    that misleads far more than it informs. Size still lives on the row's
    underlying data (for folder-peek and Duplicates tab), but not in the meta
    line where users scan for "same or different?".

    If mtime is missing (very old .esx without history.modifiedAt), we fall
    back to just the tail (or empty) rather than showing 'size unknown' —
    saying nothing is honest; saying "size unknown" implies size matters."""
    parts = []
    dt = _fmt_short_datetime(mtime)
    if dt:
        parts.append(dt)
    if tail:
        parts.append(tail)
    return " · ".join(parts)


#: `backups` stays in `_SKIP_DIRS` below even though nothing writes one any
#: more. The folder still exists on every install that ran a sync before
#: v2.141.0, full of real projects, and a scan that suddenly descended into it
#: would report every one of them as a local-only project needing attention.
#: It is his folder to delete when he is ready, not ours to start reading.


def _lp():
    """`tools.longpath`, imported where it is used.

    Module-level would be fine now - it reads no settings and touches no user
    directory - but the lazy form is what the rest of this file does, and one
    habit is easier to follow than two.
    """
    from tools import longpath as _l
    return _l


def _remap_progress(cb, lo, hi):
    """Report a sub-step's 0-100 as a slice of the whole operation."""
    if not cb:
        return None

    def inner(**kw):
        if "current" in kw:
            frac = kw["current"] / max(kw.get("total", 100), 1)
            kw["current"] = int(lo + frac * (hi - lo))
            kw["total"] = 100
        cb(**kw)
    return inner


_SKIP_DIRS = {"backups", "backup", "output", "outputs", "archive", "archives", ".git"}


_FLOORPLAN_EXT = {".pdf", ".dwg", ".dxf"}
_IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".svg", ".webp", ".heic"}


def folder_inventory(folder):
    """Inventory a site folder's contents so the UI can preview any folder,
    badge the ones holding precious non-.esx "source" files (floor plans,
    images, CAD — none of which live on Ekahau Cloud), and guard deletes.
    Skips backup/output subfolders."""
    esx_files, plans, images, other = [], [], [], []
    #: What the listing deliberately leaves out, counted rather than ignored.
    #: The skip is right for the peek and the badge - he does not want a year
    #: of archived surveys listed every time he looks at a site folder - but
    #: this inventory also feeds the delete confirmation, whose whole job is
    #: to say what is about to be destroyed. Counting zero for a folder full
    #: of archived work made that sentence wrong in the one direction that
    #: matters, and since v2.141.0 nothing copies a file aside first.
    tucked_n, tucked_bytes = 0, 0
    try:
        for f in folder.rglob("*"):
            if not f.is_file():
                continue
            rel_parts = [p.lower() for p in f.relative_to(folder).parts[:-1]]
            if any(part in _SKIP_DIRS for part in rel_parts):
                tucked_n += 1
                try:
                    tucked_bytes += f.stat().st_size
                except OSError:
                    pass
                continue
            ext = f.suffix.lower()
            try:
                st = f.stat()
                size, mtime = st.st_size, int(st.st_mtime)
            except OSError:
                size, mtime = 0, 0
            rec = {"name": f.name, "size": size, "sizeH": human_size(size),
                   "mtime": mtime, "rel": str(f.relative_to(folder)), "type": "other"}
            if ext == ".esx":
                rec["type"] = "esx"; esx_files.append(rec)
            elif ext in _FLOORPLAN_EXT:
                rec["type"] = "plan"; plans.append(rec)
            elif ext in _IMAGE_EXT:
                rec["type"] = "image"; images.append(rec)
            else:
                other.append(rec)
    except OSError:
        pass
    source = plans + images + other
    allfiles = esx_files + source
    slim = [{"name": r["name"], "sizeH": r["sizeH"], "mtime": r["mtime"],
             "rel": r["rel"], "type": r["type"]} for r in allfiles[:400]]
    return {
        "esx": len(esx_files), "plans": len(plans), "images": len(images), "other": len(other),
        "srcCount": len(source), "srcSizeH": human_size(sum(r["size"] for r in source)),
        "total": len(allfiles), "files": slim,
        "tuckedCount": tucked_n, "tuckedSizeH": human_size(tucked_bytes),
    }


def _walk_files(root):
    """Every file under root at any depth, skipping backup/output subfolders."""
    for f in root.rglob("*"):
        if not f.is_file():
            continue
        rel_parts = [p.lower() for p in f.relative_to(root).parts[:-1]]
        if any(part in _SKIP_DIRS for part in rel_parts):
            continue
        yield f


def _unique_path(p):
    """A non-colliding sibling path: 'name.pdf' -> 'name (1).pdf', etc."""
    if not p.exists():
        return p
    i = 1
    while True:
        cand = p.with_name(f"{p.stem} ({i}){p.suffix}")
        if not cand.exists():
            return cand
        i += 1


def _force_remove(func, path, exc_info):
    """rmtree onerror hook: Windows/OneDrive read-only files raise Access
    denied on delete — clear the read-only bit and retry the operation once."""
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass


def _remove_if_holds_no_file(folder, base):
    """Remove *folder* only if no file is anywhere inside it - empty
    subfolders are all it may hold. Bottom-up `rmdir`, never `rmtree`, so a
    file that appears meanwhile stops it rather than going with it. Never the
    output folder itself. True when it was removed."""
    try:
        folder = Path(folder)
        if not folder.is_dir() or folder.resolve() == Path(base).resolve():
            return False
        _assert_inside(folder, base)
        everything = list(folder.rglob("*"))
        if any(not p.is_dir() for p in everything):
            return False
        for d in sorted(everything, key=lambda p: len(p.parts), reverse=True):
            d.rmdir()
        folder.rmdir()
        return True
    except (OSError, ValueError):
        return False


def _timestamped_path(p, mtime):
    """A dated sibling name from a file's modified time, e.g.
    'notes.txt' -> 'notes 2026-07-09_143205.txt'. Used to archive the OLDER of
    two same-named files so the newer one keeps the clean name."""
    ts = time.strftime("%Y-%m-%d_%H%M%S", time.localtime(mtime))
    return _unique_path(p.with_name(f"{p.stem} {ts}{p.suffix}"))


def _safe_iterdir(p):
    """Top-level entries, tolerant of a locked/syncing item (e.g. OneDrive)."""
    try:
        return sorted(p.iterdir(), key=lambda x: x.name.lower())
    except OSError:
        return []


def _esx_size(f):
    try:
        return f.stat().st_size
    except OSError:
        return 0


def get_local_folders(output_dir):


    p = Path(output_dir)
    if not p.exists():
        return []
    folders = []
    for d in _safe_iterdir(p):
        try:
            if not d.is_dir() or d.name.startswith(".") or d.name.lower() in _SKIP_DIRS:
                continue
            files = sorted(d.glob("*.esx"), key=lambda x: x.name.lower())
            folders.append({
                "name": d.name, "code": extract_site_code(d.name),
                "esxCount": len(files), "totalSize": sum(_esx_size(f) for f in files),
                "path": str(d),
            })
        except OSError:
            continue
    return folders


def get_local_esx_files(output_dir):
    p = Path(output_dir)
    if not p.exists():
        return []
    out = []
    for d in _safe_iterdir(p):
        try:
            if not d.is_dir() or d.name.startswith(".") or d.name.lower() in _SKIP_DIRS:
                continue
            for f in sorted(d.glob("*.esx"), key=lambda x: x.name.lower()):
                try:
                    mtime = int(f.stat().st_mtime)
                except OSError:
                    mtime = 0
                em = _esx_meta(f, mtime)


                effective_mtime = em["internalMtime"] or mtime
                out.append({"name": f.stem, "folder": d.name,
                            "size": _esx_size(f), "path": str(f),
                            "mtime": effective_mtime,
                            "fsMtime": mtime,
                            "owner": em["author"],
                            "projectId": em["projectId"],
                            "projectName": em["projectName"],
                            "surveyGaps": em.get("surveyGaps", 0),
                            "projectType": _esx_project_type(f, mtime)})
        except OSError:
            continue
    out.sort(key=lambda x: x["name"].lower())
    return out


_ESX_META_CACHE = {}
#: Generous enough that a full scan of a large project folder never evicts
#: mid-pass, small enough that it cannot grow without limit.
_ESX_CACHE_MAX = 5000


def _esx_meta(path, mtime):
    """One-shot read of project.json fields we care about — author, internal
    UUID, and internal modifiedAt. Returns a dict; cached by mtime so a re-saved
    .esx (mtime bump) is re-parsed automatically. Missing fields are empty
    strings / 0 rather than None so callers don't need per-field None guards.

    Why we extract these together: opening a .esx is a ZIP inflate + JSON
    parse, and we used to do it 2× per file (author, then again for other
    fields). This helper reads project.json once and pulls everything.

    Notes:
    · `projectId` — Ekahau's internal UUID for the project record. Same value
      whether the file is compressed, downloaded, renamed, or re-saved locally.
      This is the primary "same project" signal in build_matches (Pass 0).
    · `internalMtime` — Unix seconds parsed from `history.modifiedAt`. This is
      "when Ekahau last saved the project," not "when this file was last
      written to disk." Filesystem mtime resets on copy/sync/OneDrive touch;
      the internal one doesn't, so it's the truthful date to compare across
      cloud (server) and local (disk)."""
    #: **Size as well as the second.** The key was the path and a whole-second
    #: mtime, so a rewrite landing in the same second as the previous scan -
    #: or arriving from a sync client that preserves the original timestamp,
    #: which is the ordinary way this happens here - was served from the
    #: cache. What came back was the *previous* project id, name and internal
    #: date, which is what the id pass matches on and what the row's date is
    #: drawn from. A size that has not changed either is a file that has
    #: almost certainly not changed.
    key = str(path)
    try:
        size = os.path.getsize(path)
    except OSError:
        size = -1
    stamp = (mtime, size)
    hit = _ESX_META_CACHE.get(key)
    if hit and hit[0] == stamp:
        return hit[1]
    meta = {"author": "", "projectId": "", "projectName": "",
            "internalMtime": 0, "surveyGaps": 0}
    try:
        import zipfile
        with esx_guard.open_zip(path) as z:
            #: How many files the project's own surveys point at that are not
            #: in the archive. Read from the archive's contents because
            #: nothing else can see it: the dates match the cloud's whatever
            #: is missing, which is how copies without their samples read as
            #: "same" for as long as they did.
            try:
                from tools import esx_survey_data
                meta["surveyGaps"] = len(esx_survey_data.missing_members(z))
            except Exception:
                pass
            if "project.json" in z.namelist():
                with z.open("project.json") as pj:
                    data = json.load(pj)
                proj = (data or {}).get("project") or {}
                history = proj.get("history") or {}
                meta["author"] = (history.get("createdBy") or "").strip().lower()
                meta["projectId"] = (proj.get("id") or "").strip().lower()
                # The project's own name, as Ekahau stored it. A local
                # copy records whatever the cloud called it at download
                # time, which is what makes a later rename detectable
                # without asking the server anything.
                meta["projectName"] = (proj.get("name")
                                       or proj.get("title") or "").strip()


                iso = (history.get("modifiedAt") or "").strip()
                if iso:
                    try:
                        from datetime import datetime as _dt


                        clean = iso.replace("Z", "+00:00")
                        meta["internalMtime"] = int(_dt.fromisoformat(clean).timestamp())
                    except (ValueError, TypeError):
                        pass
    except Exception:
        pass
    #: Bounded, because it is keyed per path and a long-running server walking
    #: a large project folder would otherwise hold every file it ever read.
    if len(_ESX_META_CACHE) > _ESX_CACHE_MAX:
        _ESX_META_CACHE.clear()
    _ESX_META_CACHE[key] = (stamp, meta)
    return meta


_ESX_TYPE_CACHE = {}


def _esx_project_type(path, mtime):
    """Detect whether a local .esx is a Design, Measured, or Hybrid project,
    matching the labels the cloud side surfaces from Ekahau's dataset API.

    Heuristic: look at which radio-tables the file contains.
    · `simulatedRadios.json`  →  planned/simulated APs exist  → design side
    · `measuredRadios.json`   →  survey measurements exist    → measured side
    · both                    →  Hybrid
    · neither                 →  None (empty project, template, or older format
                                  we don't recognize — pill just doesn't render
                                  rather than displaying a wrong guess)

    Cached by mtime. Returns None on any read error rather than raising —
    a badge that fails to appear is a much better UX than a scan that
    breaks the whole local ledger."""
    key = str(path)
    # Keyed on size as well as the date, as `_esx_meta` is: a file rewritten
    # within the same second, or with its timestamp preserved, keeps its mtime
    # and would be served the old answer.
    try:
        stamp = (mtime, os.stat(path).st_size)
    except OSError:
        stamp = (mtime, -1)
    hit = _ESX_TYPE_CACHE.get(key)
    if hit and hit[0] == stamp:
        return hit[1]
    ptype = None
    try:
        import zipfile
        with zipfile.ZipFile(path) as z:
            names = set(z.namelist())
        has_measured = "measuredRadios.json" in names
        has_simulated = "simulatedRadios.json" in names
        if has_measured and has_simulated:
            ptype = "Hybrid"
        elif has_measured:
            ptype = "Measured"
        elif has_simulated:
            ptype = "Design"
    except Exception:
        ptype = None
    if len(_ESX_TYPE_CACHE) > _ESX_CACHE_MAX:
        _ESX_TYPE_CACHE.clear()
    _ESX_TYPE_CACHE[key] = (stamp, ptype)
    return ptype


def build_matches(cloud_items, local_items, excluded=None, manual_map=None):
    """Five ordered passes, strongest-evidence-first, so no weak match can
    steal a local .esx from a stronger claimant later in the pipeline.

    Pass -1 · MANUAL   — user said "these two ARE the same." Final answer,
                         overrides every guard and every heuristic below.
    Pass  0 · ID       — same `project.json.id` UUID on both sides. Ekahau
                         stamps this at project creation and it survives every
                         edit / rename / upload / download / copy. Two files
                         with the same id ARE the same project record.
                         Overrides discriminator guards (a rename that changes
                         the building token doesn't change the id).
    Pass  1 · NAME     — exact name equality (case + whitespace normalized).
                         High confidence with no id link.
    Pass  2 · CODE     — same site code (e.g. "SITE1") plus fuzzy name score,
                         with discriminator guard (Bldg 3 vs Bldg 5 rejected).
    Pass  3 · FUZZY    — fuzzy name overlap only, with discriminator guard.
                         The weakest auto-pass — surface confidence in the UI.

    Discriminator rejections (Passes 2 and 3) are collected into `heldBack`
    with a plain-English reason so the UI can offer "match anyway" — this
    replaces the old silent-drop behavior that had users confused about why
    obviously-related files weren't paired.
    """
    excluded = excluded or set()
    manual_map = manual_map or {}

    def _blocked(c, l):
        cid = c.get("id") or ""
        lp = l.get("path") or ""
        return _nm_pair_key(cid, lp) in excluded

    matched = []
    held_back = []
    unmatched_local = list(local_items)

    _STALE_TOLERANCE_S = 60

    #: Read once for the whole build rather than per pair - this runs over
    #: every project in the account.
    _sync_points = sync_state.load()

    def _staleness(c, l):
        cm = c.get("mtime") or 0
        lm = l.get("mtime") or 0
        if not cm or not lm:
            return None
        if cm > lm + _STALE_TOLERANCE_S:
            return "cloud_newer"
        if lm > cm + _STALE_TOLERANCE_S:
            return "local_newer"
        return None

    def _difference(c, l, staleness):
        """What kind of difference is this - a rename, or real work?

        `_staleness` compares two `history.modifiedAt` values, and a rename
        moves one of them. That is why renaming a cloud project used to read
        exactly like somebody redesigning it, and why "is it safe to pull
        these" had no answer.

        The discriminator is the name **inside** the .esx. `project.json`
        carries `project.name`, and `download_project` writes the cloud's own
        documents verbatim - so immediately after a download the internal name
        and the cloud name are identical. If they have since diverged, one side
        was renamed, and the staleness direction says which:

        · cloud is newer and the names diverged  -> the cloud was renamed
        · local is newer and the names diverged  -> it was renamed in Ekahau

        Returns "renamed", "content", or None when there is nothing to say.

        **It does not prove the content is unchanged.** A project renamed *and*
        edited still reports "renamed", because the rename is all this can see.
        It separates the rename you performed from everything else, which is
        the triage that was missing - not a content hash.
        """
        if not staleness:
            return None
        internal = (l.get("projectName") or "").strip()
        if not internal:
            # Older file, or one we could not read. Say nothing rather than
            # guess - an unknown reported as "content" would be a false alarm
            # and as "renamed" would be a false reassurance.
            return None
        return "renamed" if internal.casefold() != c["name"].strip().casefold() \
            else "content"

    def _take(c, idx, mtype, score=1.0):
        l = unmatched_local.pop(idx)
        disp = score - 2.0 if mtype == "code" else score
        stale = _staleness(c, l)
        #: The fourth state, which two timestamps cannot produce. `unknown`
        #: on a pair this machine has never synced, which is most of them
        #: the first time and is why `staleness` stays exactly as it was -
        #: this is an extra fact on the row, not a replacement for one.
        divergence = sync_state.verdict_for(
            _sync_points, c.get("id"), l.get("path"),
            c.get("mtime"), l.get("mtime"), l.get("size"))
        #: Edited on disk with the date inside left where it was. The dates
        #: cannot see that, so without this the row read in step and offered
        #: nothing - and a pull was free to overwrite the edit.
        undated_edit = sync_state.edited_in_place(
            _sync_points.get(str(c.get("id"))), l.get("path"),
            l.get("mtime"), l.get("size"))
        if undated_edit and not stale:
            stale = "local_newer"
        #: What a content comparison last found about these two, if it still
        #: describes them. This is what stops him being asked the same
        #: question after every reload: the answer is on the row when the
        #: list is built, rather than only in the page that asked for it.
        comparison = sync_state.comparison_for(
            _sync_points, c.get("id"), l.get("path"),
            c.get("mtime"), l.get("mtime"), l.get("size"))
        matched.append({"cloud": c, "local": l, "matchType": mtype,
                        "score": round(min(disp, 1.0), 2),
                        "namesDiffer": c["name"].strip() != l["name"].strip(),
                        "staleness": stale,
                        "divergence": divergence,
                        "comparison": comparison,
                        "localEditedUndated": undated_edit,
                        "differenceKind": _difference(c, l, stale)})

    def _resolve_pass(cands, mtype, base):
        """Take the strongest candidates first, whoever Ekahau listed first.

        Each pass used to walk the cloud projects in listing order and let
        every one take its own best local file as it was reached. There is no
        global view in that: a weaker claimant considered earlier took a file
        a later one matched far better. And `get_projects` returns the listing
        unsorted, so the order moves whenever any project is saved - same data,
        different pairing, with nothing on screen to explain the change.

        Scoring every candidate and taking them strongest-first makes the
        answer a property of the names. Ties break on the two names, so it is
        stable rather than merely better.
        """
        taken_cloud, taken_local = set(), set()
        cands.sort(key=lambda t: (-t[0], str(t[1].get("name") or ""),
                                  str(t[2].get("name") or "")))
        for sim, c, l in cands:
            if id(c) in taken_cloud or id(l) in taken_local:
                continue
            idx = next((i for i, x in enumerate(unmatched_local) if x is l), None)
            if idx is None:
                continue
            taken_cloud.add(id(c))
            taken_local.add(id(l))
            _take(c, idx, mtype, base + sim)

    def _norm_path(p):
        return (p or "").replace(chr(92), "/").lower()


    #: **A link is about the file that was at that path when he made it.**
    #: It is stored as a cloud id and a path, and nothing prunes it when the
    #: file goes: delete the local .esx, download a *different* cloud project
    #: into the same place, and the old link paired the new file with the
    #: old project - as `manual`, which outranks Ekahau's own id and is
    #: pushable without a question. So the link records the project id the
    #: file carried, and it stops applying to a file carrying another one.
    #: A link made before that was recorded has no id and applies as it did.
    _linked_ids = {}
    if manual_map:
        try:
            _linked_ids = {p["cloudId"]: (p.get("localProjectId") or "").strip().lower()
                           for p in load_manual_matches()}
        except Exception:
            _linked_ids = {}

    def _link_still_describes(cid, l):
        was = _linked_ids.get(cid) or ""
        now = (l.get("projectId") or "").strip().lower()
        return not (was and now and was != now)

    pending = []
    for c in cloud_items:
        cid = c.get("id") or ""
        target_path = manual_map.get(cid)
        if target_path:
            hit = next((i for i, l in enumerate(unmatched_local)
                        if _norm_path(l.get("path")) == target_path
                        and not _blocked(c, l)
                        and _link_still_describes(cid, l)), None)
            if hit is not None:
                _take(c, hit, "manual")
                continue
        pending.append(c)


    still_after_id = []
    for c in pending:
        cid = (c.get("id") or "").strip().lower()
        if cid:
            #: **The id outranks a not-a-match, deliberately.** A not-a-match
            #: is his statement about two particular files, keyed on cloud id
            #: and local path, and nothing prunes it when the file at that path
            #: goes. Delete a local .esx and download the cloud project into
            #: the same folder and the new file carries Ekahau's own project
            #: id - which is proof that these are one project record, not a
            #: heuristic - and the entry went on refusing the pair with
            #: nothing on screen saying why. Every weaker pass still honours
            #: it; there is nothing stronger than the id to overrule it with.
            #: **Every file carrying the id, and the right one of them.**
            #: Saving a project under a new name in Ekahau keeps its id, so
            #: "Predictive Design" and "Predictive Design - with DWG" in one
            #: folder are both this project. The first one alphabetically used
            #: to win: the cloud copy of the DWG file paired with the *older*
            #: file, the file he was working on was listed as local-only under
            #: the cloud's own name, the older one vanished behind it, and a
            #: comparison or a download ran against the wrong file. The file
            #: named like the cloud project wins; failing that, the one whose
            #: date is nearest the cloud's.
            same_id = [i for i, l in enumerate(unmatched_local)
                       if (l.get("projectId") or "").strip().lower() == cid]
            if same_id:
                want = re.sub(r'\s+', ' ', str(c.get("name") or "")).strip().casefold()
                cm_ = int(c.get("mtime") or 0)

                def _rank(i):
                    l = unmatched_local[i]
                    ln = re.sub(r'\s+', ' ', str(l.get("name") or "")).strip().casefold()
                    lm = int(l.get("mtime") or 0)
                    #: Among files named like the cloud project, **the most
                    #: recently saved one**, not the one nearest the cloud's
                    #: date. Copies of one project in two folders ("Site" and
                    #: "Site Old") tie on name, and picking the nearer date
                    #: paired the cloud with the *unedited* copy - the file
                    #: he had worked on then sat as local-only, with no
                    #: "local is newer" and no push offered for the edits.
                    #: Newest first makes his work the visible side; a pull
                    #: onto it is still guarded by the dates. Files not named
                    #: like the cloud project keep the nearest-date rule.
                    return (ln != want, -lm if ln == want else abs(cm_ - lm), ln)
                _take(c, min(same_id, key=_rank), "id")
                continue
        still_after_id.append(c)


    #: Case and run-of-spaces folded, which is what this pass has always
    #: claimed to do - "exact name equality (case + whitespace normalized)".
    #: It compared the raw strings, so a pair differing only in capitals fell
    #: through to `fuzzy`, and `fuzzy` is excluded from both PUSHABLE and
    #: PULLABLE - so Local -> Cloud was greyed out for two names that read the
    #: same word for word. `namesDiffer` still reports the real spelling
    #: difference, so the rename is still offered.
    def _norm_name(s):
        #: Composed form too: "Cafe" with the accent typed as one character
        #: and as two (macOS file names, a pasted cloud name) read as
        #: different names, so the pair fell through to no match at all.
        return re.sub(r'\s+', ' ',
                      unicodedata.normalize('NFC', str(s or ''))).strip().casefold()

    #: **Two projects of one name are told apart by where they live, and the
    #: order is the names', not Ekahau's.** This walked the cloud listing as
    #: Ekahau returned it and took the first same-named file on disk, so with
    #: "Survey" in two sites the cloud project that happened to be listed
    #: first took whichever folder was scanned first. The listing order moves
    #: whenever any project is saved, and `exact` is pullable. Sorted, and a
    #: file in the folder of the cloud project's own site is preferred.
    pending = []
    for c in sorted(still_after_id,
                    key=lambda c: (_norm_name(c["name"]), str(c.get("id") or ""))):
        cn = _norm_name(c["name"])
        cands = [i for i, l in enumerate(unmatched_local)
                 if cn == _norm_name(l["name"]) and not _blocked(c, l)]
        where = {_norm_name(c.get("siteFolder")), _norm_name(c.get("siteName"))} - {""}
        hit = next((i for i in cands
                    if _norm_name(unmatched_local[i].get("folder")) in where),
                   cands[0] if cands else None)
        if hit is not None:
            _take(c, hit, "exact", 3.0)
        else:
            pending.append(c)


    #: A shared site code says these two are at the same place. It does not
    #: say they are the same project, and nothing checked the second half -
    #: so "SITE2 Rooftop Antenna Replacement" paired with "SITE2 Basement
    #: Parking Garage" at a name similarity of 0.14, while the badge told him
    #: "the site codes match and the names are close". Those pairs carry
    #: `namesDiffer`, so Sync then offered to rename one to the other.
    #:
    #: The floor is well under the fuzzy pass's 0.5, because the shared code
    #: is real evidence and this pass should stay more generous than matching
    #: on wording alone - it only has to exclude the pairs with nothing in
    #: common at all.
    _CODE_SIM_FLOOR = 0.3

    still = []
    code_cands, code_conflicts = [], {}
    for c in pending:
        cloud_code = c.get("code") or extract_site_code(c["name"])
        if not cloud_code:
            continue
        for l in unmatched_local:
            if _blocked(c, l):
                continue
            lcode = l.get("code") or extract_site_code(l["name"])
            if not (lcode and lcode == cloud_code):
                continue
            sim = fuzzy_similarity(c["name"], l["name"])
            reason = discriminators_reason(c["name"], l["name"])
            if not reason and sim < _CODE_SIM_FLOOR:
                reason = ("Same site code, but the names have nothing else in "
                          "common")
            if reason:
                prev = code_conflicts.get(id(c))
                if not prev or sim > prev[2]:
                    code_conflicts[id(c)] = (c, l, sim, reason)
                continue
            code_cands.append((sim, c, l))

    _resolve_pass(code_cands, "code", 2.0)

    for c in pending:
        if any(m["cloud"] is c for m in matched):
            continue
        held = code_conflicts.get(id(c))
        if held and held[1] in unmatched_local:
            held_back.append({"cloud": c, "local": held[1],
                              "reason": held[3], "via": "code"})
        still.append(c)


    unmatched_cloud = []
    fuzzy_cands, fuzzy_conflicts = [], {}
    for c in still:
        for l in unmatched_local:
            if _blocked(c, l):
                continue
            sim = fuzzy_similarity(c["name"], l["name"])
            if sim <= 0.5:
                continue
            reason = discriminators_reason(c["name"], l["name"])
            if reason:
                prev = fuzzy_conflicts.get(id(c))
                if not prev or sim > prev[2]:
                    fuzzy_conflicts[id(c)] = (c, l, sim, reason)
                continue
            fuzzy_cands.append((sim, c, l))

    #: Strongest-first, so the answer does not depend on Ekahau's listing
    #: order - see `_resolve_pass`.
    _resolve_pass(fuzzy_cands, "fuzzy", 0.0)

    for c in still:
        if any(m["cloud"] is c for m in matched):
            continue
        held = fuzzy_conflicts.get(id(c))
        if held and held[1] in unmatched_local:
            l = held[1]
            already = any(h["cloud"].get("id") == c.get("id")
                          and h["local"].get("path") == l.get("path")
                          for h in held_back)
            if not already:
                held_back.append({"cloud": c, "local": l,
                                  "reason": held[3], "via": "fuzzy"})
        unmatched_cloud.append(c)


    #: Say when "nothing on disk" is really "you said these are not the
    #: same project".
    #:
    #: A rejected pairing is honoured by every pass, so the cloud project
    #: falls through to `cloudOnly` and the row states, as a fact about the
    #: disk, something that is actually a record of his own decision. When
    #: the two names agree the download then refuses with "already exists",
    #: and the list and the downloader are flatly contradicting each other
    #: on the one question he is acting on.
    #:
    #: The matcher already knows; it was not saying. `_blocked` is re-asked
    #: rather than a note being carried out of the passes, because a pair can
    #: be vetoed in any of them and a flag threaded through four loops is a
    #: flag one of them will forget to set.
    if excluded:
        for c in unmatched_cloud:
            for l in unmatched_local:
                if _blocked(c, l):
                    c["rejectedPairing"] = True
                    c["rejectedLocalPath"] = l.get("path") or ""
                    c["rejectedLocalName"] = l.get("name") or ""
                    break

    #: And the more general case, which needs no decision from him at all.
    #:
    #: A rejected pairing is one way a cloud project ends up unpaired next to
    #: a file of its own name. The other is that **the file is already
    #: somebody else's**: two cloud projects sharing a name, the first taking
    #: the local file by id, the second correctly landing here. Downloading
    #: the second then refuses, and the row has just said nothing is on disk.
    #:
    #: Measured rather than assumed - it reproduces with no entry in
    #: `not_matches.json`, which makes it the likelier of the two after a
    #: bulk cloud rename.
    #:
    #: This is the downloader's question - "is there a file of this name" -
    #: answered by the half of the tool that has already scanned the disk, so
    #: the two stop disagreeing. It does not claim the download *will*
    #: collide: that also depends on the folder, and saying "a file of this
    #: name is on disk, here" is both true and the thing he needs to see.
    _by_stem = {}
    for l in local_items:
        _by_stem.setdefault(_norm_name(l.get("name") or ""), l)
    for c in unmatched_cloud:
        if c.get("rejectedPairing"):
            continue
        hit = _by_stem.get(_norm_name(c.get("name") or ""))
        if hit:
            c["nameCollision"] = True
            c["collidingLocalPath"] = hit.get("path") or ""
            c["collidingLocalName"] = hit.get("name") or ""

    matched.sort(key=lambda e: e["cloud"]["name"].lower())
    unmatched_cloud.sort(key=lambda c: c["name"].lower())
    unmatched_local.sort(key=lambda l: l["name"].lower())
    held_back.sort(key=lambda h: h["cloud"]["name"].lower())
    mismatches = [e for e in matched if e["namesDiffer"]]
    return {
        "matched": matched, "mismatches": mismatches,
        "cloudOnly": unmatched_cloud, "localOnly": unmatched_local,
        "heldBack": held_back,
        "summary": {"matched": len(matched), "mismatches": len(mismatches),
                    "cloudOnly": len(unmatched_cloud), "localOnly": len(unmatched_local),
                    "heldBack": len(held_back)},
    }


#: **Ownership is three states, not two.** A project is mine, provably
#: somebody else's, or unproven - and the third is not the second.
#:
#: Collapsing them is what made a bulk share offer three projects out of
#: thirty-three. The gate asked the share endpoint who owned each one, and
#: that endpoint has nothing to say about a project nobody has ever shared -
#: which is the entire set somebody working through a "not shared" filter has
#: selected. No owner came back, "no owner" was read as "not yours", and his
#: own projects were withheld from him while every row still displayed as his.
OWNED = "owned"
NOT_MINE = "not-mine"
UNPROVEN = "unproven"


def owner_in(users):
    """The OWNER address out of a list of user rows, or ''.

    The dataset listing and the share list use the same shape - `role` and
    `username` - so one reader serves both. An empty answer is ordinary
    rather than exceptional: it is what an unshared project looks like.
    """
    for u in (users or []):
        if (u.get("role") or "").upper() == "OWNER":
            return (u.get("username") or "").strip().lower()
    return ""


def _shared_with_in(users):
    """Everyone but the owner, out of a list of user rows, sorted and folded.

    The dataset listing's `datasetUsers` is where Ekahau says who a project
    is shared with; the raw `get_projects()` record does not carry it.
    """
    return sorted({
        (u.get("username") or "").strip().lower()
        for u in (users or [])
        if u.get("role") != "OWNER" and u.get("username")
    })


def _group_role_in(shares, group_id):
    """The role a sharing group holds in a project's share list, or ''."""
    for u in (shares or []):
        if u.get("groupId") == group_id and u.get("role"):
            return u["role"]
    return ""


def cloud_owner_map(api):
    """{project id: (owner, created_by)} for the account, in two calls.

    This is the derivation the project list on screen already uses, and that
    is the point of it: a gate on an action and the row the action is offered
    from have to agree about who owns a project. They did not.
    """
    owners, created = {}, {}
    try:
        for entry in api.get_dataset_listing() or []:
            eid = entry.get("id")
            if eid:
                owners[eid] = owner_in(entry.get("datasetUsers"))
    except Exception:
        pass
    try:
        for pr in api.get_projects() or []:
            pid = pr.get("id")
            if pid:
                created[pid] = ((pr.get("history") or {})
                                .get("createdBy") or "").strip().lower()
    except Exception:
        pass
    return {pid: (owners.get(pid, ""), created.get(pid, ""))
            for pid in set(owners) | set(created)}


def build_sites_data(api, output_dir):
    sites = api.get_sites()


    site_id_by_name = {}
    for s in sites:
        sid = s.get("siteId") or s.get("id")
        if sid:
            site_id_by_name[s.get("name", "")] = sid


    dataset_to_site = {}
    dataset_meta = {}


    plan_by_name = {}
    try:
        for entry in api.get_dataset_listing():
            eid = entry.get("id")
            sid = entry.get("siteId") or site_id_by_name.get(entry.get("siteName") or "")
            if eid and sid:
                dataset_to_site[eid] = sid
            if eid:
                users = entry.get("datasetUsers") or []
                shared_with = _shared_with_in(users)


                current_owner = next(
                    ((u.get("username") or "").strip().lower()
                     for u in users if u.get("role") == "OWNER"), "")
                dataset_meta[eid] = {
                    "projectType": _PROJECT_TYPE_LABELS.get(entry.get("type")),
                    "sharedWith": shared_with,
                    "currentOwner": current_owner,
                }
            etype = entry.get("type")
            if etype in ("GREENFIELD_PLAN", "BROWNFIELD_PLAN"):
                ename = (entry.get("name") or "").strip().lower()
                if ename:
                    plan_by_name[ename] = _PROJECT_TYPE_LABELS.get(etype)
    except Exception:
        pass

    all_projects = []
    try:
        all_projects = api.get_projects()
    except Exception:
        pass


    site_datasets = {}
    for pr in all_projects:
        pid = pr.get("id")
        if not pid:
            continue
        sid = dataset_to_site.get(pid)
        if not sid:
            continue
        history = pr.get("history") or {}
        size = int((pr.get("statistics") or {}).get("size", 0) or 0)
        name = pr.get("name") or pr.get("title") or "Untitled"
        dm = dataset_meta.get(pid) or {}
        created_by = (history.get("createdBy") or "").strip().lower()
        proj = {
            "id": pid, "name": name, "code": extract_site_code(name),
            "size": size, "mtime": _parse_cloud_mtime(pr),


            "owner": dm.get("currentOwner") or created_by,
            "createdBy": created_by,
            "modifiedBy": (history.get("modifiedBy") or "").strip().lower(),


            "meta": _row_meta(size, _parse_cloud_mtime(pr)),
            "projectType": dm.get("projectType"),
            "sharedWith": dm.get("sharedWith") or [],
            "planType": plan_by_name.get(name.strip().lower()),
        }
        site_datasets.setdefault(sid, []).append(proj)

    cloud = []
    for s in sites:
        sid = s.get("siteId") or s.get("id")
        datasets = site_datasets.get(sid, [])
        pc = len(datasets)
        total_size = sum(d["size"] for d in datasets)


        if pc:
            meta = f"{pc} esx · {human_size(total_size)}" if total_size else f"{pc} esx"
        else:
            meta = "empty"
        cloud.append({"id": sid, "name": s["name"],
                      "code": extract_site_code(s["name"]), "meta": meta,
                      "datasets": [{"name": d["name"], "id": d["id"], "size": d["size"]} for d in datasets],
                      "_childCloud": datasets})


    esx_by_folder = {}
    for f in get_local_esx_files(output_dir):
        item = {"path": f["path"], "name": f["name"], "code": extract_site_code(f["name"]),
                 "isDir": False, "folder": f["folder"], "size": int(f.get("size") or 0),
                 "mtime": int(f.get("mtime") or 0), "owner": f.get("owner") or "",


                 "projectId": f.get("projectId") or "",
                 "projectType": f.get("projectType"),
                 #: Rows are rebuilt field by field, so a field the scan
                 #: computes and this list does not copy never reaches the
                 #: page: surveyGaps was counted for every file and shown
                 #: for none until v2.236.1.
                 "surveyGaps": int(f.get("surveyGaps") or 0),
                 #: Same reasoning as the cloud side above - no size.
              "meta": _row_meta(0, int(f.get("mtime") or 0))}
        esx_by_folder.setdefault(f["folder"], []).append(item)

    local = []
    for f in get_local_folders(output_dir):
        inv = folder_inventory(Path(f["path"]))
        local.append({"path": f["path"], "name": f["name"], "code": f["code"], "isDir": True,
                      "meta": f'{f["esxCount"]} esx · {human_size(f["totalSize"])}',
                      "hasSource": inv["srcCount"] > 0, "src": inv,
                      "_childLocal": esx_by_folder.get(f["name"], [])})

    nm = not_matches_set()
    mm_map, _ = manual_matches_map()
    result = build_matches(cloud, local, nm, mm_map)


    def attach_children(site, folder):
        cchild = site.pop("_childCloud", []) if site else []
        lchild = folder.pop("_childLocal", []) if folder else []
        target = site if site is not None else folder
        target["children"] = build_matches(cchild, lchild, nm, mm_map)

    for pair in result["matched"]:
        attach_children(pair["cloud"], pair["local"])
    for s in result["cloudOnly"]:
        attach_children(s, None)
    for f in result["localOnly"]:
        attach_children(None, f)


    claimed = set(dataset_to_site.keys())
    orphan_cloud = []
    for pr in all_projects:
        pid = pr.get("id")
        if not pid or pid in claimed:
            continue
        history = pr.get("history") or {}
        size = int((pr.get("statistics") or {}).get("size", 0) or 0)
        name = pr.get("name") or pr.get("title") or "Untitled"
        dm = dataset_meta.get(pid) or {}
        created_by = (history.get("createdBy") or "").strip().lower()
        orphan_cloud.append({
            "id": pid, "name": name, "code": extract_site_code(name),
            "size": size, "mtime": _parse_cloud_mtime(pr),

            "owner": dm.get("currentOwner") or created_by,
            "createdBy": created_by,
            "modifiedBy": (history.get("modifiedBy") or "").strip().lower(),
            "meta": _row_meta(size, _parse_cloud_mtime(pr)), "hasSite": False,
            "projectType": dm.get("projectType"),
            "sharedWith": dm.get("sharedWith") or [],
            "planType": plan_by_name.get(name.strip().lower()),
        })
    orphan_cloud.sort(key=lambda c: c["name"].lower())


    if orphan_cloud:
        local_index = {}
        def _index_site(container):
            children = container.get("children") if container else None
            if not children:
                return
            for l in children.get("localOnly", []):
                local_index[l["path"]] = (children, l)
        for pair in result["matched"]:
            _index_site(pair.get("cloud") or pair.get("local"))
        for f in result["localOnly"]:
            _index_site(f)

        if local_index:
            pool = [l for (_, l) in local_index.values()]
            cross = build_matches(orphan_cloud, pool, nm, mm_map)
            moved_ids = set()
            for pair in cross["matched"]:
                c = pair["cloud"]
                l_hit = pair["local"]
                entry = local_index.get(l_hit["path"])
                if not entry:
                    continue
                children, l_item = entry
                try:
                    children["localOnly"].remove(l_item)
                except ValueError:
                    continue
                c["unassigned"] = True
                #: The whole pair, not a hand-picked few keys. Copying only
                #: matchType/score/namesDiffer dropped `staleness`,
                #: `divergence` and the stored comparison, so a cross-matched
                #: pair showed no newer/older state and Sync everything filed
                #: it as in sync.
                children["matched"].append({**pair, "cloud": c, "local": l_item})


                children["mismatches"] = [e for e in children["matched"] if e.get("namesDiffer")]
                children["summary"]["matched"] = len(children["matched"])
                children["summary"]["mismatches"] = len(children["mismatches"])
                children["summary"]["localOnly"] = len(children["localOnly"])
                moved_ids.add(c["id"])
            orphan_cloud = [c for c in orphan_cloud if c["id"] not in moved_ids]

    result["orphans"] = build_matches(orphan_cloud, [], nm, mm_map)
    return result


def build_projects_data(api, output_dir):

    dataset_site = {}
    dataset_site_id = {}
    dataset_meta = {}
    plan_by_name = {}
    #: Every cloud site by name, empty ones included. A row whose folder and
    #: site disagree has to know whether the folder's name is already a site
    #: (move the project there) or is nobody's yet (rename the site to it).
    #: The dataset listing only names sites that hold a project, and renaming
    #: a site onto the name of an empty one would leave two sites wearing it.
    site_ids = {}
    try:
        for s in api.get_sites():
            sid = s.get("siteId") or s.get("id")
            if sid and s.get("name"):
                site_ids[s["name"]] = sid
    except Exception:
        pass
    try:
        for entry in api.get_dataset_listing():
            eid = entry.get("id")
            sname = entry.get("siteName")
            if eid and sname:
                dataset_site[eid] = sname
                sid = entry.get("siteId") or site_ids.get(sname)
                if sid:
                    dataset_site_id[eid] = sid
                    site_ids.setdefault(sname, sid)
            if eid:
                users = entry.get("datasetUsers") or []
                shared_with = _shared_with_in(users)


                current_owner = next(
                    ((u.get("username") or "").strip().lower()
                     for u in users if u.get("role") == "OWNER"), "")
                dataset_meta[eid] = {
                    "projectType": _PROJECT_TYPE_LABELS.get(entry.get("type")),
                    "sharedWith": shared_with,
                    "currentOwner": current_owner,
                }
            etype = entry.get("type")
            if etype in ("GREENFIELD_PLAN", "BROWNFIELD_PLAN"):
                ename = (entry.get("name") or "").strip().lower()
                if ename:
                    plan_by_name[ename] = _PROJECT_TYPE_LABELS.get(etype)
    except Exception:
        pass

    mm_map, _ = manual_matches_map()
    nm = not_matches_set()

    #: Cloud site name -> the local folder it is paired with, by the same
    #: matcher the Sites tab uses. A download from this tab went to a folder
    #: named after the cloud site, so a site paired with a folder of another
    #: name - by code, or linked by hand - grew a second folder on every
    #: Download and every Sync everything. The page lands a download in
    #: `siteFolder` where there is one.
    site_folder = {}
    try:
        site_rows = [{"id": sid, "name": sname, "code": extract_site_code(sname)}
                     for sname, sid in site_ids.items()]
        folder_rows = [{"path": f["path"], "name": f["name"], "code": f["code"],
                        "isDir": True}
                       for f in get_local_folders(output_dir)]
        for pair in build_matches(site_rows, folder_rows, nm, mm_map)["matched"]:
            site_folder[pair["cloud"]["name"]] = pair["local"]["name"]
    except Exception as e:
        applog.note_failure("pairing cloud sites with local folders", e)

    cloud = []
    for pr in api.get_projects():
        name = pr.get("name") or pr.get("title") or "Untitled"
        pid = pr.get("id")

        size = int((pr.get("statistics") or {}).get("size", 0) or 0)
        size_str = human_size(size) if size else ""

        mtime = _parse_cloud_mtime(pr)


        history = pr.get("history") or {}
        created_by = (history.get("createdBy") or "").strip().lower()
        modified_by = (history.get("modifiedBy") or "").strip().lower()

        site_name = dataset_site.get(pid, "")
        dm = dataset_meta.get(pid) or {}
        owner = dm.get("currentOwner") or created_by

        # The site is rendered as its own thing on the row - see `locationHtml`
        # in cloud.js. Repeating it here put the site name on the row three
        # times over: in the project's name, on the cloud meta and on the local
        # meta, which is what wrapped the name onto a second line.
        # No size: it is the same number on both sides of every row and is
        # not what he decides with. The name, where it lives and when it was
        # saved are the row; the rest is in the menu.
        meta = _row_meta(0, mtime)
        cloud.append({"id": pid, "name": name,
                      "code": extract_site_code(name), "meta": meta,
                      "size": size, "mtime": mtime,
                      "owner": owner, "createdBy": created_by,
                                "modifiedBy": modified_by,
                      "hasSite": bool(site_name),
                      "projectType": dm.get("projectType"),
                      "sharedWith": dm.get("sharedWith") or [],
                      "planType": plan_by_name.get(name.strip().lower()),


                      "siteName": site_name,
                      "siteFolder": site_folder.get(site_name, "") if site_name else "",
                      "siteId": dataset_site_id.get(pid, "")})
    local = [{"path": f["path"], "name": f["name"], "code": extract_site_code(f["name"]),
              "isDir": False, "folder": f["folder"],
              "size": int(f.get("size") or 0), "mtime": int(f.get("mtime") or 0),
              "owner": f.get("owner") or "",
              "projectId": f.get("projectId") or "",
              "projectType": f.get("projectType"),
              #: See the note on the same field in build_sites_data.
              "surveyGaps": int(f.get("surveyGaps") or 0),
              #: Same reasoning as the cloud side above.
              "meta": _row_meta(int(f.get("size") or 0), int(f.get("mtime") or 0))}
             for f in get_local_esx_files(output_dir)]

    #: Drop sync points for projects that are no longer in the account.
    #:
    #: Safe *here* and nowhere obvious else: this listing is the whole
    #: account. The owner filter is applied in the browser, so `cloud` holds
    #: every project the signed-in user can see - pruning against a filtered
    #: list would throw away good records for projects that still exist.
    #: `prune` writes only when something actually goes, so the ordinary
    #: refresh touches no file.
    try:
        live_ids = [c.get("id") for c in cloud if c.get("id")]
        #: An account that lists nothing is far more likely a failed answer
        #: than an account with nothing in it, and pruning against it would
        #: erase every record.
        if live_ids:
            sync_state.prune(live_ids, older_than_s=_PRUNE_GRACE_S)
    except Exception as e:
        applog.note_failure("pruning sync points", e)

    result = build_matches(cloud, local, nm, mm_map)
    result["siteIds"] = site_ids
    return result


def _dup_key(name):
    """Normalize a project/file name so near-duplicates cluster together.
    Strips .esx, lowercases, replaces punctuation with spaces, collapses runs.
    Deterministic — no fuzzy matching. Used only to group like-named files."""
    stem = (name or "").lower()
    if stem.endswith(".esx"):
        stem = stem[:-4]
    stem = re.sub(r"[-_.,;:!?/\\()\[\]{}]+", " ", stem)
    return re.sub(r"\s+", " ", stem).strip()


class _SavedMeanwhile(Exception):
    """The file changed on disk while it was being rebuilt."""


def _rewrite_project_json(src, mutate):
    """Rewrite `project.json` inside a .esx, copying every other member across
    byte for byte, in its original order.

    `mutate(proj, doc)` edits the `project` record in place and returns True
    when it changed something. **Returning False writes nothing at all** - no
    temp file, no replace - which is what lets every caller be re-run after an
    interruption without doing a second round of work on a file that is
    already correct.

    Nothing is copied aside first. The rebuild goes to a temp file and is
    renamed over the top, so the `.esx` is either entirely the old one or
    entirely the new one, and the only field being changed is the project's
    name - which the cloud also holds.

    Extracted from `set_internal_project_name` when a second caller needed the
    same careful part: rebuild preserving every entry's own metadata, replace
    atomically, drop the caches.
    """
    import zipfile

    src = Path(src)
    seen_at_start = _fingerprint(src)
    try:
        with esx_guard.open_zip(_lp().write_path(src)) as zf:
            if "project.json" not in zf.namelist():
                return {"error": "That .esx has no project.json"}
            members = [(i, zf.read(i.filename)) for i in zf.infolist()]
    except (OSError, zipfile.BadZipFile) as e:
        return {"error": "Could not read the .esx: %s" % e}

    changed = False
    rebuilt = []
    for info, raw in members:
        if info.filename == "project.json":
            try:
                doc = json.loads(raw.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as e:
                return {"error": "project.json could not be read: %s" % e}
            proj = doc.get("project")
            if not isinstance(proj, dict):
                return {"error": "project.json has no project record"}
            try:
                changed = bool(mutate(proj, doc))
            except ValueError as e:
                return {"error": redact_urls(e)}
            if changed:
                raw = json.dumps(doc, ensure_ascii=False).encode("utf-8")
        rebuilt.append((info, raw))

    if not changed:
        return {"ok": True, "unchanged": True, "path": str(src)}

    #: Written to a temp file and renamed over the top, so the .esx is either
    #: the old one or the new one and never half of either. That atomicity is
    #: what a copy-aside used to be insurance against, and it is the better
    #: half of the two: a copy aside protects a write that already went
    #: wrong; this stops it going wrong.
    tmp = src.with_suffix(src.suffix + ".wd-rename.tmp")
    #: The temp file is the .esx path plus 14 characters, so on the projects
    #: whose names are longest it is the thing that crosses MAX_PATH even when
    #: the .esx itself did not. See `longpath.write_path`.
    _bm = _lp()
    tmp_w, src_w = _bm.write_path(tmp), _bm.write_path(src)
    try:
        with zipfile.ZipFile(tmp_w, "w", zipfile.ZIP_DEFLATED) as out:
            for info, raw in rebuilt:
                # Carry the original entry across rather than letting
                # zipfile invent one: same name, same date, same compression.
                keep_info = zipfile.ZipInfo(info.filename, info.date_time)
                keep_info.compress_type = info.compress_type
                keep_info.external_attr = info.external_attr
                out.writestr(keep_info, raw)
        # Every other writer of a local .esx checks the file is as it was read
        # before replacing it. A save from Ekahau while this rebuilt - tens of
        # seconds on a large project - would otherwise be overwritten by the
        # rebuild of the older content.
        if _fingerprint(src) != seen_at_start:
            raise _SavedMeanwhile()
        os.replace(tmp_w, src_w)
    except _SavedMeanwhile:
        try:
            os.unlink(tmp_w)
        except OSError:
            pass
        return {"error": "That file was saved while it was being updated, so "
                         "nothing was changed. Try again."}
    except OSError as e:
        try:
            os.unlink(tmp_w)
        except OSError:
            pass
        #: `describe_failure` rather than `%s` - see its own docstring. This
        #: was the message that reached him as
        #: "[Errno 2] No such file or directory: 'C:\Users\...'".
        return {"error": "Write failed, the file is untouched. "
                         + _bm.describe_failure(e, tmp)}

    _ESX_META_CACHE.pop(str(src), None)
    _ESX_TYPE_CACHE.pop(str(src), None)
    return {"ok": True, "unchanged": False, "path": str(src)}


def _parse_cloud_mtime(pr):
    """Best-effort extraction of a modification timestamp from a project dict.
    Returns unix seconds (int) or 0. Ekahau nests the real dates inside
    pr["history"]{modifiedAt, createdAt}; older/other endpoints may return
    them flat. Try both."""
    from datetime import datetime
    history = pr.get("history") or {}
    candidates = [
        history.get("modifiedAt"), history.get("createdAt"),
        pr.get("modifiedAt"), pr.get("updatedAt"),
        pr.get("lastModifiedAt"), pr.get("modified"), pr.get("createdAt"),
    ]
    for v in candidates:
        if not v:
            continue
        try:
            s = str(v).replace("Z", "+00:00")
            return int(datetime.fromisoformat(s).timestamp())
        except (ValueError, TypeError):
            continue
    return 0


def _incoming_is_newer(incoming, existing):
    """Is `incoming` the more recently *saved* of two files, for a merge that
    keeps the newer and discards the other with no copy?

    The date inside an .esx is when Ekahau last saved it; the filesystem date
    moves on copy, sync and antivirus touch, which is why the rest of the tool
    does not trust it. Deciding "keep newer" on the filesystem date let a
    merely re-synced older file replace the destination's genuinely newer work
    - the loser being deleted. So an .esx is compared on the date inside it,
    and the filesystem date is only the answer for files that have none.
    """
    try:
        a_fs, b_fs = incoming.stat().st_mtime, existing.stat().st_mtime
    except OSError:
        return False
    if incoming.suffix.lower() == ".esx" and existing.suffix.lower() == ".esx":
        try:
            a_in = _esx_meta(incoming, int(a_fs)).get("internalMtime") or 0
            b_in = _esx_meta(existing, int(b_fs)).get("internalMtime") or 0
        except Exception:
            a_in = b_in = 0
        if a_in and b_in:
            return a_in > b_in + 1
    return a_fs > b_fs + 1


def _replace_keeping_old_until_moved(src, dst):
    """Put `src` over `dst` without a moment when neither exists.

    `dst.unlink()` then `shutil.move` left the destination gone if the move
    then failed (a locked file, a full disk). The incoming file is moved in
    beside the destination first and swapped in with one `os.replace`."""
    tmp = dst.with_name(dst.name + ".wd-merge.tmp")
    try:
        shutil.move(str(src), str(tmp))
        os.replace(tmp, dst)
    except Exception:
        try:
            if tmp.exists() and not src.exists():
                shutil.move(str(tmp), str(src))
            elif tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise


#: How long a sync point for a project missing from the listing is kept. See
#: `sync_state.prune`: a listing that is wrong must not erase the record the
#: both-sides-changed guards read.
_PRUNE_GRACE_S = 30 * 24 * 3600


def _fingerprint(path):
    """Size and modification time to the nanosecond, or None.

    Taken before a long transfer and compared just before the local file is
    replaced. A download or an upload's read-back runs for seconds to
    minutes, and the decision to overwrite was made at the start; a save from
    Ekahau in that window was replaced by the older cloud copy without a
    word. The comparison is on the file itself, not on the date inside it,
    because a save that leaves the internal date alone is the case the dates
    cannot see.
    """
    try:
        st = Path(path).stat()
        return (st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def _divergence_of(project_id, src, cloud_mtime, local_internal_mtime):
    """What this machine's sync point says about a pair, read at the moment of
    a write - never taken from the page.

    The listing carries the same verdict (`divergence` on each matched row),
    but only the whole-account Sync planner acted on it; the single-row Pull
    and Push, and every bulk path that reaches them, asked the server only
    "is the other side newer by date". A date cannot see a pair where *both*
    sides were edited: the cloud copy edited at 09:00 and the local file at
    10:00 reads as a plain "local is newer", and a push deletes the 09:00
    work. The recorded sync point can, so the two destructive writes ask it
    here, where the answer is current and the page cannot be stale.

    An unreadable record is `unknown`, which means "fall back to the dates" -
    the answer the tool gave before the record existed, not a new refusal.
    """
    try:
        return sync_state.classify(
            sync_state.load().get(str(project_id)), cloud_mtime,
            local_internal_mtime, str(src), _esx_size(Path(src)))
    except Exception as e:
        applog.note_failure("reading the sync point before a write", e)
        return sync_state.UNKNOWN


_PROJECT_TYPE_LABELS = {
    "SIMULATED_PROJECT": "Design",
    "MEASURED_PROJECT": "Measured",
    "HYBRID_PROJECT": "Hybrid",
    "GREENFIELD_PLAN": "Greenfield Plan",
    "BROWNFIELD_PLAN": "Brownfield Plan",
}


def build_duplicates_data(api, output_dir):
    """Cluster cloud projects + local .esx files by normalized name.
    Only clusters with 2+ items are returned. Each item carries side, size,
    mtime, location, and a `matched` flag (true if it's currently paired in
    the Sites/Projects view — helps identify the "canonical" copy)."""


    dataset_site = {}
    dataset_owner = {}
    try:
        for entry in api.get_dataset_listing():
            eid = entry.get("id")
            sname = entry.get("siteName")
            if eid and sname:
                dataset_site[eid] = sname
            if eid:
                users = entry.get("datasetUsers") or []
                dataset_owner[eid] = next(
                    ((u.get("username") or "").strip().lower()
                     for u in users if u.get("role") == "OWNER"), "")
    except Exception:
        pass

    cloud_items = []
    try:
        for pr in api.get_projects():
            pid = pr.get("id")
            if not pid:
                continue
            name = pr.get("name") or pr.get("title") or "Untitled"
            size = int((pr.get("statistics") or {}).get("size", 0) or 0)
            history = pr.get("history") or {}
            created_by = (history.get("createdBy") or "").strip().lower()
            owner = dataset_owner.get(pid) or created_by
            cloud_items.append({
                "side": "cloud",
                "id": pid,
                "name": name,
                "size": size,
                "mtime": _parse_cloud_mtime(pr),
                "location": dataset_site.get(pid, ""),
                "hasSite": bool(dataset_site.get(pid)),
                "owner": owner,
            })
    except Exception:
        pass


    local_items = []
    for f in get_local_esx_files(output_dir):
        local_items.append({
            "side": "local",
            "path": f["path"],
            "name": f["name"],
            "size": int(f.get("size", 0) or 0),
            "mtime": int(f.get("mtime", 0) or 0),
            "location": f["folder"],
            "owner": f.get("owner") or "",
            "projectId": f.get("projectId") or "",
        })


    matched_cloud_ids = set()
    matched_local_paths = set()
    try:
        cloud_for_match = [{"id": c["id"], "name": c["name"],
                            "code": extract_site_code(c["name"]),
                            "hasSite": c["hasSite"]}
                           for c in cloud_items]
        local_for_match = [{"path": l["path"], "name": l["name"],
                            "code": extract_site_code(l["name"]),
                            "isDir": False, "folder": l["location"],
                            "projectId": l.get("projectId") or ""}
                           for l in local_items]
        #: **The same inputs the Projects tab matches with.** This asked
        #: without the project id, the links or the not-a-matches, so two
        #: cloud projects sharing a name were told apart by listing order
        #: rather than by which one the local file actually is - the tab then
        #: marked the proven project as the extra, and "Delete extras" removes
        #: the extras from the cloud for good.
        mm_dup, _ = manual_matches_map()
        m = build_matches(cloud_for_match, local_for_match,
                          not_matches_set(), mm_dup)
        for entry in m["matched"]:
            if entry["cloud"].get("id"):
                matched_cloud_ids.add(entry["cloud"]["id"])
            if entry["local"].get("path"):
                matched_local_paths.add(entry["local"]["path"])
    except Exception:
        pass

    for c in cloud_items:
        c["matched"] = c["id"] in matched_cloud_ids
    for l in local_items:
        l["matched"] = l["path"] in matched_local_paths


    clusters_by_key = {}
    for item in cloud_items + local_items:
        key = _dup_key(item["name"])
        if not key:
            continue
        clusters_by_key.setdefault(key, []).append(item)

    #: **Files that share a name are not duplicates when Ekahau says they are
    #: different projects.** The grouping is by name alone, so `Baseline.esx`
    #: in two sites' folders became one cluster and "Keep newest - delete
    #: rest" removed one site's project. A project id is Ekahau's own record
    #: of identity and survives every copy and rename, so two local files
    #: carrying *different* ids are two projects, whatever they are called.
    #: Copies of one project (same id) still cluster; a cloud project joins
    #: the group of the local file that carries its id; and files that carry
    #: no readable id stay together by name, as before.
    split = {}
    for key, items in clusters_by_key.items():
        groups = {}
        for it in items:
            gid = ((it.get("projectId") or "").strip().lower()
                   if it["side"] == "local" else "")
            groups.setdefault(gid, []).append(it)
        known = [g for g in groups if g]
        if len(known) <= 1:
            split[key] = items
            continue
        rest = []
        for it in groups.get("", []):
            cid = (it.get("id") or "").strip().lower()
            if it["side"] == "cloud" and cid in groups:
                groups[cid].append(it)
            else:
                rest.append(it)
        for gid in known:
            split["%s#%s" % (key, gid[:8])] = groups[gid]
        if rest:
            split[key] = rest
    clusters_by_key = split

    clusters = []
    for key, items in clusters_by_key.items():
        if len(items) < 2:
            continue
        cloud_count = sum(1 for i in items if i["side"] == "cloud")
        local_count = sum(1 for i in items if i["side"] == "local")


        if cloud_count == 1 and local_count == 1 and all(i.get("matched") for i in items):
            continue
        shape = "mixed" if cloud_count and local_count else (
            "cloud-only" if cloud_count else "local-only")
        newest = max(items, key=lambda i: i["mtime"])
        largest = max(items, key=lambda i: i["size"])

        def _iid(i):
            return i.get("id") or i.get("path") or ""
        clusters.append({
            "key": key,
            "displayName": items[0]["name"],
            "items": items,
            "sides": {"cloud": cloud_count, "local": local_count},
            "shape": shape,
            "newestId": _iid(newest),
            "largestId": _iid(largest),
        })


    shape_rank = {"mixed": 0, "local-only": 1, "cloud-only": 2}
    clusters.sort(key=lambda c: (shape_rank.get(c["shape"], 9),
                                  -sum(i["size"] for i in c["items"])))

    return {
        "clusters": clusters,
        "summary": {
            "total": len(clusters),
            "mixed": sum(1 for c in clusters if c["shape"] == "mixed"),
            "localOnly": sum(1 for c in clusters if c["shape"] == "local-only"),
            "cloudOnly": sum(1 for c in clusters if c["shape"] == "cloud-only"),
        },
    }


def pick_folder_dialog(initial=""):
    code = (
        "import tkinter as tk\n"
        "from tkinter import filedialog\n"
        "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True)\n"
        f"p = filedialog.askdirectory(initialdir={initial!r})\n"
        "print(p or '')\n"
    )
    try:
        kwargs = {}
        if sys.platform == "win32":
            kwargs["creationflags"] = 0x08000000
        # UTF-8 both ways - see folder_organizer._tk_dialog_result.
        env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
        out = subprocess.run([sys.executable, "-c", code], capture_output=True,
                             encoding="utf-8", errors="replace", timeout=180,
                             env=env, **kwargs)
        return out.stdout.strip()
    except Exception:
        return ""


#: Ekahau answers per address with free text. There is no status code in
#: there, so "did it work" is read off the wording - and the default has to be
#: success, because the common case is an empty string and treating that as a
#: failure would report every working share as broken.
_SHARE_FAILURE_WORDS = ("not found", "invalid", "error", "failed", "cannot",
                        "could not", "unable", "does not exist", "denied")

#: Ekahau's own wording when it has done the thing. "Invitation sent" is how it
#: answers a share with somebody outside the account - a success whose text
#: also contains "not found", which is why success is looked for first.
_SHARE_SUCCESS_WORDS = ("invitation sent", "invite sent", "added", "shared",
                        "success")


def share_message_verdict(message) -> str:
    """`ok`, `failed` or `unknown` for one address's reply.

    This used to answer a plain boolean by searching for the nine failure
    words above and calling everything else a success. That is wrong in both
    directions, and quietly so:

    * "Access is forbidden", "No such user", "403 Forbidden" and "Share limit
      reached" contain none of the nine, so a refused share was reported as
      done - and the address was then written into Recent Recipients, which is
      the one thing that store exists to prevent.
    * "User not found - invitation sent" contains "not found", so Ekahau's
      external-invite *success* was reported as a failure.

    The answer is not a longer word list, because there is no published list of
    what this endpoint can say. It is to stop rounding: a reply nobody
    recognises is `unknown`, the caller says so, and Ekahau's own words are
    carried through to the person who can read them. An empty reply stays the
    quiet success it has always been, which is what the ordinary case sends.
    """
    text = str(message or "").strip().lower()
    if not text:
        return "ok"
    if any(word in text for word in _SHARE_SUCCESS_WORDS):
        return "ok"
    if any(word in text for word in _SHARE_FAILURE_WORDS):
        return "failed"
    return "unknown"


def _session_is_dead(e):
    """See `CloudManager._session_is_dead`; a function so the API layer can
    say so too, on the calls that return their error rather than raise it."""
    if isinstance(e, (requests.exceptions.TooManyRedirects,
                      requests.exceptions.ConnectionError)):
        return True
    resp = getattr(e, "response", None)
    return (isinstance(e, requests.exceptions.HTTPError)
            and resp is not None and resp.status_code == 401)


class CloudManager:
    #: Class-level so a manager built without `__init__` (several tests do)
    #: still answers `session_state`.
    #:
    #: `_expired` - Ekahau turned a sign-in away in this run and nothing has
    #: replaced it. `_verified_at` - when Ekahau last accepted the session.
    _expired = False
    _verified_at = None

    def __init__(self):
        self.api = None
        self._config_override = None

    @property
    def config(self):
        """The saved settings, read each time they are asked for.

        This was read once when the module loaded. Settings, the setup wizard
        and an import all write `global.output_dir` without telling this
        object, so Cloud Manager - and the containment check every local delete
        is made against - kept the old folder until a restart. Assigning to it
        still pins a value, which is how the tests give it a folder.
        """
        override = getattr(self, "_config_override", None)
        return override if override is not None else load_config()

    @config.setter
    def config(self, value):
        self._config_override = value

    def _ensure(self):
        if self.api:
            return True
        self.api = try_saved_cookies() or try_browser_cookies()
        if self.api is not None:
            self._expired = False
            self._verified_at = time.time()
        elif _saved_session_refused:
            self._expired = True
        return self.api is not None

    #: What a dead session reads as. It says what to do rather than what
    #: happened, because the page acts on it: a listing that fails this way
    #: takes him back to the sign-in screen instead of drawing an empty list.
    SESSION_EXPIRED = ("Your Ekahau Cloud sign-in has expired. Use "
                       "\"Log in to Ekahau Cloud\" to reconnect.")

    def _session_is_dead(self, e):
        """A saved session goes stale between calls - signed out elsewhere,
        or the AccessToken cookie simply expired overnight. Ekahau answers
        that one of two ways, and both mean the same thing:

        * a login redirect, which requests follows in a loop until
          TooManyRedirects;
        * a plain **401** on the API itself. This one was not handled, so
          `raise_for_status()`'s own text - "401 Client Error: Unauthorized
          for url: https://www.ekahau.cloud/site-management-api/v1/sites" -
          reached the screen and read as a wrong address. The address is
          right: a 401 is the server answering and refusing the cookie. And
          `self.api` was kept, so every retry replayed the same dead cookie
          until the app was restarted."""
        return _session_is_dead(e)

    def _handle_api_error(self, e):
        if self._session_is_dead(e):
            # Dropped so the next call re-validates via try_saved_cookies() /
            # try_browser_cookies() instead of trusting it forever.
            self.api = None
            self._expired = True
            return self.SESSION_EXPIRED
        return redact_urls(e)

    def _api_error(self, e):
        """The error payload for a listing. `sessionExpired` is what the page
        acts on; the message alone would leave it guessing from wording."""
        msg = self._handle_api_error(e)
        out = {"error": msg}
        if self.api is None:
            out["sessionExpired"] = True
        return out

    def status(self):
        connected = self._ensure()
        return {"connected": connected,
                "email": self.api.user_email if self.api else "",
                "outputDir": self.config.get("output_dir", ""),
                # Only while signed out, and only a sentence: the sign-in
                # screen shows it once it has waited a while.
                "detail": "" if connected else session_search_summary()}

    #: What the page header shows for Ekahau Cloud, in four words:
    #: ``connected`` (Ekahau accepted the session in this run), ``saved`` (a
    #: sign-in is on disk and has not been tried yet), ``expired`` (Ekahau
    #: turned one away and nothing has replaced it) and ``none``.
    #:
    #: **This never touches the network.** It runs on every page load and on a
    #: timer, and the Home page promises that Cloud Manager contacts Ekahau
    #: only when told to; a header that phoned Ekahau on every page would
    #: break that promise. It reports what this process already knows. To
    #: find out for certain, `session_check` is the one that asks, and it only
    #: runs when someone presses a button.
    def session_state(self):
        if self.api:
            state = "connected"
        elif self._expired:
            state = "expired"
        elif _saved_session_stamp():
            state = "saved"
        else:
            state = "none"
        return {"state": state,
                "email": (self.api.user_email or "") if self.api else "",
                "verifiedAt": self._verified_at}

    def session_check(self):
        """Ask Ekahau whether the sign-in still works - the one place the page
        header contacts it, run from "Check now" and while waiting for a
        browser sign-in to land. A refused session is dropped and replaced
        from the browser if a fresh one is there; a network that is down says
        so and keeps the session, because a dead network proves nothing about
        the cookie."""
        if self.api:
            if self.api.test_connection():
                self._verified_at = time.time()
                return self.session_state()
            if not self.api.refused:
                out = self.session_state()
                out["unreachable"] = True
                out["detail"] = self.api.failure
                return out
            self.api = None
            self._expired = True
        self._ensure()
        out = self.session_state()
        if out["state"] != "connected":
            out["detail"] = session_search_summary()
        return out

    def open_login(self):
        try:
            if sys.platform == "win32":
                os.startfile(EKAHAU_URL)
            elif sys.platform == "darwin":
                subprocess.Popen(["open", EKAHAU_URL])
            else:
                subprocess.Popen(["xdg-open", EKAHAU_URL])
        except Exception as e:
            return {"error": redact_urls(e)}
        return {"ok": True}

    def forget_login(self):
        """Disconnect this process and remove every persisted Cloud session."""
        global _saved_session_refused
        self.api = None
        self._expired = False
        _saved_session_refused = False
        if not clear_saved_cookies():
            return {"error": "The saved Cloud login could not be completely removed."}
        return {"ok": True}

    def reveal_in_explorer(self, path):
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            _assert_inside(path, od)
            p = Path(path)
            if not p.exists():
                return {"error": "Path not found"}
            # One implementation, in tools/reveal.py - it also carries the
            # fix for Explorer needing /select,<path> as a single argument.
            from tools.reveal import reveal as _reveal
            return _reveal(p)
        except Exception as e:
            return {"error": redact_urls(e)}

    #: The two lists the page works with. `kind` is compared against
    #: "projects" and anything else was treated as sites, so a typo in a delete
    #: meant "delete a site".
    _KINDS = ("projects", "sites")

    def get_data(self, kind):
        if kind not in self._KINDS:
            return {"error": f"Unknown kind: {kind!r}"}
        if not self._ensure():
            return {"error": self.SESSION_EXPIRED, "sessionExpired": True}
        try:
            od = self.config.get("output_dir", "")
            data = build_projects_data(self.api, od) if kind == "projects" else build_sites_data(self.api, od)


            data["currentUser"] = (self.api.user_email or "").strip().lower()
            # The overrides travel with the listing rather than being fetched
            # separately: the row styling, the dashboard counts and the owner
            # filter all read them, and a second round trip means a window
            # where the page has the projects and not the answer to "is this
            # one mine", which is when it would draw the list wrong once.
            data["externalOverrides"] = external_overrides_map()
            return data
        except Exception as e:
            return self._api_error(e)

    def get_duplicates(self):
        if not self._ensure():
            return {"error": self.SESSION_EXPIRED, "sessionExpired": True}
        try:
            od = self.config.get("output_dir", "")
            data = build_duplicates_data(self.api, od)
            #: So the tab can tell his copies from a colleague's: Ekahau only
            #: lets the owner delete, and "Keep newest" kept a colleague's
            #: copy while deleting every one of his.
            data["currentUser"] = (getattr(self.api, "user_email", "")
                                   or "").strip().lower()
            return data
        except Exception as e:
            return self._api_error(e)

    def rename_cloud(self, kind, cloud_id, name):
        if kind not in self._KINDS:
            return {"error": f"Unknown kind: {kind!r}"}
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            return self.api.rename_project(cloud_id, name) if kind == "projects" else self.api.rename_site(cloud_id, name)
        except Exception as e:
            return self._api_error(e)

    def delete_cloud(self, kind, cloud_id):
        if kind not in self._KINDS:
            return {"error": f"Unknown kind: {kind!r}. Nothing was deleted."}
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            return self.api.delete_project(cloud_id) if kind == "projects" else self.api.delete_sites([cloud_id])
        except Exception as e:
            return self._api_error(e)

    def create_site(self, name):
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            return self.api.create_site(name)
        except Exception as e:
            return self._api_error(e)

    def assign_to_site(self, site_id, dataset_id):
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            return self.api.assign_to_site(site_id, dataset_id)
        except Exception as e:
            return self._api_error(e)

    def rename_local(self, path, new_name):
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            _assert_inside(path, od)
            if os.path.normcase(os.path.abspath(str(path))) ==                     os.path.normcase(os.path.abspath(str(od))):
                return {"error": "That is the folder every site lives in "
                                 "- it cannot be renamed from here."}

            if not new_name or new_name in (".", ".."):
                return {"error": "Invalid name"}
            if "/" in new_name or "\\" in new_name or ".." in Path(new_name).parts:
                return {"error": "Name cannot contain path separators or '..'"}
            old = Path(path)
            if old.is_dir():
                new = old.parent / new_name
            else:
                nn = new_name if new_name.lower().endswith(".esx") else new_name + ".esx"
                new = old.parent / nn

            _assert_inside(new, old.parent)
            same = new.exists() and old.exists() and (
                str(old) == str(new) or os.path.samefile(str(old), str(new)))
            if new.exists() and not same:
                return {"error": "A file/folder with that name already exists"}
            old.rename(new)
            repoint_pairings([(str(old), str(new))])
            return {"ok": True, "newPath": str(new)}
        except Exception as e:
            return {"error": redact_urls(e)}

    def delete_local(self, path):
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            _assert_inside(path, od)
            p = Path(path)
            #: The configured folder holds every site. `_assert_inside`
            #: allows a path equal to its root, and nothing in the page sends
            #: it - which is why this is a refusal here and not a prompt
            #: there: the one request that can never be right.
            if os.path.normcase(os.path.abspath(str(p))) ==                     os.path.normcase(os.path.abspath(str(od))):
                return {"error": "That is the folder every site lives in, "
                                 "not a site. Nothing was deleted."}
            if p.is_dir():
                shutil.rmtree(p, onerror=_force_remove)
                #: `_force_remove` swallows what it cannot remove, so
                #: `rmtree` returns normally over a folder it only half
                #: emptied - a file held open by another program is enough.
                #: Reporting that as done told the page, and the merge's
                #: "delete the source folder afterwards" step, that it was
                #: gone. Say what is still there.
                if p.exists():
                    left = [q for q in p.rglob("*") if not q.is_dir()]
                    return {"error": "Part of that folder could not be deleted "
                                     "- %d file%s still there (a file open in "
                                     "another program is the usual reason). "
                                     "The rest was deleted."
                                     % (len(left), "" if len(left) == 1 else "s"),
                            "partial": True, "remaining": len(left)}
            else:
                try:
                    p.unlink()
                except PermissionError:
                    os.chmod(p, stat.S_IWRITE)
                    p.unlink()
            return {"ok": True}
        except Exception as e:
            return {"error": redact_urls(e)}

    def replace_cloud_project(self, esx_path, cloud_project_id, progress_cb=None,
                              overwrite_newer=False, allow_missing_survey_data=False):
        """Put a local .esx up over an existing cloud project.

        "why can't we just automatically delete that first and then upload the
        new one? I mean why do we have to consider that we can only do one
        step at a time?"

        Composing the calls is the answer. **The order is inverted from the way
        he said it, on purpose.** Deleting first means a failed upload leaves
        nothing in the cloud - his local copy survives, but the shared copy
        other people work from is gone and he may not find out until somebody
        asks. Uploading first means a failure leaves a duplicate: visible,
        annoying, and removable in one click. The safer way round, same result.

        So: upload, **verify the new one is really there and really his file**,
        and only then delete the old. Nothing is deleted until the replacement
        is confirmed good.

        Why this is a composition rather than one call. Nothing replaces a
        project's content: `upload/initiate` takes a filename and no project
        id and `commit` takes only the upload id, so that flow can only
        create. `batch/update` does write in place - it is how renaming works -
        but it is JSON, and a project's floor plans are binary images fetched
        from S3 by id during download. A JSON document write cannot carry a
        re-cropped plan, which is exactly what his edits change.

        `overwrite_newer` is the one way past the newer-cloud refusal below,
        and only a confirm naming both dates sends it: he kept an older local
        copy on purpose and wants it to win over later cloud edits.

        Returns a dict that always says what actually happened, step by step.
        """
        if not self._ensure():
            return {"error": "Not connected"}
        if not cloud_project_id:
            return {"error": "No cloud project to replace"}

        try:
            before = {p["id"]: p for p in self.api.get_projects()}
        except Exception as e:
            return {"error": "Could not read the cloud project list: %s" % e}
        old = before.get(cloud_project_id)
        if not old:
            return {"error": "That cloud project is no longer there - "
                             "refresh and try again."}
        old_name = (old.get("name") or "").strip()

        #: **Which side is newer is re-read here, not taken from the client.**
        #: The pull direction has had this since it was written, and says why:
        #: the ledger's `staleness` is a snapshot from when the list was
        #: drawn, and the server wins because it just re-read both. The push
        #: had no such check - not one reference to a date anywhere in this
        #: function - and it is the push that deletes.
        #:
        #: The gap is an ordinary morning: the ledger says local is newer at
        #: 08:55, the cloud copy is saved from Ekahau at 08:58, Local -> Cloud
        #: runs at 09:00. Nothing is kept, and a cloud delete does not come
        #: back.
        #:
        #: Refused *before* the upload, so a refusal does not also leave a
        #: duplicate behind. Both dates are returned so the row can say which
        #: is which rather than only that it declined.
        try:
            fs_mtime = int(Path(esx_path).stat().st_mtime)
        except OSError:
            fs_mtime = 0
        local_internal_mtime = (_esx_meta(Path(esx_path), fs_mtime)
                                .get("internalMtime") or fs_mtime)
        cloud_mtime = _parse_cloud_mtime(old)
        _NEWER_TOLERANCE_S = 60
        #: **The cloud copy changed since the last time the two were the
        #: same, and that is not visible in the dates.** A project edited in
        #: the cloud at 09:00 and locally at 10:00 reads as "local is newer",
        #: and this function then deletes the 09:00 work. The recorded sync
        #: point separates that from an ordinary local edit. It is friction,
        #: not a wall: the same confirm that lifts the newer-cloud refusal
        #: (naming both dates) sends `overwrite_newer`, and a pair this
        #: machine has no record of is `unknown` and is not refused.
        if not overwrite_newer and local_internal_mtime and cloud_mtime:
            moved = _divergence_of(cloud_project_id, esx_path, cloud_mtime,
                                   local_internal_mtime)
            if moved in (sync_state.BOTH_CHANGED, sync_state.CLOUD_CHANGED):
                return {
                    "error": "diverged",
                    "step": "direction",
                    "deletedOld": False,
                    "oldId": cloud_project_id,
                    "divergence": moved,
                    "message": (
                        ("Both your local file and the cloud copy of \"%s\" "
                         "have been changed since they were last the same. "
                         "Replacing the cloud copy would throw its changes "
                         "away, and a cloud delete cannot be undone."
                         if moved == sync_state.BOTH_CHANGED else
                         "The cloud copy of \"%s\" has been changed since it "
                         "was last the same as your local file. Replacing it "
                         "would throw those changes away, and a cloud delete "
                         "cannot be undone.")
                        % (old_name or "that project")
                        + " Nothing was uploaded and nothing was deleted."),
                    "localMtime": local_internal_mtime,
                    "cloudMtime": cloud_mtime,
                }
        #: A missing date is Ekahau not saying, which is not Ekahau saying
        #: newer - a guard that fired on that would refuse his ordinary case.
        if (not overwrite_newer and local_internal_mtime and cloud_mtime
                and cloud_mtime > local_internal_mtime + _NEWER_TOLERANCE_S):
            return {
                "error": "cloud_newer",
                "step": "direction",
                "deletedOld": False,
                "oldId": cloud_project_id,
                "message": ("The cloud copy of \"%s\" has been saved since this "
                            "list was drawn, so it is newer than your local "
                            "file. Replacing it would throw that away, and a "
                            "cloud delete cannot be undone. Nothing was "
                            "uploaded and nothing was deleted."
                            % (old_name or "that project")),
                "localMtime": local_internal_mtime,
                "cloudMtime": cloud_mtime,
            }

        #: **Only proof refuses**, the same three-state reading the share
        #: gates use - and proven somebody else's is refused here,
        #: before the upload, because the last step is a delete Ekahau would
        #: answer 403 to, leaving a duplicate behind. `ownershipBlock` /
        #: `iOwn` in cloud.js is the client half; this is the half that
        #: does not depend on what the page believed when it was drawn.
        #: Not being able to read ownership is not evidence about anyone.
        try:
            state, owner_email = self._ownership([cloud_project_id]).get(
                cloud_project_id, (UNPROVEN, ""))
        except Exception:
            state, owner_email = UNPROVEN, ""
        if state == NOT_MINE:
            return {"error": "\"%s\" belongs to %s, so it cannot be replaced "
                             "from this account - only its owner can delete "
                             "it. Nothing was uploaded and nothing was deleted."
                             % (old_name or "That project",
                                owner_email or "someone else"),
                    "step": "ownership", "deletedOld": False,
                    "oldId": cloud_project_id}

        #: **A file that has lost its survey samples must not silently replace
        #: the project that may still hold them.** The row asked about this
        #: in the page, and the bulk Sync paths did not - so the same file was
        #: refused one way and deleted the cloud project the other. The server
        #: is the one place every route passes, so it asks here; the page
        #: lifts it with a confirm that says what is missing.
        if not allow_missing_survey_data:
            try:
                gaps = int(_esx_meta(Path(esx_path), fs_mtime).get("surveyGaps") or 0)
            except Exception:
                gaps = 0
            if gaps:
                return {
                    "error": "missing_survey_data",
                    "step": "completeness",
                    "deletedOld": False,
                    "oldId": cloud_project_id,
                    "surveyGaps": gaps,
                    "message": ("\"%s\" is missing %d file%s of signal and "
                                "noise samples that its surveys refer to. The "
                                "cloud project may still hold them, and "
                                "replacing it deletes that project for good. "
                                "Nothing was uploaded and nothing was deleted."
                                % (Path(esx_path).stem, gaps,
                                   "" if gaps == 1 else "s")),
                }

        #: Site and shares both come from the dataset listing. The raw
        #: `get_projects()` record carries no `sharedWith`, so reading it
        #: there named nobody, every time.
        site_id = None
        lost = []
        try:
            for entry in self.api.get_dataset_listing():
                if entry.get("id") == cloud_project_id:
                    site_id = entry.get("siteId")
                    lost = _shared_with_in(entry.get("datasetUsers"))
                    break
        except Exception:
            site_id = None

        # ---- 1. upload, into the same site when we know it ---------------
        if progress_cb:
            progress_cb(stage="upload", current=5, total=100,
                        message="Uploading over %s..." % old_name)
        up = self.upload_project(esx_path, site_id=site_id,
                                 progress_cb=_remap_progress(progress_cb, 5, 70))
        if not isinstance(up, dict) or up.get("error"):
            return {"error": (up or {}).get("error", "Upload failed"),
                    "step": "upload", "deletedOld": False,
                    "note": "Nothing was deleted - the old cloud project is "
                            "untouched."}
        uploaded_as = up.get("renamedTo") or Path(esx_path).stem

        # The key this function reads has to be the key the upload writes.
        #
        # It read `id` / `projectId`. `upload_project` has only ever returned
        # the new project under `datasetId` - on all three of its success
        # paths - so this branch fired on every successful upload, and the
        # replace could never have completed for anybody. Not a race, not a
        # stale internal name, not the owner filter: two functions in this
        # file disagreeing about one key.
        #
        # It survived its tests because they replaced `mgr.upload_project`
        # with a stub returning `{"ok": True, "id": "new-1"}` - a shape the
        # real function does not produce. A stub that invents the contract
        # tests the stub.
        new_id = (up.get("datasetId") or up.get("id")
                  or up.get("projectId") or "")

        # And when the upload genuinely could not name it - its own listing
        # poll timed out - ask the listing again rather than giving up on one
        # read. Ekahau's project list is not instantly consistent after a
        # commit, and the cost of being early is a duplicate this tool created
        # and then could not see.
        if not new_id:
            if progress_cb:
                progress_cb(stage="verify", current=72, total=100,
                            message="Waiting for Ekahau to list the upload...")
            internal = ""
            try:
                internal = (_esx_meta(Path(esx_path),
                                      int(Path(esx_path).stat().st_mtime))
                            .get("projectName") or "")
            except Exception:
                internal = ""
            # The upload has just spent its full patience on this same
            # question; one more short look catches a listing that updated
            # in the gap, and a second long wait would only double the stall.
            found = self._await_new_project(
                set(before), esx_path,
                expect_names=(uploaded_as, internal, old_name),
                backoff=self._LISTING_BACKOFF_S)
            new_id = found.get("id") or ""
            if found.get("name"):
                uploaded_as = found["name"]

        if not new_id:
            #: Say where the orphan is and what to do with it, in order. It
            #: was uploaded but never renamed, never filed into the site and
            #: never synced back, so it turns up under Unassigned projects
            #: with the name from inside the file - which can differ from
            #: the filename. And say not to run the replace again: that
            #: uploads a third copy.
            names = [uploaded_as]
            if internal and internal.strip().lower() != uploaded_as.lower():
                names.append(internal.strip())
            return {"error": "The upload finished, but Ekahau has not listed "
                             "the new project yet, so the old one was left "
                             "alone.",
                    "step": "verify", "deletedOld": False,
                    "uploadedAs": uploaded_as, "oldId": cloud_project_id,
                    "note": "Your local file was uploaded, so there are two "
                            "copies in the cloud: the older one (\"%s\") and "
                            "this upload. Do not run the replace again - that "
                            "would add a third. Refresh in a minute. The "
                            "upload will be under Unassigned projects, named "
                            "%s, because it was not renamed or filed into a "
                            "site. Rename it to \"%s\", assign it to the "
                            "site, and only then delete the older one."
                            % (old_name or "the existing project",
                               " or ".join("\"%s\"" % n for n in names),
                               Path(esx_path).stem)}

        #: The id this is about to trust has to be a *new* one. If the listing
        #: handed back the project being replaced - or any project that was
        #: already there - everything below would verify the old copy against
        #: itself and then delete it.
        if new_id == cloud_project_id or new_id in before:
            return {"error": "Ekahau did not report the upload as a new "
                             "project, so the old one was left alone.",
                    "step": "verify", "deletedOld": False,
                    "uploadedAs": uploaded_as, "oldId": cloud_project_id,
                    "note": "Nothing was deleted. Refresh, and check whether "
                            "a second copy appeared before trying again."}

        # ---- 2. verify before destroying anything ------------------------
        if progress_cb:
            progress_cb(stage="verify", current=75, total=100,
                        message="Checking the upload landed...")
        check = self._verify_uploaded(new_id, esx_path)
        if not check.get("ok"):
            return {"error": "The upload could not be verified, so the old "
                             "project was left alone: " + check.get("why", ""),
                    "step": "verify", "deletedOld": False, "newId": new_id,
                    "uploadedAs": uploaded_as, "oldId": cloud_project_id,
                    # Name it. "Something unidentifiable exists" is the one
                    # thing he cannot act on, and it is the report he got.
                    "note": "There are now two copies. The new one is your "
                            "local file, uploaded as \"%s\"; the other is the "
                            "older cloud copy. Nothing was deleted."
                            % uploaded_as}

        #: **The upload must have been read back before the old one goes.** The
        #: listing check above only proves a row exists. Reading the new
        #: project's content back (the sync-back) is what proves the upload
        #: holds the file - a survey whose samples did not make it fails
        #: right there with "failed fetching". That failure was a warning, and
        #: the complete old project was deleted anyway. A duplicate is visible
        #: and removable; a deleted project is not.
        if not (up.get("readBack") or up.get("syncedBack")):
            return {"error": "The new copy uploaded, but its content could not "
                             "be read back from the cloud to check it (%s), so "
                             "the old one was left alone."
                             % (up.get("syncBackError") or "no reason given"),
                    "step": "readback", "deletedOld": False, "newId": new_id,
                    "uploadedAs": uploaded_as, "oldId": cloud_project_id,
                    "note": "There are now two copies: the older cloud "
                            "project (\"%s\") and this upload (\"%s\"). "
                            "Nothing was deleted. Check the new one opens in "
                            "Ekahau Cloud, then delete the older one - or "
                            "delete the new one and try again."
                            % (old_name or "the existing project", uploaded_as)}

        # ---- 3. only now, the old one ------------------------------------
        if progress_cb:
            progress_cb(stage="delete", current=90, total=100,
                        message="Removing the old %s..." % old_name)
        try:
            self.api.delete_project(cloud_project_id)
        except Exception as e:
            # The dangerous silence. Say there are two, and say which is new.
            return {"ok": False, "step": "delete", "deletedOld": False,
                    "newId": new_id, "oldId": cloud_project_id,
                    "error": "The new copy uploaded correctly, but the old one "
                             "could not be removed: %s" % e,
                    "note": "There are now two projects named %s. The newer "
                            "one is the good copy; delete the other when you "
                            "can." % (old_name or "the same thing")}

        if progress_cb:
            progress_cb(stage="done", current=100, total=100, message="Done.")

        # A share is keyed to the project id, and this operation deliberately
        # creates a new project rather than editing the old one in place - so
        # whoever the old copy was shared with loses it, silently, at the
        # moment the replace succeeds. Nothing here re-applies them: sharing
        # people's projects on their behalf is not a side effect an upload
        # should have. It is said instead, with the names, so the loss is
        # visible at the moment it happens rather than when somebody asks
        # why they cannot open it.
        #: A replace makes the two sides identical too, so it records the
        #: same note the pull does - under the **new** id, because this
        #: creates a project rather than writing in place. The old entry is
        #: left for `prune` rather than deleted here: the delete above may
        #: have failed, and forgetting a pair that still exists would be a
        #: fact thrown away to tidy up.
        #:
        #: **Only when the sync-back happened.** Without it the local file is
        #: not the copy Ekahau now holds - it lacks the new project id and
        #: the cloud's dates - so claiming they are in step would be a note
        #: of something that is not true.
        if up.get("syncedBack"):
            try:
                src_p = Path(esx_path)
                fs_m = int(src_p.stat().st_mtime)
                sync_state.record(new_id, str(src_p),
                                  _parse_cloud_mtime(check.get("project") or {})
                                  or fs_m,
                                  _esx_meta(src_p, fs_m).get("internalMtime")
                                  or fs_m,
                                  direction="push",
                                  local_size=_esx_size(src_p))
            except Exception as e:
                applog.note_failure("recording the sync point", e)

        #: `siteId` only when the new project really was filed there; the old
        #: one's site is not where an unassigned upload is.
        out = {"ok": True, "newId": new_id, "oldId": cloud_project_id,
               "name": check.get("name") or old_name,
               "deletedOld": True,
               "siteId": site_id if up.get("assigned") else None,
               "renamedTo": up.get("renamedTo")}
        #: The upload's own partial failures are the replace's too. Dropped,
        #: the replace said "done" over a project left out of its site or a
        #: local file that never received the new id.
        warnings = []
        if up.get("assignError"):
            out["assignError"] = up["assignError"]
            warnings.append(
                "The new copy is in the cloud, but it could not be put in the "
                "old project's site (%s). Assign it to that site in Ekahau "
                "Cloud." % up["assignError"])
        if up.get("syncBackError"):
            out["syncBackError"] = up["syncBackError"]
            warnings.append(
                "The new copy is in the cloud, but it could not be downloaded "
                "back over your local file (%s), so the two are not recorded "
                "as in step. Download it from the cloud before editing it "
                "locally." % up["syncBackError"])
        if not warnings and up.get("warning"):
            warnings.append(up["warning"])
        if warnings:
            out["warning"] = " ".join(warnings)
        if lost:
            out["lostShares"] = lost
            #: Named, because the toast outlives the click and he may be
            #: several files into a bulk run when he reads it: a note that
            #: says "the old copy" leaves him to work out which project.
            out["note"] = ("The old copy of \"%s\" was shared with %d %s. A "
                           "share belongs to the project it was made on, so "
                           "the new copy does not carry them - re-share it "
                           "with %s."
                           % (out["name"], len(lost),
                              "person" if len(lost) == 1 else "people",
                              ", ".join(lost)))
        return out

    # How long to keep asking Ekahau's listing about something we know we
    # just wrote. Short, rising gaps rather than one long sleep: the usual
    # case answers on the first read and costs nothing.
    _LISTING_BACKOFF_S = (0.0, 1.0, 2.0, 3.0, 5.0)

    #: How long to wait for a *new upload* to appear, as opposed to a project
    #: we already know the id of. Ekahau lists a project only after it has
    #: processed the file, and that scales with the file: eleven seconds was
    #: enough for a small survey and not for a large one. The tool then gave
    #: up with the upload sitting in the account unassigned and unrenamed,
    #: the old project untouched, and two copies for him to untangle by hand.
    #: About two and a half minutes in total; the usual case still answers on
    #: the first read and costs nothing.
    _UPLOAD_PATIENCE_S = (0.0, 1.0, 2.0, 3.0, 5.0, 8.0, 10.0, 15.0, 15.0,
                          20.0, 20.0, 30.0, 30.0)

    def _await_new_project(self, before_ids, esx_path, expect_names=(),
                           progress_cb=None, backoff=None):
        """The project this upload created, once the listing admits it exists.

        Only reached when the upload could not name what it made, and the
        alternative is telling him something unidentifiable is in his account.

        **It has to be the right one, because what happens next is a delete.**
        "a project that was not there a minute ago" is not good enough on an
        account other people also write to - the upload of a large file is a
        long window, and taking the first new row would eventually delete his
        old project on the strength of somebody else's new one. So a candidate
        is accepted on evidence:

        * the local file's own internal project id. `upload_project` has
          already downloaded the cloud copy back over it, so the id inside it
          now names the project that was just created. This is positive
          identification and is tried first.
        * failing that, **exactly one** new project, whose name is one we
          expect - what he called the file, or the name Ekahau would have
          taken from inside it.

        Anything else returns nothing, and the caller says so rather than
        guessing. Refusing costs him a duplicate to tidy; guessing costs him
        a project.
        """
        wanted = ""
        try:
            src = Path(esx_path)
            wanted = (_esx_meta(src, int(src.stat().st_mtime))
                      .get("projectId") or "")
        except Exception:
            wanted = ""
        names = {n.strip().lower() for n in expect_names if n and n.strip()}

        waited = 0.0
        for wait in (backoff if backoff is not None
                     else self._UPLOAD_PATIENCE_S):
            if wait:
                time.sleep(wait)
                waited += wait
                if progress_cb:
                    progress_cb(message="Waiting for the cloud listing to "
                                        "show the upload (%ds)…" % int(waited))
            try:
                fresh = [p for p in self.api.get_projects()
                         if p.get("id") not in before_ids]
            except Exception:
                continue
            if not fresh:
                continue
            if wanted:
                # `_esx_meta` lowercases the id it reads out of the .esx and
                # Ekahau's listing does not, so this compares folded or it
                # silently never matches.
                for p in fresh:
                    if (p.get("id") or "").strip().lower() == wanted:
                        return {"id": p.get("id"),
                                "name": (p.get("name") or "").strip(),
                                "how": "the id inside the local file"}
            if len(fresh) == 1:
                p = fresh[0]
                if (p.get("name") or "").strip().lower() in names:
                    return {"id": p.get("id") or "",
                            "name": (p.get("name") or "").strip(),
                            "how": "the only new project, and it is named "
                                   "what we uploaded"}
            # More than one new project, or one we cannot account for: keep
            # looking until the budget runs out, then refuse.
        return {}

    def _verify_uploaded(self, new_id, esx_path):
        """Is the project the upload says it created actually in the listing?

        Scope, stated plainly because the docstring here used to claim more
        than the code does: this confirms **that id is present**. It does not
        compare contents, and it cannot compare the .esx's own internal
        project id against it, because Ekahau assigns a fresh id on upload -
        the local file only carries it after the sync-back, and that is used
        for identification in `_await_new_project`, not here.

        Asked more than once, because a listing that has not caught up yet and
        an upload that failed are the same answer on a single read - and they
        have opposite consequences. Being early used to mean refusing to
        delete a project that was perfectly replaceable, which leaves him with
        the duplicate he fears.
        """
        found = None
        why = "the new project is not in the listing"
        for wait in self._LISTING_BACKOFF_S:
            if wait:
                time.sleep(wait)
            try:
                listing = {p["id"]: p for p in self.api.get_projects()}
            except Exception as e:
                why = "could not re-read the project list (%s)" % e
                continue
            found = listing.get(new_id)
            if found:
                break
        if not found:
            return {"ok": False, "why": why}
        try:
            src = Path(esx_path)
            local_id = _esx_meta(src, int(src.stat().st_mtime)).get("projectId")
        except Exception:
            local_id = ""
        #: `project` is the listing record itself: its date is the cloud
        #: side of the sync point the replace records. Without it the
        #: replace recorded the local file's disk time as the cloud date,
        #: and the next local edit read as both sides changed.
        return {"ok": True, "name": (found.get("name") or "").strip(),
                "localProjectId": local_id, "project": found}


    def _with_patience(self, fn, what):
        """Run `fn`, asking again on a short rising schedule if it raises.

        For the steps that follow an upload: Ekahau lists the new project
        before the site service and the batch download can see it, so the
        first call after an upload is the one most likely to be refused for
        no reason that persists. The last failure is raised, and every earlier
        one is logged so a refusal that needed three tries is still on record.
        """
        last = None
        for wait in self._LISTING_BACKOFF_S:
            if wait:
                time.sleep(wait)
            try:
                return fn()
            except Exception as e:
                last = e
                applog.get_logger().info("%s: attempt refused (%s)", what,
                                         redact_urls(e))
        raise last

    def _record_upload_sync_point(self, new_id, src):
        """Note that the local file and the new cloud project are the same.

        The sync-back has just written the cloud's copy over the local file,
        which is exactly the state `sync_state.record` describes - and the
        replace path already records it. Without this the first upload left no
        note, so the row compared a local file whose dates had just moved
        against a cloud project it had never been paired with, and read as
        changed on one side or the other instead of settled.
        """
        try:
            cloud_m = 0
            try:
                for p in self.api.get_projects():
                    if p.get("id") == new_id:
                        cloud_m = _parse_cloud_mtime(p)
                        break
            except Exception:
                cloud_m = 0
            fs_m = int(src.stat().st_mtime)
            sync_state.record(new_id, str(src),
                              cloud_m or fs_m,
                              _esx_meta(src, fs_m).get("internalMtime") or fs_m,
                              direction="push",
                              local_size=_esx_size(src))
        except Exception as e:
            applog.note_failure("recording the sync point", e)

    def upload_project(self, esx_path, site_id=None, progress_cb=None):
        """Upload .esx to cloud. If site_id given, auto-assign to that site.

        Waits (poll-until-visible, up to ~6s) for Ekahau's project-listing API
        to reflect the new upload before returning. This lets callers refresh
        the UI immediately on success without racing the cloud's propagation.

        IMPORTANT: after the new project appears in the listing, we check
        whether Ekahau's assigned name matches the local filename (minus
        `.esx`). If it doesn't, we rename the cloud project to match.

        Why: Ekahau derives the cloud project's name from `project.json`
        inside the `.esx` (the file's internal `project.name` metadata),
        not from the filename you uploaded. If you copy `Site-A.esx` and
        upload it as `MyNewSurvey.esx`, the cloud project shows up as
        `Site-A` — surprising, and if you upload N copies of the same
        source file with different filenames they all become duplicates
        of the source's name. This rename step makes the cloud reflect
        what the user actually named the file locally.
        """
        if not self._ensure():
            return {"error": "Not connected"}
        od = self.config.get("output_dir", "")
        if not od:
            return {"error": "No local folder is set — pick one first"}
        try:
            _assert_inside(esx_path, od)
        except ValueError as e:
            return {"error": redact_urls(e)}
        try:

            before_ids = {p["id"] for p in self.api.get_projects()}
            #: What the file was when the upload began, for the sync-back
            #: below - see `_fingerprint`. An upload plus the wait for the
            #: listing can run minutes.
            seen_at_start = _fingerprint(esx_path)

            def _remap(cb, lo, hi):
                """Wrap progress_cb to remap 0-100 → lo-hi."""
                if not cb:
                    return None
                def inner(**kw):
                    if "current" in kw:
                        frac = kw["current"] / max(kw.get("total", 100), 1)
                        kw["current"] = int(lo + frac * (hi - lo))
                        kw["total"] = 100
                    cb(**kw)
                return inner

            result = self.api.upload_project(
                esx_path, progress_cb=_remap(progress_cb, 0, 55))
            if isinstance(result, dict) and result.get("error"):
                return result


            #: **Identified on evidence, never on "it was not there a minute
            #: ago".** `_await_new_project` states the rule and the reason it
            #: exists; this used to take `new_ones[0]` instead, which is the
            #: thing that docstring forbids in those words.
            #:
            #: The diff is taken before the upload and read after it, so the
            #: window is as long as a multi-megabyte transfer. On an account
            #: other people also write to, the first new row is as likely to
            #: be a colleague's upload as ours - and what follows renames it
            #: to his filename, files it into his site, downloads it back over
            #: his local .esx, and, when the caller is `replace_cloud_project`,
            #: deletes the project it is supposedly replacing. Refusing costs
            #: a duplicate to tidy; guessing costs a project.
            #:
            #: Both spellings of the name count, because Ekahau names the new
            #: project from `project.json` inside the .esx while the rename
            #: below moves it to the filename - so at this moment it may
            #: legitimately be called either.
            expect = [Path(esx_path).stem]
            try:
                src = Path(esx_path)
                internal = (_esx_meta(src, int(src.stat().st_mtime))
                            .get("projectName") or "")
            except Exception:
                internal = ""
            if internal:
                expect.append(internal)

            found = self._await_new_project(
                before_ids, esx_path, expect_names=expect,
                progress_cb=progress_cb) or {}
            new_id = found.get("id") or None
            new_project = ({"id": new_id, "name": found.get("name") or ""}
                           if new_id else None)


            renamed_to = None
            rename_error = ""
            if new_id and new_project:
                desired_name = Path(esx_path).stem
                cloud_name = (new_project.get("name") or "").strip()
                if desired_name and cloud_name and cloud_name != desired_name:
                    try:
                        if progress_cb:
                            progress_cb(current=62,
                                        message=f"Renaming cloud project → \"{desired_name}\"…")
                        self.api.rename_project(new_id, desired_name)
                        renamed_to = desired_name
                    except Exception as e:
                        #: Carried on from, but said: the cloud keeps the name
                        #: from inside the file, and without a word here that
                        #: looked like the upload having ignored the filename.
                        renamed_to = None
                        rename_error = str(e)
                        applog.note_failure("renaming the uploaded project", e)


            if site_id and new_id:
                try:
                    if progress_cb:
                        progress_cb(current=65,
                                    message="Assigning project to site…")
                    self._with_patience(
                        lambda: self.api.assign_to_site(site_id, new_id),
                        "assigning the uploaded project to its site")
                    ret = {"ok": True, "assigned": True, "siteId": site_id,
                           "datasetId": new_id}
                    if renamed_to:
                        ret["renamedTo"] = renamed_to
                except Exception as e:
                    ret = {"ok": True, "uploaded": True, "datasetId": new_id,
                           "assignError": str(e),
                           "renamedTo": renamed_to,
                           "warning": f"Uploaded but couldn't assign to site: {e}"}
            elif not new_id:


                #: The upload itself succeeded - the file is in the account.
                #: What could not be established is *which* project it is, so
                #: nothing was renamed, nothing was filed into a site, and
                #: nothing was written back over the local file. Say that,
                #: rather than "not yet visible", which invites a retry that
                #: would upload it a second time.
                return {"ok": True, "uploaded": True,
                        "identified": False,
                        "warning": "Uploaded, but the new project could not be "
                                   "identified in the cloud listing — so it has "
                                   "not been renamed, filed into a site, or "
                                   "synced back. Check Ekahau Cloud before "
                                   "uploading it again."}
            else:
                ret = {"ok": True, "uploaded": True, "datasetId": new_id}
                if renamed_to:
                    ret["renamedTo"] = renamed_to
            if rename_error:
                ret["renameError"] = rename_error
                ret.setdefault("warning",
                               "Uploaded, but the cloud project could not be "
                               "renamed to match the file: " + rename_error)

            # ── Sync-back: download the cloud copy over the local file ──
            # The cloud assigns its own project ID and metadata to the
            # uploaded file. Downloading it back makes the local copy
            # byte-identical to the cloud, so future Cloud Manager
            # refreshes see "Same file" instead of a name-only match.
            if new_id:
                try:
                    if progress_cb:
                        progress_cb(current=68,
                                    message="Syncing cloud copy back to local…")

                    #: Ekahau answers the listing before the batch download
                    #: is ready for a project it has only just processed, so a
                    #: first refusal is asked again rather than reported.
                    def _fetch():
                        got = self.api.download_project(
                            new_id, progress_cb=_remap(progress_cb, 68, 96))
                        if isinstance(got, dict) and got.get("error"):
                            raise RuntimeError(got["error"])
                        return got
                    try:
                        dl = self._with_patience(
                            _fetch, "syncing the uploaded project back")
                    except RuntimeError as e:
                        dl = {"error": redact_urls(e)}
                    if isinstance(dl, dict) and dl.get("error"):
                        ret["syncBackError"] = dl["error"]
                        ret.setdefault("warning",
                                       f"Uploaded OK, but sync-back failed: {dl['error']}")
                    else:
                        esx_bytes = dl["esx"]
                        src = Path(esx_path)
                        #: The cloud copy came back, so what was uploaded is
                        #: readable - the proof `replace_cloud_project` waits
                        #: for before it deletes the old project. Whether it
                        #: then goes over the local file is a separate
                        #: question, answered below.
                        ret["readBack"] = True
                        if _fingerprint(src) != seen_at_start:
                            ret["syncBackError"] = (
                                "the local file was saved while it was "
                                "uploading, so it was left as it is")
                            ret.setdefault(
                                "warning",
                                "Uploaded OK, but the local file was saved "
                                "while it was uploading, so the cloud copy "
                                "was not written over it. The local file is "
                                "newer than what was uploaded.")
                        else:
                            if progress_cb:
                                progress_cb(current=97,
                                            message="Replacing local file with cloud copy…")
                            tmp = src.with_suffix(src.suffix + ".wd-syncback.tmp")
                            _bm = _lp()
                            tmp_w, src_w = _bm.write_path(tmp), _bm.write_path(src)
                            try:
                                with open(tmp_w, "wb") as f:
                                    f.write(esx_bytes)
                                os.replace(tmp_w, src_w)
                            except Exception:
                                #: A file open in Ekahau makes the replace
                                #: fail on Windows; the full-size temp file
                                #: used to stay in a synced folder.
                                try:
                                    os.unlink(tmp_w)
                                except OSError:
                                    pass
                                raise
                            _ESX_META_CACHE.pop(str(src), None)
                            _ESX_TYPE_CACHE.pop(str(src), None)
                            ret["syncedBack"] = True
                            self._record_upload_sync_point(new_id, src)
                except Exception as e:
                    applog.note_failure("syncing the uploaded project back", e)
                    ret["syncBackError"] = str(e)
                    ret.setdefault("warning",
                                   f"Uploaded OK, but sync-back failed: {e}")

            if progress_cb:
                progress_cb(current=100, message="Done.")
            return ret
        except Exception as e:
            return {"error": redact_urls(e)}

    def create_local_folder(self, name):
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set — pick one first"}
        try:
            safe = re.sub(r'[<>:"/\\|?*]', '-', name).strip().rstrip('.')
            if '..' in safe or '/' in safe or '\\' in safe:
                return {"error": "Invalid folder name"}
            if not safe:
                return {"error": "Invalid folder name"}
            target = Path(base) / safe
            if target.exists():
                return {"error": "A folder with that name already exists"}
            target.mkdir(parents=True)


            # `create` is Settings → Default subfolders; see
            # folder_organizer._apply_default_subfolders.
            destinations = _get_suite_destinations()
            subfolder_names = [d["name"] for d in destinations if d.get("create", True)]
            for name in subfolder_names:
                (target / name).mkdir(exist_ok=True)
            return {"ok": True, "path": str(target), "subfolders": subfolder_names}
        except Exception as e:
            return {"error": redact_urls(e)}

    def download_project(self, project_id, dest_folder_name, progress_cb=None,
                         on_exists="refuse"):
        """Download a cloud project as an .esx file into a site folder.

        Uses the reverse-engineered batch + imageFiles flow from EkahauAPI
        (see capture_download.js). Refuses to overwrite an existing file
        of the same name — the caller can rename the cloud project first.

        progress_cb forwards through to the API-level download; we tack on
        a final "save to disk" stage after the bytes are in hand.
        """
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set — pick one first"}
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            safe_folder = re.sub(r'[<>:"/\\|?*]', '-', dest_folder_name or '').strip().rstrip('.')
            if not safe_folder or '..' in safe_folder or '/' in safe_folder or '\\' in safe_folder:
                return {"error": "Invalid site folder name"}
            dest_dir = Path(base) / safe_folder
            if dest_dir.exists() and not dest_dir.is_dir():
                return {"error": "Destination is not a folder"}
            _assert_inside(dest_dir, base)

            #: The bytes first, the folder after. The folder was made before
            #: the fetch, so a download that failed - an expired sign-in
            #: above all - left a new, empty site folder behind, which the
            #: list then showed as a local-only site.
            result = self.api.download_project(project_id, progress_cb=progress_cb)
            if isinstance(result, dict) and result.get("error"):
                if result.get("sessionDead"):
                    self.api = None
                    self._expired = True
                    return {"error": self.SESSION_EXPIRED, "sessionExpired": True}
                return {k: v for k, v in result.items() if k != "sessionDead"}
            is_new_folder = not dest_dir.exists()
            if is_new_folder:
                dest_dir.mkdir(parents=True)
                for d in _get_suite_destinations():
                    if d.get("create", True):
                        (dest_dir / d["name"]).mkdir(exist_ok=True)
            esx_bytes = result["esx"]
            proj_name = result["name"]

            safe_name = re.sub(r'[<>:"/\\|?*]', '-', proj_name).strip().rstrip('.')
            if not safe_name.lower().endswith(".esx"):
                safe_name += ".esx"
            target = dest_dir / safe_name
            #: A refusal he can act on.
            #:
            #: This said `'<name>' already exists in <folder>` and stopped -
            #: no path, no options, and nothing downstream able to tell it
            #: apart from a network failure. It is worse than a dead end when
            #: the list has just called the project cloud-only, which happens
            #: when he has marked the pair as not-a-match: the two halves of
            #: the tool then contradict each other and neither offers a way
            #: through.
            #:
            #: `on_exists` is explicit and defaults to refusing. An
            #: unrecognised value refuses too - a typo in a caller must never
            #: become an overwrite.
            replaced = bool(target.exists() and on_exists == "overwrite")
            if target.exists():
                if on_exists == "keepboth":
                    target = _timestamped_path(target, int(time.time()))
                elif on_exists == "overwrite":
                    pass
                elif on_exists == "refuse":
                    return {"error": f"'{safe_name}' already exists in "
                                     f"{safe_folder}",
                            "code": "exists",
                            "existingPath": str(target),
                            "existingName": safe_name,
                            "folder": safe_folder}
                else:
                    return {"error": f"Unknown choice for an existing file: "
                                     f"{on_exists!r}. Nothing was written."}
            _assert_inside(target, dest_dir)
            if progress_cb:
                progress_cb(stage="save", current=97, total=100,
                            message=f"Saving {safe_name} to disk…")
            #: Built beside the target and renamed over it, as
            #: `verify_replace_local` does. Opening the existing .esx with
            #: "wb" truncated it first, so a write that failed partway on
            #: "overwrite" left neither his file nor the cloud's.
            tmp = target.with_name(target.name + ".wd-download.tmp")
            _bm = _lp()
            tmp_w, target_w = _bm.write_path(tmp), _bm.write_path(target)
            try:
                with open(tmp_w, "wb") as f:
                    f.write(esx_bytes)
                os.replace(tmp_w, target_w)
            except Exception:
                try:
                    os.unlink(tmp_w)
                except OSError:
                    pass
                raise
            _ESX_META_CACHE.pop(str(target), None)
            _ESX_TYPE_CACHE.pop(str(target), None)
            #: A download is a sync point like a pull, and it is the usual
            #: start of local work - so without a note here an edit to a
            #: freshly downloaded copy had nothing to be measured against.
            #: The archive carries the cloud's own `project.json`, so the
            #: date inside it is the cloud's date as well.
            try:
                fs_m = int(target.stat().st_mtime)
                inner = _esx_meta(target, fs_m).get("internalMtime") or fs_m
                sync_state.record(project_id, str(target), inner, inner,
                                  direction="download",
                                  local_size=_esx_size(target))
            except Exception as e:
                applog.note_failure("recording the sync point", e)
            if progress_cb:
                progress_cb(stage="done", current=100, total=100,
                            message="Done.")
            #: `replaced` so the caller can say which of the two things
            #: it did - writing a new file and overwriting one are not
            #: the same event to report.
            return {"ok": True, "path": str(target), "name": proj_name,
                    "replaced": replaced, "createdFolder": is_new_folder}
        except Exception as e:
            return {"error": redact_urls(e)}

    def verify_replace_local(self, project_id, local_path, progress_cb=None,
                             overwrite_local=False):
        """Download the cloud project's current content over the local .esx.

        This is what "Cloud newer" means in practice: the cloud copy was edited
        after the local one, and this brings the local file up to date. After it
        runs both files carry the same internal project.json.id, so a pair that
        matched only by name upgrades to "Same file" on the next refresh.

        **No copy of the local file is kept.** The cloud copy is what replaces
        it, so the cloud is the other copy - keeping a third would be a backup
        of a backup. The safe-direction refusal below is what actually
        protects local work, and it is a refusal rather than a copy.

        Safe direction only: refuses if local's internal modifiedAt is
        meaningfully newer than cloud's. Sending local up to an existing cloud
        project is not implemented; the upload flow only creates new projects.

        `overwrite_local` is the one way past those refusals: the caller has
        asked the person, naming both dates, and they chose the cloud copy.
        **Unrecoverable earns friction, not refusal** - a pair where both
        sides changed, or where the local file is the later one, is an
        ordinary state of work, and a guard with no way past it left the
        only route as deleting the local file by hand and downloading again,
        which is this same download with the check removed and no
        confirmation at all. It skips the refusal and the content check; the
        "saved while downloading" check below stays, because that one is
        about a save the person has not seen.

        Returns {"ok": True, "path", "localMtime", "cloudMtime", ...}
        on success, {"error": "local_newer", ...} when the safe direction does
        not apply, or {"error": <msg>} on other failures."""
        if not self._ensure():
            return {"error": "Not connected"}
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set"}
        try:
            _assert_inside(local_path, base)
        except ValueError:
            return {"error": "Local path is outside the configured folder"}

        src = Path(local_path)
        if not src.exists() or not src.is_file():
            return {"error": f"Local file not found: {local_path}"}


        try:
            fs_mtime = int(src.stat().st_mtime)
        except OSError:
            fs_mtime = 0
        local_meta = _esx_meta(src, fs_mtime)
        local_internal_mtime = local_meta.get("internalMtime") or fs_mtime
        seen_at_start = _fingerprint(src)


        expired = {"error": "Ekahau Cloud sign-in has expired. "
                            "Sign in again in your browser, then reconnect."}
        gone = {"error": "That project is no longer in Ekahau Cloud - "
                         "it may have been deleted or unshared. "
                         "Nothing was changed locally."}
        try:
            resp = self.api.get(f"{API_BASE}/{project_id}")
            if resp.status_code in (401, 403):
                return expired
            if resp.status_code == 404:
                return gone
            proj = resp.json()
        except Exception as e:
            # `api.get` raises on an error status, so the checks above never
            # see one: a 404 arrived as "Could not reach Ekahau Cloud: 404
            # Client Error ... for url ...", and a 401 left the dead session in
            # place. The status is read off the exception instead.
            code = getattr(getattr(e, "response", None), "status_code", None)
            if code == 401:
                self.api = None
                self._expired = True
            if code in (401, 403):
                return expired
            if code == 404:
                return gone
            return {"error": f"Could not reach Ekahau Cloud: {redact_urls(e)}. "
                             "Nothing was changed locally."}
        cloud_mtime = _parse_cloud_mtime(proj)
        cloud_name = proj.get("name") or proj.get("title") or ""


        _NEWER_TOLERANCE_S = 60
        #: The date inside is not the only evidence of local work: a file
        #: rewritten since the last sync without that date moving is an edit
        #: all the same, and this is the step that would overwrite it.
        try:
            local_edited = sync_state.edited_in_place(
                sync_state.load().get(str(project_id)), str(src),
                local_internal_mtime, _esx_size(src))
        except Exception:
            local_edited = False
        refusal = None
        #: **Both sides moved since the two were last the same.** Neither date
        #: test below sees it: the cloud copy being later than the local one
        #: is the ordinary "cloud is newer", and it is also exactly what a
        #: pair looks like when the local file was edited *and then* the
        #: cloud copy was. A refusal here is lifted the same way the others
        #: are - by the contents proving the cloud copy holds nothing less.
        divergence = _divergence_of(project_id, src, cloud_mtime,
                                    local_internal_mtime)
        if local_edited:
            refusal = {
                "error": "local_newer",
                "message": ("The local file has been saved since it was last "
                            "synced with the cloud, although the date inside "
                            "it did not change, and it holds changes the "
                            "cloud copy does not. Overwriting it would lose "
                            "that work. Upload local to cloud first, or skip "
                            "this pair."),
                "localMtime": local_internal_mtime,
                "cloudMtime": cloud_mtime,
            }
        elif divergence == sync_state.BOTH_CHANGED:
            refusal = {
                "error": "diverged",
                "message": ("Both this file and the cloud copy have been "
                            "changed since they were last the same, so the "
                            "cloud copy is not simply a newer version of it. "
                            "Downloading would discard the changes made "
                            "here. Nothing was changed. Use Check to see "
                            "what differs, or upload local to cloud if the "
                            "cloud changes are the ones to lose."),
                "localMtime": local_internal_mtime,
                "cloudMtime": cloud_mtime,
            }
        elif local_internal_mtime and cloud_mtime and (local_internal_mtime > cloud_mtime + _NEWER_TOLERANCE_S):
            refusal = {
                "error": "local_newer",
                "message": ("Local file is newer than cloud and holds changes "
                            "the cloud copy does not — overwriting would "
                            "lose them. Upload local to cloud first, or "
                            "skip this pair."),
                "localMtime": local_internal_mtime,
                "cloudMtime": cloud_mtime,
            }


        if progress_cb:
            progress_cb(stage="download", current=5, total=100,
                        message="Downloading cloud copy…")
        try:
            result = self.api.download_project(project_id, progress_cb=progress_cb)
        except Exception as e:
            return {"error": f"Download failed: {e}. Nothing was changed locally."}
        if isinstance(result, dict) and result.get("error"):
            return result
        esx_bytes = result["esx"]

        if refusal and not overwrite_local:
            #: **A date is evidence of local work, not proof of it.** The two
            #: clocks are Ekahau's and this machine's, and a file saved to the
            #: cloud from Ekahau can come back stamped by one while the local
            #: file carries the other - so the local file reads as newer than
            #: a cloud copy holding exactly the same design, and the pull was
            #: refused with "your local copy is the newer one" about a file
            #: with nothing in it the cloud lacks. His way out was to delete
            #: the local file and download again, which is this same pull with
            #: the guard removed by hand. The cloud copy is already in memory,
            #: so the contents settle it: the same design on both sides loses
            #: nothing, and only a local file holding something the cloud does
            #: not is refused. A comparison that cannot be made refuses too -
            #: unknown is not safe.
            from tools import esx_compare
            try:
                verdict = esx_compare.compare_esx(
                    src.read_bytes(), esx_bytes, local_file_stem=src.stem)
            except Exception as e:
                applog.note_failure("comparing before a pull", e)
                return refusal
            if verdict.get("error") or verdict.get("designDiffers"):
                return refusal


        #: **No copy is kept, and that is the decision rather than an
        #: omission.** This replaces a local `.esx` with the copy Ekahau Cloud
        #: is holding, so the cloud *is* the other copy - a backup here would
        #: be a backup of a backup. It only runs when the cloud side is the
        #: newer of the two; the direction that would overwrite newer local
        #: work is refused higher up, by name.
        #: **Decided at the top, written here - after a whole download.** A
        #: save from Ekahau in between is newer than anything the checks above
        #: looked at, and the replace below would put the older cloud copy
        #: over it. The file itself is compared, not its internal date: the
        #: date is what a save may leave alone.
        if _fingerprint(src) != seen_at_start:
            return {"error": "The local file was saved while the cloud copy "
                             "was downloading, so it was left alone. Nothing "
                             "was changed - look at it again before "
                             "downloading."}
        tmp = src.with_suffix(src.suffix + ".wd-verify.tmp")
        #: Same length problem as the rename path - see `longpath.write_path`.
        _bm = _lp()
        tmp_w, src_w = _bm.write_path(tmp), _bm.write_path(src)
        try:
            if progress_cb:
                progress_cb(stage="save", current=95, total=100,
                            message="Replacing local file…")
            with open(tmp_w, "wb") as f:
                f.write(esx_bytes)
            os.replace(tmp_w, src_w)
        except OSError as e:
            try:
                os.unlink(_bm.write_path(tmp))
            except OSError:
                pass
            return {"error": "Write failed, local file untouched. "
                             + _bm.describe_failure(e, tmp)}


        _ESX_META_CACHE.pop(str(src), None)
        _ESX_TYPE_CACHE.pop(str(src), None)

        new_fs_mtime = int(src.stat().st_mtime)
        new_meta = _esx_meta(src, new_fs_mtime)

        #: The two sides are identical as of this moment, which is the only
        #: thing worth recording. Everything downstream that wants to say
        #: "both of you changed it" compares against this pair of numbers.
        #: A failure to write the note must not fail the download that
        #: already succeeded - the pair simply reads `unknown` next time,
        #: which is where it started.
        try:
            sync_state.record(project_id, str(src), cloud_mtime,
                              new_meta.get("internalMtime") or new_fs_mtime,
                              direction="pull", local_size=_esx_size(src))
        except Exception as e:
            applog.note_failure("recording the sync point", e)

        if progress_cb:
            progress_cb(stage="done", current=100, total=100, message="Done.")
        return {
            "ok": True,
            "path": str(src),
            "newProjectId": new_meta.get("projectId"),
            "cloudProjectId": project_id,
            "cloudName": cloud_name,
            "localMtime": local_internal_mtime,
            "cloudMtime": cloud_mtime,
            "newLocalMtime": new_meta.get("internalMtime") or new_fs_mtime,
        }


    def set_internal_project_name(self, local_path, new_name, progress_cb=None):
        """Rewrite the project name stored *inside* a local .esx.

        There are three names on a row and only two of them are visible.
        Renaming the file on disk does not touch `project.json`, so after
        renaming a fleet of projects to a new convention every one of them
        reports a difference over a field he cannot see, for ever. This is the
        fix for that, and without it the comparison just produces a permanent
        complaint.

        Only `project.name` and `project.title` change. Every other member is
        copied across byte for byte, in its original order, so the archive is
        the same project with a corrected label - not a re-save.

        Nothing is copied aside first: the rebuild is written to a temp file
        and renamed over the top, so the archive is never half-replaced, and
        the one field being corrected is the name the cloud also holds.
        """
        if not new_name or not str(new_name).strip():
            return {"error": "No name given"}
        new_name = str(new_name).strip()

        src = self._local_esx(local_path)
        if isinstance(src, dict):
            return src

        seen = {}

        def _rename(proj, doc):
            seen["old"] = (proj.get("name") or proj.get("title") or "").strip()
            if seen["old"] == new_name:
                return False
            proj["name"] = new_name
            if "title" in proj:
                proj["title"] = new_name
            return True

        size_before = _esx_size(src)
        out = _rewrite_project_json(src, _rename)
        if out.get("error"):
            return out
        if out.get("unchanged"):
            return {"ok": True, "unchanged": True, "name": new_name,
                    "path": str(src)}
        self._note_name_write(src, size_before)
        return {"ok": True, "path": str(src), "name": new_name,
                "previousName": seen.get("old", "")}

    def _note_name_write(self, src, size_before):
        """Keep the sync record describing a file whose name was just written.
        The write has succeeded, so a failure here is logged and carried on
        from."""
        try:
            sync_state.note_name_write(str(src), size_before, _esx_size(src))
        except Exception as e:
            applog.note_failure("carrying the sync record over a name write", e)

    def _cloud_project_record(self, project_id):
        return next((p for p in self.api.get_projects()
                     if str(p.get("id")) == project_id), None)

    def copy_name_to_cloud(self, local_path, cloud_project_id,
                           progress_cb=None):
        """Give a cloud project the name its local .esx carries on disk - the
        way to carry a rename made in Explorer or Finder up to the cloud.

        **One action has to finish the job.** The name is written inside the
        file, the file takes the cloud's new date, and what was found is
        recorded, so the row asks for nothing afterwards.

        Ekahau moves a project's modified date when it is renamed, and that
        date is how this tool reads which copy is newer. So the local file may
        take the new date only where nothing can be hidden by it: the pair was
        already in step, or the cloud copy is fetched and its design proves to
        be the same as the file's. A pair in step that also shares Ekahau's id
        needs no download; any other is compared, because without that its row
        goes on asking.

        Where the designs differ the rename is not the whole answer:

        * cloud newer - renamed, the date is left alone, and the difference is
          recorded for the row to show;
        * local newer - refused. The rename would date the cloud copy later
          than the local work, and the row would then offer to download the
          older design over it. Replacing the cloud copy sends the file up
          under its new name.

        All of it is read here, from both sides, never taken from the page.
        """
        if not self._ensure():
            return {"error": "Not connected"}
        src = self._local_esx(local_path)
        if isinstance(src, dict):
            return src
        new_name = src.stem.strip()
        pid = str(cloud_project_id or "")
        try:
            before = self._cloud_project_record(pid)
        except Exception as e:
            return self._api_error(e)
        if not before:
            return {"error": "That cloud project is no longer in the list, so "
                             "nothing was renamed. Refresh and try again."}

        #: The same window `build_matches` calls in step.
        tolerance = 60
        cloud_m = _parse_cloud_mtime(before)
        seen_at_start = _fingerprint(src)
        fs_m = int(src.stat().st_mtime)
        meta = _esx_meta(src, fs_m)
        local_m = meta.get("internalMtime") or fs_m
        size_before = _esx_size(src)
        pairs = sync_state.load()
        entry = pairs.get(pid)
        verdict = sync_state.classify(entry, cloud_m, local_m, str(src),
                                      size_before)
        cloud_newer = bool(cloud_m) and cloud_m > local_m + tolerance
        local_ahead = not cloud_newer and (
            (bool(cloud_m) and local_m > cloud_m + tolerance)
            or sync_state.edited_in_place(entry, str(src), local_m, size_before)
            or verdict == sync_state.LOCAL_CHANGED)
        in_step = (bool(cloud_m) and abs(cloud_m - local_m) <= tolerance
                   and not local_ahead and verdict != sync_state.BOTH_CHANGED)
        stored = sync_state.comparison_for(
            pairs, pid, str(src), cloud_m, local_m, size_before)

        old_name = (before.get("name") or before.get("title") or "").strip()
        if old_name == new_name:
            out = self.set_internal_project_name(str(src), new_name)
            if out.get("error"):
                return out
            return {"ok": True, "unchanged": True, "name": new_name}

        found = None
        if not in_step or (meta.get("projectId") or "") != pid.strip().lower():
            found = self._compare_with_download(src, pid, progress_cb)
            #: The download takes long enough for a save from Ekahau to land.
            if _fingerprint(src) != seen_at_start:
                return {"error": "The local file was saved while the cloud copy "
                                 "was downloading, so nothing was renamed. Try "
                                 "again."}
        #: Surveys short of samples are not proof, however alike they look.
        same = bool(found) and not found.get("designDiffers") \
            and not found.get("surveyDataIncomplete")

        if local_ahead and not same:
            if found is None:
                why = ("the cloud copy could not be fetched to see whether "
                       "anything else differs")
            else:
                why = "it holds changes the cloud copy does not"
                try:
                    sync_state.record_comparison(
                        pid, str(src), cloud_m, local_m, found,
                        local_size=size_before)
                except Exception as e:
                    applog.note_failure("recording a comparison", e)
            return {"error": "Not renamed: the local copy of \"%s\" is newer "
                             "than the cloud copy, and %s. Use Local newer · "
                             "replace cloud on the row, which sends the file up "
                             "under its new name." % (new_name, why)}

        try:
            self.api.rename_project(pid, new_name)
        except Exception as e:
            return self._api_error(e)

        #: May the local file take the cloud's new date?
        align = same or in_step
        #: The date is the one the listing shows beside the new name.
        iso, new_cloud_m, warning = "", 0, ""
        for wait in self._LISTING_BACKOFF_S:
            if wait:
                time.sleep(wait)
            try:
                after = self._cloud_project_record(pid)
            except Exception as e:
                applog.note_failure("reading the renamed project", e)
                continue
            if after and (after.get("name") or "").strip() == new_name:
                iso = ((after.get("history") or {})
                       .get("modifiedAt") or "").strip()
                new_cloud_m = _parse_cloud_mtime(after)
                break
        if align and not iso:
            warning = ("\"%s\" was renamed in the cloud, but its new date could "
                       "not be read, so the row may show the cloud copy as "
                       "newer. Only the name changed." % new_name)
        elif not align and found is None:
            warning = ("\"%s\" was renamed in the cloud. The cloud copy could "
                       "not be fetched to see whether the two match, so the row "
                       "still shows it as newer." % new_name)

        def _align(proj, doc):
            changed = False
            for key in ("name", "title"):
                if (key == "name" or key in proj) and proj.get(key) != new_name:
                    proj[key] = new_name
                    changed = True
            if align and iso:
                history = proj.get("history")
                if not isinstance(history, dict):
                    history = proj["history"] = {}
                if history.get("modifiedAt") != iso:
                    history["modifiedAt"] = iso
                    changed = True
            return changed

        out = _rewrite_project_json(src, _align)
        if out.get("error"):
            return {"ok": True, "name": new_name, "warning":
                    "The cloud project is now \"%s\", but the local file could "
                    "not be updated: %s" % (new_name, out["error"])}

        if align and iso:
            local_after = new_cloud_m
            try:
                os.utime(src, (new_cloud_m, new_cloud_m))
            except OSError as e:
                applog.note_failure("setting the renamed file's date", e)
        else:
            local_after = local_m
            self._note_name_write(src, size_before)

        if iso:
            try:
                size = _esx_size(src)
                #: Recorded as the same only where that was proved, or was
                #: already on record. A rename proves nothing by itself.
                if align and (same or verdict == sync_state.IN_SYNC):
                    sync_state.record(pid, str(src), new_cloud_m, local_after,
                                      direction="rename", local_size=size)
                keep = None
                if same:
                    #: Anything outside `project.json` that differs is
                    #: bookkeeping, and is not called an exact match.
                    exact = all(d.get("member") == "project.json"
                                for d in found.get("differences") or [])
                    keep = {"identical": exact, "designDiffers": False,
                            "renamedOnly": False, "nameState": "same",
                            "summary": "Identical - the cloud copy matches your "
                                       "local file." if exact else
                                       "Same design - the names now match."}
                elif found and found.get("designDiffers"):
                    keep = dict(found, renamedOnly=False, nameState="same")
                elif align and stored and stored.get("designDiffers"):
                    #: A difference found earlier is still there afterwards.
                    keep = stored
                if keep:
                    sync_state.record_comparison(
                        pid, str(src), new_cloud_m, local_after, keep,
                        local_size=size)
            except Exception as e:
                applog.note_failure("recording the renamed pair", e)

        if progress_cb:
            progress_cb(stage="done", current=100, total=100, message="Done.")
        result = {"ok": True, "name": new_name, "previousName": old_name}
        if warning:
            result["warning"] = warning
        return result

    def _compare_with_download(self, src, project_id, progress_cb=None):
        """How the cloud copy differs from the file, or None where that could
        not be found out. Writes nothing."""
        from tools import esx_compare
        if progress_cb:
            progress_cb(stage="download", current=5, total=100,
                        message="Checking the cloud copy against your file…")
        try:
            got = self.api.download_project(
                project_id, progress_cb=_remap_progress(progress_cb, 5, 85))
            if got.get("error"):
                raise ValueError(got["error"])
            result = esx_compare.compare_esx(src.read_bytes(), got["esx"],
                                             local_file_stem=src.stem)
            if result.get("error"):
                raise ValueError(result["error"])
        except Exception as e:
            applog.note_failure("comparing before a rename", e)
            return None
        return result

    def _local_esx(self, local_path):
        """Resolve a caller-supplied path to a local .esx we are allowed to
        touch, or return the error dict to hand straight back.

        The containment check is the point. `_assert_inside` is what stops a
        path from the page naming a file outside the configured folder, and
        every writer needs it - so it lives in one place rather than being
        re-typed at each one.
        """
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set"}
        try:
            _assert_inside(local_path, base)
        except ValueError:
            return {"error": "Local path is outside the configured folder"}
        src = Path(local_path)
        if not src.is_file():
            return {"error": "Local file not found: %s" % local_path}
        return src

    def compare_with_cloud(self, local_path, cloud_project_id,
                           progress_cb=None, cloud_mtime=None,
                           data_only=False, with_values=False):
        """Is the cloud copy actually different, or only differently dated?

        "I don't know why we can't just compare a local file with the cloud
        file ... seems like basic engineering, man." It is, and what had been
        holding it up was aimed at the wrong target: the cloud does not serve a
        stored ZIP - `download_project` assembles one - so two downloads of an
        unchanged project need not be byte-identical, and a local .esx is
        deflated where the cloud stores uncompressed. That rules out hashing
        the *archive*. It says nothing about the *contents*.

        So this downloads the cloud copy and compares member by member, after
        normalising away the fields that move when the design does not.

        **It writes nothing, anywhere.** The cloud copy is bytes in memory and
        `zipfile` reads a `BytesIO`, so no extracted copy of a live project
        ever reaches disk - and none can be left behind if this raises. Twenty
        seven extracted copies were found sitting in a temp folder earlier
        today; that is the failure mode being designed out rather than
        cleaned up after.

        Read-only in both directions. This is a diagnostic: it never touches
        the local file and never writes to the cloud.
        """
        from tools import esx_compare

        if not self._ensure():
            return {"error": "Not connected"}
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set"}
        try:
            _assert_inside(local_path, base)
        except ValueError:
            return {"error": "Local path is outside the configured folder"}
        src = Path(local_path)
        if not src.is_file():
            return {"error": "Local file not found: %s" % local_path}
        if not cloud_project_id:
            return {"error": "No cloud project to compare against"}

        try:
            local_bytes = src.read_bytes()
        except OSError as e:
            return {"error": "Could not read the local file: %s" % e}

        if progress_cb:
            progress_cb(stage="download", current=5, total=100,
                        message="Fetching the cloud copy to compare\u2026")
        try:
            got = self.api.download_project(
                cloud_project_id, progress_cb=_remap_progress(progress_cb, 5, 85),
                **({"data_only": True} if data_only else {}))
        except Exception as e:
            return {"error": "Could not fetch the cloud copy: %s" % redact_urls(e),
                    "sessionDead": _session_is_dead(e)}
        if isinstance(got, dict) and got.get("error"):
            return got

        if progress_cb:
            progress_cb(stage="compare", current=90, total=100,
                        message="Comparing contents\u2026")
        result = esx_compare.compare_esx(local_bytes, got["esx"],
                                         local_file_stem=src.stem,
                                         data_only=data_only,
                                         with_values=with_values)
        if progress_cb:
            progress_cb(stage="done", current=100, total=100, message="Done.")
        result["cloudProjectId"] = cloud_project_id
        result["path"] = str(src)

        # Keep the answer. Without this the verdict lived in the page and
        # nowhere else, so a reload asked him the same question again and
        # discarded a comparison that had downloaded the whole cloud project
        # to reach it.
        #
        # The local date is the one the list is built from -
        # `history.modifiedAt` inside the .esx, falling back to the
        # filesystem - because a fingerprint written against a different
        # number than the list reads would never match and the memory would
        # silently never work.
        #
        # The cloud date comes from the caller: it is the value the row was
        # built with, and the question this record answers is "has either
        # side moved since then". Without one there is nothing to invalidate
        # against, so nothing is stored rather than something that cannot be
        # retired.
        try:
            fs_mtime = int(src.stat().st_mtime)
        except OSError:
            fs_mtime = 0
        local_mtime = _esx_meta(src, fs_mtime).get("internalMtime") or fs_mtime
        result["localMtime"] = local_mtime
        if cloud_mtime:
            try:
                sync_state.record_comparison(
                    cloud_project_id, str(src), cloud_mtime, local_mtime,
                    result, local_size=_esx_size(src))
                result["checkedAt"] = int(time.time())
            except Exception as exc:
                # A comparison he can read now matters more than a record of
                # it, so a store that will not write is logged and skipped.
                applog.note_failure("recording a comparison", exc)
        return result

    def list_shares(self, project_id):
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id:
            return {"error": "projectId required"}
        try:
            result = self.api.list_project_shares(project_id)
            users = (result or {}).get(project_id, [])
            return {"ok": True, "users": users}
        except Exception as e:
            return {"error": redact_urls(e)}

    def add_share(self, project_id, email, role="READ_USER"):
        """One recipient. Kept because callers and tests use it; it delegates."""
        out = self.add_shares(project_id, [email], role)
        if out.get("error"):
            return out
        first = (out.get("results") or [{}])[0]
        return {"ok": True, "email": first.get("email", ""),
                "message": first.get("message", ""),
                "results": out.get("results", [])}

    def add_shares(self, project_id, emails, role="READ_USER"):
        """Several recipients, in one request, reported one by one.

        Ekahau's endpoint has always taken `emailAddresses` as an array - the
        one-at-a-time limit was ours, in the form. So this is a single call
        rather than a loop, and nothing here has to pretend a sequence of
        requests was atomic.

        It also answers per recipient, in `responsePerEmailAddress`, which is
        what makes honest reporting possible: "shared with two of three, and
        here is which one did not" rather than one verdict covering everybody.
        """
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id:
            return {"error": "projectId is required"}

        wanted, invalid = [], []
        for raw in (emails or []):
            for candidate in share_recipients.split_addresses(str(raw)):
                if share_recipients.looks_like_email(candidate):
                    if candidate not in wanted:
                        wanted.append(candidate)
                elif candidate not in invalid:
                    invalid.append(candidate)
        if not wanted:
            return {"error": "No valid email address to share with."}

        try:
            r = self.api.bulk_add_shares([project_id], wanted, role)
        except Exception as e:
            return {"error": redact_urls(e)}

        per_email = {}
        for row in (r or []):
            if isinstance(row, dict):
                per_email.update(row.get("responsePerEmailAddress") or {})

        results, succeeded = [], []
        for email in wanted:
            message = per_email.get(email, "")
            # Ekahau reports a per-address problem as text against that
            # address. An empty entry is the quiet success case, which is what
            # the single-recipient path has always treated it as. Anything it
            # says that we do not recognise is `unknown` - reported as not
            # shared, with its words kept, rather than rounded to yes.
            verdict = share_message_verdict(message)
            ok = verdict == "ok"
            results.append({"email": email, "ok": ok, "verdict": verdict,
                            "message": message})
            if ok:
                succeeded.append(email)
        for email in invalid:
            results.append({"email": email, "ok": False,
                            "message": "That does not look like an email address."})

        if succeeded:
            _remember_recipients(succeeded)

        return {"ok": bool(succeeded), "results": results,
                "shared": succeeded, "invalid": invalid}


    def remove_share(self, project_id, email):
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id or not email:
            return {"error": "projectId and email are required"}
        try:
            r = self.api.remove_project_share(project_id, email.strip().lower())

            first = (r or [{}])[0] or {}
            if first.get("success") is False:
                return {"error": first.get("message") or "Remove failed"}
            return {"ok": True, "email": email}
        except Exception as e:
            return {"error": redact_urls(e)}


    def _ownership(self, project_ids):
        """{project id: (state, owner email)} for a batch.

        **Only a strong source may refuse.** The dataset listing and the
        share list each carry an explicit OWNER row, and either of them
        naming somebody else is proof. `history.createdBy` is not proof -
        ownership can be transferred and the creator does not move with it -
        so it may confirm that a project is mine and may never conclude that
        it is not.

        The listing is asked first and covers the whole account in two calls.
        The share endpoint is the fallback for the few it cannot place,
        rather than the first question asked about every project: it is one
        request each, and for an unshared project it answers nothing, which
        is what made the old gate refuse the entire "not shared" filter.
        """
        me = (self.api.user_email or "").strip().lower()
        try:
            listing = cloud_owner_map(self.api)
        except Exception:
            listing = {}

        out = {}
        for pid in project_ids:
            owner, created_by = listing.get(pid, ("", ""))
            if not me:
                #: Not knowing who we are is not evidence about anyone else.
                out[pid] = (UNPROVEN, owner)
                continue
            if not owner and created_by and created_by == me:
                #: He made it and nothing contradicts that. Asking the share
                #: endpoint could only confirm what is already decided, and
                #: it is one request per project - thirty of them, for his
                #: thirty unshared files, every one answering nothing.
                out[pid] = (OWNED, created_by)
                continue
            if not owner:
                #: Worth a request only here, where it is the one source
                #: that could still prove the project is somebody else's.
                try:
                    raw = self.api.list_project_shares(pid) or {}
                    rows = raw.get(pid, []) if isinstance(raw, dict) else []
                    owner = owner_in(rows)
                except Exception:
                    owner = ""
            if owner:
                out[pid] = (OWNED if owner == me else NOT_MINE, owner)
            else:
                out[pid] = (UNPROVEN, "")
        return out

    def bulk_share(self, project_ids, emails, role="READ_USER",
                   share_with_group=False, group_id=None,
                   group_name="", group_role="READ_USER"):
        """Batch-share a set of projects with a set of emails and/or the
        user's sharing group. Returns per-project results so the frontend
        can surface partial failures without pretending everything worked.

        Guards non-owned projects out (Ekahau would reject anyway, but a
        pre-check gives clearer messaging than a 403 aggregate)."""
        if not self._ensure():
            return {"error": "Not connected"}
        project_ids = [p for p in (project_ids or []) if p]
        if not project_ids:
            return {"error": "No projects selected"}
        # The same splitter the single-project path uses, so a list pasted
        # into the bulk form behaves identically to one pasted into the other.
        parsed = []
        for raw in (emails or []):
            for candidate in share_recipients.split_addresses(str(raw)):
                if share_recipients.looks_like_email(candidate) and candidate not in parsed:
                    parsed.append(candidate)
        emails = parsed
        if not emails and not share_with_group:
            return {"error": "Provide at least one email or enable group share"}
        my_email = (self.api.user_email or "").strip().lower()


        #: **Only a proven owner may refuse.** Anything this cannot place is
        #: attempted: Ekahau answers 403 for a project that is not ours, and
        #: a refusal he can read and retry is better than a control that
        #: quietly did nothing. The opposite reading is what withheld thirty
        #: of his own projects from him.
        owned_ids, skipped, unproven = [], [], []
        for pid, (state, owner_email) in self._ownership(project_ids).items():
            if state == NOT_MINE:
                skipped.append({"projectId": pid, "owner": owner_email,
                                "reason": f"Owned by {owner_email}"})
                continue
            owned_ids.append(pid)
            if state == UNPROVEN:
                unproven.append(pid)

        #: `project_ids` order, not dictionary order - the page pairs these
        #: back up with the rows it sent and a reshuffle reads as a bug.
        owned_ids = [p for p in project_ids if p in set(owned_ids)]

        #: `ownedIds` so the page can name the projects in the result. It
        #: holds the names; sending them here only to send them back would be
        #: a second copy to keep in step. `unprovenIds` is the honest part of
        #: the count: attempted, not confirmed.
        results = {"skipped": skipped, "ownedCount": len(owned_ids),
                   "ownedIds": list(owned_ids),
                   "unprovenIds": list(unproven),
                   "unprovenCount": len(unproven)}
        if not owned_ids:
            return {"error": "Every selected project belongs to someone else",
                    **results}


        if emails:
            try:
                raw = self.api.bulk_add_shares(owned_ids, emails, role)
                #: Ekahau answers per address, in `responsePerEmailAddress`,
                #: and this threw the answer away and reported the addresses
                #: *he typed* as the addresses added. So one rejected
                #: recipient in five was invisible, and the rejected address
                #: was then written into Recent Recipients - which is the one
                #: thing that store exists to avoid. The single-project path
                #: has parsed this since the sharing audit; the bulk path
                #: never did, which is the row-works-bulk-does-not shape
                #: again.
                per_email = {}
                for row in (raw or []):
                    if isinstance(row, dict):
                        per_email.update(row.get("responsePerEmailAddress") or {})

                per_recipient, succeeded = [], []
                for email in emails:
                    message = per_email.get(email, "")
                    verdict = share_message_verdict(message)
                    ok = verdict == "ok"
                    per_recipient.append({"email": email, "ok": ok,
                                          "verdict": verdict,
                                          "message": message})
                    if ok:
                        succeeded.append(email)

                results["recipients"] = per_recipient
                #: Only the ones Ekahau accepted. Kept under the same key the
                #: page has always read, so a partial run names the people who
                #: actually got access rather than everybody on the list.
                results["emailsAdded"] = succeeded
                results["emailsRefused"] = [r["email"] for r in per_recipient
                                            if not r["ok"]]
                results["role"] = role
                #: Remembering an address Ekahau refused would offer it back
                #: next time as though it had worked.
                if succeeded:
                    _remember_recipients(succeeded)
            except Exception as e:
                results["emailError"] = redact_urls(e)


        if share_with_group and group_id:
            try:
                group_dto = {
                    "userGroupId": group_id,
                    "userGroupName": group_name or "My Sharing Group",
                    "role": group_role,
                }
                self.api._write(
                    "PUT", "/shareapi/v1/projects/users/toggle-userGroup", {
                    "projectIds": owned_ids,
                    "projectUserGroupDto": {**group_dto, "toggleGroupShare": False},
                })
            except Exception as e:
                results["groupError"] = str(e)
            else:
                #: OFF went through, so a failure from here on leaves these
                #: projects with no group share at all - which may be less
                #: than they had before he pressed anything. Say so by name.
                try:
                    r = self.api._write(
                        "PUT", "/shareapi/v1/projects/users/toggle-userGroup", {
                        "projectIds": owned_ids,
                        "projectUserGroupDto": {**group_dto, "toggleGroupShare": True},
                    })
                    results["groupShared"] = True
                    results["groupRole"] = group_role
                    results["groupStatus"] = r.status_code
                except Exception as e:
                    results["groupError"] = self._group_share_lost_message(
                        owned_ids, group_role, e)
                    results["groupUnsharedIds"] = list(owned_ids)

        #: **`ok` means something happened.** Every failure above is caught
        #: into `emailError` / `groupError`, and this used to set `ok: True`
        #: regardless and never set `error` - which is the only key the page
        #: tests. A rate-limited or rejected bulk share therefore toasted
        #: "Shared with A and B on 8 projects", naming everyone, having shared
        #: with nobody.
        #:
        #: Both halves asked for and both refused is a failure, and says so.
        #: One of two working is a partial, which keeps `ok` and carries the
        #: error alongside so the page can show it.
        wanted_email = bool(emails)
        wanted_group = bool(share_with_group and group_id)
        #: A request that raised is a failure, and so is one that came back
        #: cleanly having refused every address - Ekahau reports that per
        #: recipient rather than as a status, so nothing above would have
        #: noticed. Without this the "nothing worked" test only ever saw
        #: transport errors, and five refusals in five read as a success.
        email_failed = wanted_email and (
            "emailError" in results or not results.get("emailsAdded"))
        if (wanted_email and "emailError" not in results
                and not results.get("emailsAdded")):
            refused = results.get("emailsRefused") or []
            results["emailError"] = (
                "Ekahau did not accept " + (
                    refused[0] if len(refused) == 1
                    else "%d of the addresses" % len(refused)))
        group_failed = wanted_group and "groupError" in results
        nothing_worked = ((email_failed or not wanted_email)
                          and (group_failed or not wanted_group))
        if nothing_worked:
            why = results.get("emailError") or results.get("groupError") or "unknown"
            return {"error": "Nothing was shared: %s" % why, **results}
        results["ok"] = True
        return results


    def transfer_ownership(self, project_id, new_owner_email):
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id:
            return {"error": "projectId required"}
        if not new_owner_email or "@" not in new_owner_email:
            return {"error": "Valid new-owner email required"}
        new_owner_email = new_owner_email.strip().lower()
        try:


            raw = self.api.list_project_shares(project_id) or {}
            shares = raw.get(project_id, []) if isinstance(raw, dict) else []
            owner = next((u for u in shares if (u.get("role") or "").upper() == "OWNER"), None)
            if not owner:
                return {"error": "Could not determine current owner"}
            current_owner_email = (owner.get("username") or "").strip().lower()
            if not current_owner_email:
                return {"error": "Current owner has no email on record"}
            if current_owner_email == new_owner_email:
                return {"error": f"{new_owner_email} is already the owner"}


            my_email = (self.api.user_email or "").strip().lower()
            if my_email and my_email != current_owner_email:
                return {"error": f"Only the owner ({current_owner_email}) can transfer this project"}
            result = self.api.transfer_ownership(project_id, current_owner_email, new_owner_email)
            #: **An empty body on a 2xx is Ekahau agreeing.** This endpoint
            #: answers with no body, so `.get(project_id)` was `None` and a
            #: transfer that had *happened* - and that this tool cannot undo -
            #: was announced as a failure. The armed button stayed on screen,
            #: and pressing it again reported "Only the owner can transfer this
            #: project", because by then that was true. Every other write
            #: helper in this file already allows for the empty body; this one
            #: did not. The body may also be a list, which used to raise
            #: `AttributeError` and surface as one.
            status_code = result.get("status") if isinstance(result, dict) else None
            body = result.get("result") if isinstance(result, dict) else None
            per_project = body.get(project_id) if isinstance(body, dict) else None
            http_ok = not isinstance(status_code, int) or 200 <= status_code < 300
            if http_ok and (per_project == "SUCCESS" or not per_project):
                return {"ok": True,
                        "message": f"Ownership transferred to {new_owner_email}",
                        "previousOwner": current_owner_email,
                        "newOwner": new_owner_email}

            return {"error": f"Transfer failed: {per_project or result}"}
        except Exception as e:
            return {"error": redact_urls(e)}


    def get_my_group(self, group_name="My Sharing Group"):
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            group = self.api.get_user_group(group_name)
            if not group:
                return {"ok": True, "group": None,
                        "message": f"No group named '{group_name}' found."}


            trimmed = [{
                "email": m.get("email"),
                "firstName": m.get("firstName") or "",
                "lastName": m.get("lastName") or "",
                "userId": m.get("userId"),
            } for m in (group.get("members") or []) if m.get("email")]
            return {"ok": True, "group": {
                "groupId": group.get("groupId"),
                "groupName": group.get("groupName"),
                "createdBy": group.get("createdBy"),
                "members": trimmed,
            }}
        except Exception as e:
            return {"error": redact_urls(e)}

    def add_group_member(self, email, group_name="My Sharing Group"):
        """Fetch the current group so we have the member list to echo back,
        then PUT with the new email in addedMemberList."""
        if not self._ensure():
            return {"error": "Not connected"}
        if not email or "@" not in email:
            return {"error": "Valid email required"}
        email = email.strip().lower()
        try:
            group = self.api.get_user_group(group_name)
            if not group:
                return {"error": f"Group '{group_name}' not found"}


            existing_emails = {(m.get("email") or "").lower()
                               for m in (group.get("members") or [])}
            if email in existing_emails:
                return {"ok": True, "already": True, "email": email}


            self.api.update_user_group(
                group["groupId"], group["groupName"],
                added=[email], deleted=[], current_members=[])
            return {"ok": True, "email": email}
        except Exception as e:
            return {"error": redact_urls(e)}

    def _project_names(self, ids):
        """Names for ids, in order, falling back to the id when unlisted."""
        try:
            names = {p.get("id"): (p.get("name") or "").strip()
                     for p in self.api.get_projects() or []}
        except Exception:
            names = {}
        return [names.get(pid) or pid for pid in ids]

    def _group_share_lost_message(self, ids, role, err):
        """The sharing group was switched off and could not be switched back.

        Said in words, naming every project, because the raw error ("429
        rate limited") does not tell him that the group no longer has these
        projects at all.
        """
        names = self._project_names(ids)
        return ("The sharing group was removed from %d project%s so it could "
                "be re-added with the current members, and re-adding it "
                "failed (%s). These now have no group share: %s. Share them "
                "with the group again (%s)."
                % (len(ids), "" if len(ids) == 1 else "s", err,
                   ", ".join('"%s"' % n for n in names),
                   "can edit" if role == "WRITE_USER" else "can view"))

    def _done_suffix(self, done):
        if not done:
            return ""
        return (" %d other project%s had already been refreshed."
                % (len(done), "" if len(done) == 1 else "s"))

    def refresh_group_shares(self, group_name="My Sharing Group", dry_run=False,
                             project_ids=None):
        """Force-refresh the user's Sharing Group membership on every owned
        project where the group is currently shared. Fixes the "stale group"
        problem: when you add someone to your group AFTER already sharing
        projects with it, existing shares don't auto-update — Ekahau doesn't
        propagate. This action finds every affected project and does
        OFF-then-ON in a single batch, pushing the current member list.

        Detection is authoritative, not heuristic: for each candidate, we
        call list_project_shares and confirm at least one shared user has
        the matching groupId. Skips projects the user doesn't own (Ekahau
        would 403 anyway).

        dry_run=True skips the actual refresh — just returns which project
        IDs would be affected. Useful for the frontend to show a "N will
        be refreshed" pre-flight.

        project_ids: optional explicit subset. When provided, skips auto-
        discovery and refreshes only those IDs (still ownership-validated
        per project). Used by the picker modal to let the user uncheck
        specific projects before committing."""
        if not self._ensure():
            return {"error": "Not connected"}
        try:
            g = self.api.get_user_group(group_name)
            if not g:
                return {"error": f"Group '{group_name}' not found"}
            group_id = g.get("groupId")
            group_name_actual = g.get("groupName") or group_name
            if not group_id:
                return {"error": "Group has no id — cannot refresh"}
            my_email = (self.api.user_email or "").strip().lower()

            group_member_emails = set()
            for m in (g.get("members") or []):
                em = (m.get("email") or "").strip().lower()
                if em:
                    group_member_emails.add(em)


            confirmed_ids = []
            known_roles = {}
            if project_ids is not None:
                #: The same three-state reading the bulk share uses, and for
                #: the same reason: this path takes the projects he ticked in
                #: the picker, so dropping one he cannot be proved to own
                #: removes a choice he has already made, without saying so.
                picked = [p for p in project_ids if p]
                keep = {pid for pid, (state, _owner)
                        in self._ownership(picked).items()
                        if state != NOT_MINE}
                confirmed_ids = [p for p in picked if p in keep]
            else:
                try:
                    dsl = self.api.get_dataset_listing() or []
                except Exception:
                    dsl = []
                candidates = set()
                for entry in dsl:
                    eid = entry.get("id")
                    if not eid:
                        continue
                    users = entry.get("datasetUsers") or []
                    shared_emails = {(u.get("username") or "").strip().lower()
                                     for u in users if u.get("role") != "OWNER"}
                    if shared_emails.isdisjoint(group_member_emails):
                        continue
                    owner = next((u for u in users if u.get("role") == "OWNER"), None)
                    owner_email = ((owner or {}).get("username") or "").strip().lower()
                    if my_email and owner_email and owner_email != my_email:
                        continue
                    candidates.add(eid)

                for pid in candidates:
                    try:
                        raw = self.api.list_project_shares(pid) or {}
                        shares = raw.get(pid, []) if isinstance(raw, dict) else []
                        owner = next((u for u in shares
                                      if (u.get("role") or "").upper() == "OWNER"), None)
                        if not owner or (owner.get("username") or "").strip().lower() != my_email:
                            continue
                        if any(u.get("groupId") == group_id for u in shares):
                            confirmed_ids.append(pid)
                            known_roles[pid] = _group_role_in(shares, group_id)
                    except Exception:
                        continue

            if dry_run:
                return {"ok": True, "dryRun": True, "projectIds": confirmed_ids,
                        "count": len(confirmed_ids),
                        "groupId": group_id, "groupName": group_name_actual}

            if not confirmed_ids:
                msg = ("None of the selected projects are eligible."
                       if project_ids is not None
                       else "No projects need refreshing — nothing currently uses this group.")
                return {"ok": True, "count": 0, "message": msg}


            #: **Each project at its own role.** The role used to be read off
            #: the first project and applied to all of them, so a refresh
            #: across a read-only and a writable project turned one into the
            #: other. Grouped by role, each batch goes OFF and back ON at the
            #: role it already had. A project whose group role cannot be read
            #: is left alone rather than given a guessed one.
            by_role, unreadable = {}, []
            for pid in confirmed_ids:
                role = known_roles.get(pid)
                if not role:
                    try:
                        raw = self.api.list_project_shares(pid) or {}
                        shares = raw.get(pid, []) if isinstance(raw, dict) else []
                        role = _group_role_in(shares, group_id)
                    except Exception:
                        role = ""
                if role:
                    by_role.setdefault(role, []).append(pid)
                else:
                    unreadable.append(pid)

            done = []
            for role, ids in by_role.items():
                group_dto = {
                    "userGroupId": group_id,
                    "userGroupName": group_name_actual,
                    "role": role,
                }
                try:
                    self.api._write(
                        "PUT", "/shareapi/v1/projects/users/toggle-userGroup", {
                        "projectIds": ids,
                        "projectUserGroupDto": {**group_dto, "toggleGroupShare": False},
                    })
                except Exception as e:
                    return {"error": "The group share could not be refreshed: "
                                     "%s.%s" % (e, self._done_suffix(done)),
                            "refreshedIds": done}
                try:
                    self.api._write(
                        "PUT", "/shareapi/v1/projects/users/toggle-userGroup", {
                        "projectIds": ids,
                        "projectUserGroupDto": {**group_dto, "toggleGroupShare": True},
                    })
                except Exception as e:
                    return {"error": self._group_share_lost_message(ids, role, e)
                                     + self._done_suffix(done),
                            "unsharedIds": list(ids), "refreshedIds": done}
                done.extend(ids)

            if not done:
                return {"ok": True, "count": 0, "skippedIds": unreadable,
                        "message": "The group's role could not be read on any "
                                   "of the selected projects, so none was "
                                   "changed."}
            roles = sorted(by_role)
            msg = (f"Refreshed group membership on {len(done)} "
                   f"project{'s' if len(done) != 1 else ''}.")
            if unreadable:
                msg += (f" {len(unreadable)} left unchanged - the group's role "
                        f"on {'it' if len(unreadable) == 1 else 'them'} could "
                        f"not be read.")
            return {"ok": True, "count": len(done),
                    "projectIds": done, "skippedIds": unreadable,
                    "role": roles[0] if len(roles) == 1 else None,
                    "roles": {r: list(ids) for r, ids in by_role.items()},
                    "groupId": group_id, "groupName": group_name_actual,
                    "message": msg}
        except Exception as e:
            return {"error": redact_urls(e)}

    def remove_group_member(self, email, group_name="My Sharing Group"):
        """Same pattern as add, but the captured remove payload includes
        the FULL current member list in `members`. We fetch first so the
        server sees the pre-delete state matches what it holds."""
        if not self._ensure():
            return {"error": "Not connected"}
        if not email:
            return {"error": "email required"}
        email = email.strip().lower()
        try:
            group = self.api.get_user_group(group_name)
            if not group:
                return {"error": f"Group '{group_name}' not found"}
            members_raw = group.get("members") or []
            self.api.update_user_group(
                group["groupId"], group["groupName"],
                added=[], deleted=[email], current_members=members_raw)
            return {"ok": True, "email": email}
        except Exception as e:
            return {"error": redact_urls(e)}

    def toggle_group_share(self, project_id, group_id, group_name, role, enable):
        """Enable or disable the user's "My Sharing Group" on a project.
        Wraps EkahauAPI.toggle_project_group_share with error normalization
        so the frontend gets {ok:True} or {error:msg}."""
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id or not group_id:
            return {"error": "projectId and groupId are required"}
        try:
            r = self.api.toggle_project_group_share(
                project_id, group_id, group_name or "My Sharing Group",
                role or "READ_USER", bool(enable))
            first = (r or [{}])[0] or {}
            if first.get("success") is False:
                return {"error": first.get("message") or "Group toggle failed"}
            return {"ok": True, "enabled": bool(enable), "role": role,
                    "groupName": group_name}
        except Exception as e:
            return {"error": redact_urls(e)}

    def change_share_role(self, project_id, email, new_role):
        """Ekahau's API has no per-user role update — the toggle-userGroup
        endpoint changes an entire named user-group. To change ONE user's
        role, remove them and re-add with the new role. Not atomic (a
        crash between the two calls leaves the user unshared) but the
        caller can retry."""
        if not self._ensure():
            return {"error": "Not connected"}
        if not project_id or not email or not new_role:
            return {"error": "projectId, email, and new_role are required"}
        email = email.strip().lower()
        try:
            rm = self.api.remove_project_share(project_id, email)
            first = (rm or [{}])[0] or {}
            if first.get("success") is False:
                return {"error": "Remove step failed: " + (first.get("message") or "unknown")}
            #: **The add is checked too, because the remove already happened.**
            #: Only the remove step was inspected, so a refused re-add left the
            #: colleague with no access at all and reported the new role as
            #: though it had been applied. That is the worst outcome available
            #: here: the tool removed somebody's access and said it had
            #: changed it.
            try:
                add = self.api.add_project_share(project_id, email, new_role)
            except Exception as e:
                return {"error": "%s now has no access to this project. Their "
                                 "old access was removed and the new role "
                                 "could not be applied: %s. Share with them "
                                 "again to put it back." % (email, e),
                        "removed": True, "email": email}
            per_email = ((add or [{}])[0] or {}).get("responsePerEmailAddress", {})
            message = per_email.get(email, "")
            verdict = share_message_verdict(message)
            if verdict != "ok":
                return {"error": "%s now has no access to this project. Their "
                                 "old access was removed and Ekahau did not "
                                 "confirm the new role%s Share with them again "
                                 "to put it back."
                                 % (email, (": \"%s\"." % message) if message else "."),
                        "removed": True, "email": email,
                        "verdict": verdict, "message": message}
            return {"ok": True, "email": email, "role": new_role,
                    "message": message}
        except Exception as e:
            return {"error": redact_urls(e)}

    def move_local_to_site(self, esx_path, dest_folder_name, tidy_source=False):
        """Move a local .esx file into a site folder under output_dir.

        Creates the destination folder if it doesn't exist. Refuses if a file
        with the same name is already there (caller can rename first).

        *tidy_source* is sent only by the download of a project in no cloud
        site, which first lands in a new folder named after the project and is
        then sorted under a site from here. That folder used to stay behind,
        holding only the empty default subfolders, and was listed as a
        local-only site. It is removed only when nothing in it is a file.
        """
        base = self.config.get("output_dir", "")
        if not base:
            return {"error": "No local folder is set — pick one first"}
        try:
            _assert_inside(esx_path, base)
            safe = re.sub(r'[<>:"/\\|?*]', '-', dest_folder_name or '').strip().rstrip('.')
            if not safe or '..' in safe or '/' in safe or '\\' in safe:
                return {"error": "Invalid site folder name"}
            src = Path(esx_path)
            if not src.exists() or not src.is_file():
                return {"error": "Source .esx not found"}
            dest_dir = Path(base) / safe
            if not dest_dir.exists():
                dest_dir.mkdir(parents=True)
            elif not dest_dir.is_dir():
                return {"error": "Destination is not a folder"}
            _assert_inside(dest_dir, base)
            target = dest_dir / src.name
            if target.exists():
                if target.resolve() == src.resolve():
                    return {"ok": True, "newPath": str(target), "unchanged": True}
                return {"error": f"'{src.name}' already exists in {safe}"}
            shutil.move(str(src), str(target))
            repoint_pairings([(str(src), str(target))])
            out = {"ok": True, "newPath": str(target)}
            if tidy_source and _remove_if_holds_no_file(src.parent, base):
                out["removedFolder"] = str(src.parent)
            return out
        except Exception as e:
            return {"error": redact_urls(e)}

    def merge_preview(self, src_path, dst_path):
        """Dry run: what would move from src into dst, and which files collide."""
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            _assert_inside(src_path, od)
            _assert_inside(dst_path, od)
            src, dst = Path(src_path), Path(dst_path)
            if not src.is_dir():
                return {"error": "Source folder not found"}
            if not dst.is_dir():
                return {"error": "Destination folder not found"}
            if src.resolve() == dst.resolve():
                return {"error": "Source and destination are the same folder"}
            try:
                dst.resolve().relative_to(src.resolve())
                return {"error": "Destination is inside the source folder"}
            except ValueError:
                pass
            files, nconf = [], 0
            for f in _walk_files(src):
                rel = f.relative_to(src)
                st = f.stat()
                rec = {"rel": str(rel), "srcSizeH": human_size(st.st_size),
                       "srcMtime": int(st.st_mtime)}
                target = dst / rel
                if target.exists():
                    ts = target.stat()
                    rec.update(conflict=True, dstSizeH=human_size(ts.st_size),
                               dstMtime=int(ts.st_mtime),
                               newer=("src" if st.st_mtime > ts.st_mtime + 1
                                      else "dst" if ts.st_mtime > st.st_mtime + 1 else "same"))
                    nconf += 1
                else:
                    rec["conflict"] = False
                files.append(rec)
            return {"srcName": src.name, "dstName": dst.name,
                    "nClean": len(files) - nconf, "nConflicts": nconf, "files": files}
        except Exception as e:
            return {"error": redact_urls(e)}

    def merge_preview_many(self, src_paths, dst_path):
        """Dry run for several source folders landing in one destination.

        **Not a loop over ``merge_preview``, and that is the whole point.** Two
        sources can each carry a ``Report.pdf``. Previewed one at a time they
        both read "no conflict", because neither file is in the destination
        *yet*; run one after the other, the first moves cleanly and the second
        lands on top of it - or is date-stamped - with nothing having warned
        him. So the preview walks the sources in the order they will run and
        carries what each one will place forward into the next. A file that
        collides with an earlier source in the same run is marked
        ``fromSource``, carrying that folder's name.

        A source that cannot be merged at all - missing, the destination
        itself, a parent of the destination - is reported by name and left out
        rather than failing the whole run. Refusing eight folders because one
        of them is wrong is the guard firing on his normal case.
        """
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            paths = [p for p in (src_paths or []) if p]
            if not paths:
                return {"error": "No source folders were given"}
            _assert_inside(dst_path, od)
            dst = Path(dst_path)
            if not dst.is_dir():
                return {"error": "Destination folder not found"}

            # What the destination will hold as the run proceeds: what is there
            # now, plus whatever each earlier source will have put there.
            #: rel.casefold() -> (the source folder that will place it, its
            #: mtime). Case-folded because Windows and macOS treat
            #: `Report.pdf` and `report.pdf` as one file: keyed exactly, two
            #: sources carrying those were both "new", and the second was
            #: silently skipped on his machine.
            placed = {}
            sources, refused = [], []
            total_clean = total_conflicts = total_cross = 0

            for sp in paths:
                one = self.merge_preview(sp, dst_path)
                if one.get("error"):
                    refused.append({"path": sp, "name": Path(sp).name,
                                    "reason": one["error"]})
                    continue
                files = one.get("files") or []
                n_conf = n_cross = 0
                for rec in files:
                    key = rec["rel"].replace("\\", "/").casefold()
                    earlier = placed.get(key)
                    if not rec.get("conflict") and earlier:
                        # Clean against the destination as it is now, and not
                        # clean against the destination as it will be.
                        rec["conflict"] = True
                        rec["fromSource"] = earlier[0]
                        rec["newer"] = "unknown"
                        n_cross += 1
                    elif rec.get("conflict") and earlier:
                        # In the destination already *and* in an earlier
                        # source. Judged against the destination alone, two
                        # sources both read "incoming is newer" and the one
                        # that ran second overwrote the newest copy. What it
                        # meets is the newer of the two; "Keep newer" is
                        # decided again at execute time on what is there.
                        rec["alsoIn"] = earlier[0]
                        theirs = max(rec.get("dstMtime") or 0, earlier[1])
                        mine = rec.get("srcMtime") or 0
                        rec["dstMtime"] = theirs
                        rec["newer"] = ("src" if mine > theirs + 1
                                        else "dst" if theirs > mine + 1 else "same")
                    if rec.get("conflict"):
                        n_conf += 1
                    if earlier:
                        # Still named after the first folder to place it; the
                        # date is the newest copy any of them carries.
                        placed[key] = (earlier[0],
                                       max(earlier[1], rec.get("srcMtime") or 0))
                    else:
                        placed[key] = (one["srcName"], rec.get("srcMtime") or 0)
                sources.append({
                    "srcPath": sp, "srcName": one["srcName"],
                    "nClean": len(files) - n_conf, "nConflicts": n_conf,
                    "nCrossSource": n_cross, "files": files,
                })
                total_clean += len(files) - n_conf
                total_conflicts += n_conf
                total_cross += n_cross

            if not sources:
                return {"error": "None of the selected folders can be merged: "
                                 + "; ".join(r["reason"] for r in refused)}
            return {"dstName": dst.name, "dstPath": dst_path,
                    "sources": sources, "refused": refused,
                    "nSources": len(sources),
                    "nClean": total_clean, "nConflicts": total_conflicts,
                    "nCrossSource": total_cross}
        except Exception as e:
            return {"error": redact_urls(e)}

    def merge_execute_many(self, merges, dst_path):
        """Run several merges into one destination, in the order given.

        *merges* is ``[{srcPath, ops}]``. Each goes through ``merge_execute``,
        so every guard on the single-folder path applies here too rather than
        being written a second time - the containment checks, the date-stamping
        and the refusal to remove a source folder.

        **One source failing does not stop the rest.** The ones that already
        ran have moved real files and unwinding them is not something this can
        do, so the result carries a row per source saying what happened to that
        one, and the page reports the failures by name.
        """
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            items = [m for m in (merges or []) if m.get("srcPath")]
            if not items:
                return {"error": "No source folders were given"}
            results = []
            moved = overwritten = keptboth = skipped = 0
            for m in items:
                one = self.merge_execute(m["srcPath"], dst_path, m.get("ops") or [])
                row = {"srcPath": m["srcPath"], "srcName": Path(m["srcPath"]).name}
                if one.get("error"):
                    row["error"] = one["error"]
                else:
                    row.update(one)
                    moved += one.get("moved", 0)
                    overwritten += one.get("overwritten", 0)
                    keptboth += one.get("keptboth", 0)
                    skipped += one.get("skipped", 0)
                results.append(row)
            failed = [r for r in results if r.get("error")]
            return {"ok": True, "results": results,
                    "nSources": len(results), "nFailed": len(failed),
                    "moved": moved, "overwritten": overwritten,
                    "keptboth": keptboth, "skipped": skipped}
        except Exception as e:
            return {"error": redact_urls(e)}

    def merge_execute(self, src_path, dst_path, ops):
        """Apply per-file operations. ops: [{rel, action}] where action is
        move | overwrite | keepboth | skip | newer. Never deletes the source
        folder. ``newer`` overwrites only when the incoming file is newer than
        what the destination holds at that moment, and skips otherwise."""
        try:
            od = self.config.get("output_dir", "")
            if not od:
                return {"error": "No local folder is set — pick one first"}
            _assert_inside(src_path, od)
            _assert_inside(dst_path, od)
            src, dst = Path(src_path), Path(dst_path)
            if not src.is_dir() or not dst.is_dir():
                return {"error": "Folder not found"}
            if src.resolve() == dst.resolve():
                return {"error": "Source and destination are the same folder"}
            moved = overwritten = keptboth = skipped = 0
            errors = []
            moves = []
            for op in ops or []:
                rel = op.get("rel")
                action = op.get("action", "move")
                if not rel:
                    continue
                if action == "skip":
                    skipped += 1
                    continue
                s = src / rel
                if not s.is_file():
                    continue
                d = dst / rel


                try:
                    _assert_inside(s, src)
                    _assert_inside(d, dst)
                except ValueError as e:
                    errors.append(f"{rel}: {e}")
                    continue
                try:
                    d.parent.mkdir(parents=True, exist_ok=True)
                    if action == "newer" and d.exists():
                        #: "Keep newer", decided here on what the destination
                        #: holds *now*. Decided in the preview, against the
                        #: destination before the run, two sources that both
                        #: beat it each sent "overwrite", and whichever ran
                        #: second replaced the newest copy - the order of the
                        #: folders chose which work was lost.
                        action = ("overwrite" if _incoming_is_newer(s, d)
                                  else "skip")
                    if not d.exists():
                        shutil.move(str(s), str(d)); moved += 1
                        moves.append((str(s), str(d)))
                    elif action == "overwrite":
                        _replace_keeping_old_until_moved(s, d); overwritten += 1
                        moves.append((str(s), str(d)))
                    elif action == "keepboth":


                        s_m, d_m = s.stat().st_mtime, d.stat().st_mtime
                        if s_m >= d_m:

                            aside = _timestamped_path(d, d_m)
                            d.rename(aside)
                            shutil.move(str(s), str(d))
                            moves += [(str(d), str(aside)), (str(s), str(d))]
                        else:

                            aside = _timestamped_path(d, s_m)
                            shutil.move(str(s), str(aside))
                            moves.append((str(s), str(aside)))
                        keptboth += 1
                    else:
                        skipped += 1
                except Exception as e:
                    errors.append(f"{rel}: {e}")
            #: **Every file, including the ones a scan skips.** This answer is
            #: what the page acts on: with "Delete the source folder afterward"
            #: ticked - and it ships ticked - `srcEmpty` sends the folder
            #: straight to `delete_local`, which is `shutil.rmtree` on a
            #: directory, with no dialog naming anything.
            #:
            #: `_walk_files` deliberately skips `output`, `archive` and
            #: `backups` so a scan does not report finished exports as work to
            #: do. Right for a scan, wrong for this: a folder holding nothing
            #: but `Output/` and `Archive/` answered "empty" and was then
            #: deleted whole. Since v2.141.0 nothing copies a file aside
            #: first, so there is no other copy of any of it.
            #:
            #: Deleting a folder that really is empty loses nothing, so the
            #: measurement is what changes rather than a prompt being added in
            #: front of it.
            repoint_pairings(moves)
            try:
                src_empty = not any(p.is_file() for p in src.rglob("*"))
            except OSError:
                src_empty = False
            return {"ok": True, "moved": moved, "overwritten": overwritten,
                    "keptboth": keptboth, "skipped": skipped, "errors": errors[:20],
                    "srcEmpty": src_empty, "srcPath": str(src), "srcName": src.name}
        except Exception as e:
            return {"error": redact_urls(e)}

    def pick_folder(self):
        path = pick_folder_dialog(self.config.get("output_dir", ""))
        if path:
            why = unsafe_project_folder(path)
            if why:
                return {"error": why}
            cfg = self.config
            cfg["output_dir"] = path
            save_config(cfg)
            return {"path": path}
        return {"path": None}

    def set_folder(self, path):
        """Restore a previously selected project directory without a picker."""
        target = Path(path)
        if not target.is_dir():
            return {"error": f"Not a directory: {path}"}
        why = unsafe_project_folder(target)
        if why:
            return {"error": why}
        resolved = str(target.resolve())
        cfg = self.config
        cfg["output_dir"] = resolved
        save_config(cfg)
        return {"path": resolved}

    @atomic_write.serialised(_LOCK)
    def mark_not_match(self, cloud_id, local_path, cloud_name="", local_name=""):
        if not cloud_id or not local_path:
            return {"error": "cloudId and localPath are required"}
        pairs = load_not_matches()
        target = _nm_pair_key(cloud_id, local_path)
        if any(_nm_pair_key(p["cloudId"], p["localPath"]) == target for p in pairs):
            return {"ok": True, "already": True}
        pairs.append({
            "cloudId": cloud_id, "localPath": local_path,
            "cloudName": cloud_name, "localName": local_name,
            "addedAt": int(time.time()),
        })
        save_not_matches(pairs)
        return {"ok": True, "count": len(pairs)}

    @atomic_write.serialised(_LOCK)
    def unmark_not_match(self, cloud_id, local_path):
        if not cloud_id or not local_path:
            return {"error": "cloudId and localPath are required"}
        pairs = load_not_matches()
        target = _nm_pair_key(cloud_id, local_path)
        kept = [p for p in pairs if _nm_pair_key(p["cloudId"], p["localPath"]) != target]
        save_not_matches(kept)
        return {"ok": True, "count": len(kept), "removed": len(pairs) - len(kept)}

    def list_not_matches(self):
        return {"ok": True, "pairs": load_not_matches(),
                "file": str(NOT_MATCH_FILE)}


    @atomic_write.serialised(_LOCK)
    def mark_manual_match(self, cloud_id, local_path, cloud_name="", local_name=""):
        if not cloud_id or not local_path:
            return {"error": "cloudId and localPath are required"}
        pairs = load_manual_matches()
        target = _nm_pair_key(cloud_id, local_path)
        if any(_nm_pair_key(p["cloudId"], p["localPath"]) == target for p in pairs):
            return {"ok": True, "already": True}
        #: **One cloud project, one file.** The map the matcher reads is
        #: keyed by cloud id, so a second link for the same project replaced
        #: the first on screen while the first stayed in the file - and
        #: removing the new one silently brought the old one back as a proven
        #: pair. Two projects linked to one file were resolved by listing
        #: order. Linking again is a change of mind, so it replaces.
        norm_path = (local_path or "").replace(chr(92), "/").lower()
        pairs = [p for p in pairs
                 if p["cloudId"] != cloud_id
                 and (p["localPath"] or "").replace(chr(92), "/").lower() != norm_path]
        #: The project id the file carries now, so the link can tell when the
        #: file at this path is later replaced by a different project's.
        file_id = ""
        try:
            lp = Path(local_path)
            file_id = (_esx_meta(lp, int(lp.stat().st_mtime)).get("projectId") or "")
        except Exception:
            file_id = ""
        pairs.append({
            "cloudId": cloud_id, "localPath": local_path,
            "cloudName": cloud_name, "localName": local_name,
            "addedAt": int(time.time()),
            "localProjectId": file_id,
        })
        save_manual_matches(pairs)

        nm = load_not_matches()
        nm_kept = [p for p in nm if _nm_pair_key(p["cloudId"], p["localPath"]) != target]
        if len(nm_kept) != len(nm):
            save_not_matches(nm_kept)
        return {"ok": True, "count": len(pairs)}

    @atomic_write.serialised(_LOCK)
    def unmark_manual_match(self, cloud_id, local_path):
        if not cloud_id or not local_path:
            return {"error": "cloudId and localPath are required"}
        pairs = load_manual_matches()
        target = _nm_pair_key(cloud_id, local_path)
        kept = [p for p in pairs if _nm_pair_key(p["cloudId"], p["localPath"]) != target]
        save_manual_matches(kept)
        return {"ok": True, "count": len(kept), "removed": len(pairs) - len(kept)}

    def list_manual_matches(self):
        return {"ok": True, "pairs": load_manual_matches(),
                "file": str(MANUAL_MATCH_FILE)}

    @atomic_write.serialised(_LOCK)
    def set_external_override(self, items, value):
        """Mark projects External, or mark them as his, by hand.

        *items* is a list of ``{cloudId, localPath, label}``. Nothing here
        touches either copy of the project: an override is an annotation on
        this installation's view, in the same class as a manual match, and the
        cloud does not learn about it.
        """
        if value not in ("external", "mine"):
            return {"error": "value must be 'external' or 'mine'"}
        items = [i for i in (items or []) if i.get("cloudId") or i.get("localPath")]
        if not items:
            return {"error": "nothing to mark"}
        entries = load_external_overrides()
        by_key = {e["key"]: e for e in entries}
        for item in items:
            key = _ov_key(item.get("cloudId"), item.get("localPath"))
            by_key[key] = {
                "key": key,
                "value": value,
                "cloudId": item.get("cloudId") or "",
                "localPath": item.get("localPath") or "",
                "label": item.get("label") or "",
                "addedAt": int(time.time()),
            }
        ordered = list(by_key.values())
        save_external_overrides(ordered)
        return {"ok": True, "count": len(ordered), "marked": len(items)}

    @atomic_write.serialised(_LOCK)
    def clear_external_override(self, items):
        items = items or []
        keys = {_ov_key(i.get("cloudId"), i.get("localPath")) for i in items}
        if not keys:
            return {"error": "nothing to clear"}
        entries = load_external_overrides()
        kept = [e for e in entries if e["key"] not in keys]
        save_external_overrides(kept)
        return {"ok": True, "count": len(kept), "removed": len(entries) - len(kept)}
