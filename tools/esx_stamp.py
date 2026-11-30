"""Mark an `.esx` as saved now, when a tool has changed what is in it.

Ekahau records a save inside the project, as `project.history.modifiedAt` in
`project.json`, and Cloud Manager decides which copy is newer from that date:
it survives copying and folder sync, where the filesystem date does not. A tool
that changes the design and leaves the date alone writes a file that reads as
the same age as the one it was made from, so the edited copy is never marked
newer and nothing offers to upload it.

Every tool that changes a design calls this on the way out. The ones that only
bring a local file into line with the cloud - taking its name, taking its date -
must not: that would make the file read as newer than the copy it was just
matched to. `WD.stampEsxSaved` in `wd-shared.js` is the same rule in the
browser.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

from tools import esx_guard

MEMBER = "project.json"


def now_text(now: datetime | None = None) -> str:
    """UTC to the millisecond with a `Z`, as a browser's `toISOString` writes it."""
    when = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    return when.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (when.microsecond // 1000)


def mark(doc, now: datetime | None = None) -> bool:
    """Move the saved date in a parsed `project.json`. False if it has none."""
    try:
        history = doc["project"]["history"]
    except (KeyError, TypeError):
        return False
    if not isinstance(history, dict):
        return False
    history["modifiedAt"] = now_text(now)
    return True


def replacement(path, now: datetime | None = None) -> dict:
    """`{"project.json": stamped bytes}` for `copy_with_replacements`."""
    with esx_guard.open_zip(path) as z:
        if MEMBER not in z.namelist():
            return {}
        return {MEMBER: stamped(z.read(MEMBER), now)}


def stamped(raw: bytes, now: datetime | None = None) -> bytes:
    """`project.json`'s bytes with the saved date moved to now.

    The bytes come back untouched when there is nowhere to put the date - a
    file that does not parse, or carries no history. A save is never failed
    over the date: without one, Cloud Manager reads the filesystem date, which
    the write has just moved anyway.
    """
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return raw
    if not mark(doc, now):
        return raw
    return json.dumps(doc, ensure_ascii=False).encode("utf-8")
