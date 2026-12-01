"""What this machine last synced, so "both sides changed" can be said at all.

Two timestamps cannot tell "they changed it" from "we both changed it". A
cloud copy dated later than the local one means the cloud moved; it says
nothing about whether the local one moved as well, because there is nothing to
compare it against. `syncEverythingPlan` therefore sorts every pair into
`cloud_newer`, `local_newer` or in-sync, and the fourth state - **diverged** -
has no way of arising. It is reported as an ordinary one-way difference and
copied over.

The missing quantity is a third number: what the pair looked like the last
time the two sides were the same. With it, four states fall out of two
comparisons:

    cloud moved?  local moved?   verdict
    no            no             in sync
    yes           no             cloud changed - safe to pull
    no            yes            local changed - safe to push
    yes           yes            DIVERGED - stop

**Nothing here resolves a divergence.** That is the point of recording it: the
tool can finally recognise the case it has been silently overwriting, and the
only correct behaviour is to take it out of the batch and say so. A merge of
two `.esx` files is not something this tool can do, and picking a winner is
exactly the data loss the record exists to prevent.

### One user today, and deliberately not built for one

*"That's true now but it could not be true later, so don't be over-simple."*

So the record is **per installation**, describing what *this* machine last
had, not a global truth about the project. That is the model that keeps
working when a second person appears: each machine knows what it last saw,
and `both_changed` is precisely the shape of "a colleague edited the cloud
copy while I was editing mine". A single shared record would have to be stored
somewhere shared, would need its own conflict rules, and would be wrong the
moment two machines wrote it at once.

### Why it is keyed on the cloud id

Ekahau's project id is the one identifier that survives a rename on either
side, and renaming is the thing that moves the dates in the first place. The
local path is recorded as an attribute rather than part of the key, so a file
renamed on disk invalidates the record instead of silently matching the wrong
pair - **an unknown answer is safe and a confidently wrong one is not.**

A push creates a new cloud project rather than writing in place, so the id
changes; `record()` is called after the operation with whatever ids are
current, which writes the new one. The old entry is left to be pruned.
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path

from tools import atomic_write
from tools.user_dir import user_dir

STATE_FILE = user_dir() / "sync_state.json"

#: Held around every read-change-write: a bulk run records several pairs at
#: once, on several server threads.
_LOCK = threading.RLock()

#: The same tolerance the staleness comparison uses. Filesystems and APIs
#: disagree about a second or two, and a pair that is genuinely untouched must
#: not read as diverged on rounding.
TOLERANCE_S = 2

#: Verdicts. `UNKNOWN` is what every pair says before it has ever been synced
#: through this machine, and it means "fall back to the timestamps" rather
#: than anything is wrong.
UNKNOWN = "unknown"
IN_SYNC = "in_sync"
CLOUD_CHANGED = "cloud_changed"
LOCAL_CHANGED = "local_changed"
BOTH_CHANGED = "both_changed"


def _norm(path) -> str:
    return str(path or "").replace("\\", "/").rstrip("/").lower()


def load(_path=None) -> dict:
    """Every recorded pair, keyed by cloud id. Never raises."""
    p = Path(_path) if _path else STATE_FILE
    if not p.exists():
        return {}
    try:
        with open(p, encoding="utf-8") as f:
            data = json.load(f) or {}
    except Exception:
        # A truncated or hand-edited file means "no record", which is the
        # safe answer - it degrades to today's timestamp comparison rather
        # than to a wrong verdict.
        return {}
    pairs = data.get("pairs")
    return pairs if isinstance(pairs, dict) else {}


def save(pairs: dict, _path=None) -> None:
    """Write atomically, so an interrupted write cannot leave a half file.

    The whole value of this file is that it is trustworthy; a torn write that
    made one pair look in-sync would be worse than not having it.
    """
    p = Path(_path) if _path else STATE_FILE
    p.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(p.parent), prefix="sync_state_",
                               suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "pairs": pairs}, f, indent=2)
        os.replace(tmp, p)
    except Exception:
        try:
            Path(tmp).unlink(missing_ok=True)
        except Exception:
            pass
        raise


@atomic_write.serialised(_LOCK)
def record(cloud_id, local_path, cloud_mtime, local_mtime,
           direction="", _path=None, local_size=None) -> None:
    """Note that these two were the same, just now.

    Called after an operation that has made them identical - a download over
    the local file, or a replace of the cloud copy. Anything that leaves them
    different must not call this.

    It replaces the whole entry, which drops any stored comparison with it.
    That is deliberate rather than incidental: the operation has just moved
    one side's date, so a comparison taken before it describes two files that
    no longer exist in that state. The sync point it writes is the stronger
    fact anyway - `classify` reads it and reports `in_sync`.

    `local_size` is the file's size on disk at that moment - see
    `edited_in_place` for why a date alone is not enough.
    """
    if not cloud_id or not local_path:
        return
    pairs = load(_path)
    pairs[str(cloud_id)] = {
        "localPath": str(local_path),
        "cloudMtime": int(cloud_mtime or 0),
        "localMtime": int(local_mtime or 0),
        "syncedAt": int(time.time()),
        "direction": direction or "",
    }
    if local_size:
        pairs[str(cloud_id)]["localSize"] = int(local_size)
    save(pairs, _path)


def edited_in_place(record_entry, local_path, local_mtime, local_size) -> bool:
    """Has the local file been rewritten since the sync point, although the
    date inside it says it has not?

    Every other verdict here reads `history.modifiedAt` from inside the .esx,
    on the premise that every Ekahau save stamps it. A save that does not
    leaves the edit invisible: the row reads in step, and a pull from the
    cloud is allowed to overwrite the edit, because the guard reads the same
    date. A changed size is the evidence that needs no date - a rewritten,
    deflated archive of the same length is not a realistic coincidence - and
    it is deliberately the only evidence: the filesystem date moves on copy
    and on sync-client touches, and a false "edited" would refuse a pull.

    Only answers when the record carries a size; older records say nothing.
    A moved internal date is left to `classify`, which already sees it.
    """
    if not record_entry or not local_size:
        return False
    was_size = int(record_entry.get("localSize") or 0)
    if not was_size:
        return False
    if _norm(record_entry.get("localPath")) != _norm(local_path):
        return False
    was_local = int(record_entry.get("localMtime") or 0)
    now_local = int(local_mtime or 0)
    if was_local and now_local and abs(now_local - was_local) > TOLERANCE_S:
        return False
    return int(local_size) != was_size


#: The fields of a comparison worth keeping. `differences` is deliberately
#: not one of them - it can run to hundreds of entries on a project that has
#: genuinely moved on, and the row shows `summary`.
_VERDICT_FIELDS = ("identical", "designDiffers", "renamedOnly", "summary",
                   "nameState")


@atomic_write.serialised(_LOCK)
def record_comparison(cloud_id, local_path, cloud_mtime, local_mtime,
                      verdict, _path=None, local_size=None) -> None:
    """Note what a content comparison found, and what the pair looked like.

    "there are three files that say they needed to be checked, and when I
    check them they just go away - until it refreshes again and then they come
    back."

    The answer lived in a JavaScript `Map` and nowhere else, so every reload
    asked him the same question and threw away the answer he had already
    given. A comparison downloads the whole cloud project to reach its
    verdict; discarding that is expensive as well as rude.

    This is **not** `record()`. That one says "these two are now the same" and
    is written by an operation that made them so. A comparison is a
    measurement, and it can just as well find that they differ - which is
    worth remembering too, so the row can say when it was last looked at
    rather than only whether it is settled. It is kept under its own key with
    its own fingerprints, so a stored comparison can never be mistaken for a
    sync point by `classify`.

    A comparison that proves the two sides identical *is* also a sync point,
    but that call is the caller's to make and is made explicitly.
    """
    if not cloud_id or not local_path or not isinstance(verdict, dict):
        return
    pairs = load(_path)
    entry = pairs.get(str(cloud_id))
    if not isinstance(entry, dict):
        entry = {}
    entry["comparison"] = {
        "localPath": str(local_path),
        "cloudMtime": int(cloud_mtime or 0),
        "localMtime": int(local_mtime or 0),
        "checkedAt": int(time.time()),
        "verdict": {k: verdict.get(k) for k in _VERDICT_FIELDS},
    }
    if local_size:
        entry["comparison"]["localSize"] = int(local_size)
    pairs[str(cloud_id)] = entry
    save(pairs, _path)


def comparison_for(pairs, cloud_id, local_path, cloud_mtime, local_mtime,
                   local_size=None):
    """The stored comparison, if it still describes these two files.

    Returns None rather than a stale answer. The retirement rule is the one
    `classify` uses and for the same reason: a comparison taken at 09:00 does
    not describe a project somebody edited at 10:00, and a confidently wrong
    "settled" hides the change instead of showing it.
    """
    entry = (pairs or {}).get(str(cloud_id))
    if not isinstance(entry, dict):
        return None
    cmp_rec = entry.get("comparison")
    if not isinstance(cmp_rec, dict):
        return None
    if _norm(cmp_rec.get("localPath")) != _norm(local_path):
        return None

    was_c = int(cmp_rec.get("cloudMtime") or 0)
    was_l = int(cmp_rec.get("localMtime") or 0)
    now_c = int(cloud_mtime or 0)
    now_l = int(local_mtime or 0)
    if not was_c or not was_l or not now_c or not now_l:
        return None
    if abs(now_c - was_c) > TOLERANCE_S or abs(now_l - was_l) > TOLERANCE_S:
        return None
    # A rewrite the date inside did not record retires it too.
    if edited_in_place(cmp_rec, local_path, local_mtime, local_size):
        return None

    verdict = cmp_rec.get("verdict")
    if not isinstance(verdict, dict):
        return None
    out = dict(verdict)
    out["checkedAt"] = int(cmp_rec.get("checkedAt") or 0)
    return out


@atomic_write.serialised(_LOCK)
def note_name_write(local_path, size_before, size_after, _path=None) -> None:
    """The file was rewritten to change only the name inside it.

    That changes its size and leaves its date, which is exactly what
    `edited_in_place` reads as unsaved-to-cloud work - so a pair in step read
    "local newer" after its name was fixed. The size recorded for the file is
    carried across, and only where it described the file as it was just before
    the write: a file already edited stays flagged.

    A stored comparison is carried only when it found design differences,
    which a name cannot remove. Anything else it said may have been about the
    name, so it is left to retire and be measured again.
    """
    if not size_before or not size_after:
        return
    pairs = load(_path)
    changed = False
    for entry in pairs.values():
        if not isinstance(entry, dict):
            continue
        cmp_rec = entry.get("comparison")
        records = [entry]
        if isinstance(cmp_rec, dict) \
                and (cmp_rec.get("verdict") or {}).get("designDiffers"):
            records.append(cmp_rec)
        for rec in records:
            if _norm(rec.get("localPath")) == _norm(local_path) \
                    and int(rec.get("localSize") or 0) == int(size_before):
                rec["localSize"] = int(size_after)
                changed = True
    if changed:
        save(pairs, _path)


@atomic_write.serialised(_LOCK)
def forget(cloud_id, _path=None) -> None:
    pairs = load(_path)
    if pairs.pop(str(cloud_id), None) is not None:
        save(pairs, _path)


@atomic_write.serialised(_LOCK)
def prune(live_cloud_ids, _path=None, older_than_s=0) -> int:
    """Drop records for projects that are no longer in the account.

    Returns how many went. Without this the file grows for the life of the
    install, and a recycled id would read against a record for a project that
    no longer exists.

    **A record is the only thing that can say "both of you changed it", and a
    listing is not always the whole account.** A partial or empty answer from
    Ekahau, or a different account signed in for an afternoon, makes every
    project look gone, and the prune then erased the safety record for pairs
    that are very much alive - after which the guards fall back to dates,
    which cannot see a divergence. `older_than_s` keeps a record that was
    written recently enough to still matter: a project really deleted costs a
    few bytes for the grace period, a wrongly erased record costs the guard.
    (An empty listing is the caller's to refuse - `prune([])` is how a test
    clears the store.)
    """
    pairs = load(_path)
    live = {str(i) for i in (live_cloud_ids or [])}
    now = time.time()
    dead = [k for k in pairs if k not in live
            and now - int((pairs[k] or {}).get("syncedAt") or 0) >= older_than_s]
    for k in dead:
        pairs.pop(k, None)
    if dead:
        save(pairs, _path)
    return len(dead)


def classify(record_entry, cloud_mtime, local_mtime, local_path,
             local_size=None):
    """Which of the five states this pair is in, given what was recorded.

    `record_entry` is one value out of `load()`, or None.
    """
    if not record_entry:
        return UNKNOWN
    # A local file renamed or moved since the record was written is not the
    # file that record describes. Refusing to answer is correct; guessing is
    # how the wrong project gets overwritten.
    if _norm(record_entry.get("localPath")) != _norm(local_path):
        return UNKNOWN

    was_cloud = int(record_entry.get("cloudMtime") or 0)
    was_local = int(record_entry.get("localMtime") or 0)
    if not was_cloud or not was_local:
        return UNKNOWN

    now_cloud = int(cloud_mtime or 0)
    now_local = int(local_mtime or 0)
    if not now_cloud or not now_local:
        return UNKNOWN

    # Moving *backwards* counts as moved too: a project restored from an older
    # copy is a change, and treating it as "unchanged" would let it be
    # silently overwritten by the other side.
    cloud_moved = abs(now_cloud - was_cloud) > TOLERANCE_S
    local_moved = (abs(now_local - was_local) > TOLERANCE_S
                   or edited_in_place(record_entry, local_path, local_mtime,
                                      local_size))

    if cloud_moved and local_moved:
        return BOTH_CHANGED
    if cloud_moved:
        return CLOUD_CHANGED
    if local_moved:
        return LOCAL_CHANGED
    return IN_SYNC


def verdict_for(pairs, cloud_id, local_path, cloud_mtime, local_mtime,
                local_size=None):
    """`classify` against a loaded map, for callers holding many pairs."""
    return classify((pairs or {}).get(str(cloud_id)),
                    cloud_mtime, local_mtime, local_path, local_size)
