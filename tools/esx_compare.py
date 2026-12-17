"""Compare a local .esx against the cloud copy of the same project, in memory.

**Why this exists.** Staleness was decided by two `history.modifiedAt` values,
one from inside the local file and one from the cloud's project record. A
rename moves that timestamp, so renaming a project read exactly like somebody
redesigning it, and the honest answer to "is it safe to pull these sixty" was
that the tool could not tell. That is an inference problem, and the fix is to
stop inferring: unzip both sides and look.

**Why hashing the archives does not work, and why that does not matter.** Cloud
projects are stored uncompressed at rest and a local .esx is ZIP-deflated, so
the same project hashes differently on each side. Worse, the cloud does not
serve a stored ZIP at all - `download_project` assembles one from the batch
document plus per-image S3 fetches, so two downloads of an unchanged project
need not be byte-identical either. Both facts rule out hashing the *archive*.
Neither says anything about the *contents*, which is what this compares.

**Nothing is written to disk.** The cloud copy arrives as bytes and `zipfile`
reads a `BytesIO`, so there are no extracted copies of live projects to clean
up afterwards - and therefore none to leak if this raises halfway through.
That is deliberate: twenty-seven extracted copies of real projects were found
sitting in a temp folder earlier today.

**It is read-only.** This is a diagnostic. It opens two archives and returns a
description; it never writes to either side.

**What it can and cannot see.** Every JSON member is compared after
normalisation, and every floor plan image by SHA-256 of its bytes - so a
re-cropped plan from PlanTrim is detected, which a document-only comparison
would miss. What it cannot do is tell you *who* changed something or merge two
sets of changes; it reports that both sides differ from their common ancestor
only in the sense that they differ from each other.
"""
from __future__ import annotations

import hashlib
import io
import json
import zipfile

from tools import esx_survey_data
from tools import esx_guard

#: Fields that move when nothing about the design does. Stripped everywhere
#: they appear, at any depth.
#:
#: `modifiedAt` / `modifiedBy` are the whole reason this module exists - they
#: are what a rename moves. `status` is set to "UPDATED" by the rename call
#: itself. The rest are server bookkeeping that varies between a stored copy
#: and an assembled one.
VOLATILE_KEYS = frozenset({
    "modifiedAt", "modifiedBy", "lastModifiedAt", "updatedAt",
    "status", "etag", "eTag",
})

#: Members that are metadata about the project rather than the design in it.
#: They are compared and reported, but separately: a difference here is not a
#: reason to think somebody has moved an access point.
METADATA_MEMBERS = frozenset({
    "project.json", "projectHistorys.json", "version",
})

#: Inside `project.json`, the name is the thing a rename changes. Comparing it
#: is the point - it is how "renamed" is told apart from "redesigned" - but it
#: is reported as a rename rather than as a design difference.
NAME_KEYS = ("name", "title")

MAX_REPORTED_MEMBERS = 40

#: Members a data-only comparison leaves alone: the files a download fetches
#: one by one, as opposed to the records that come back in the batch.
FILE_MEMBER_PREFIXES = ("image-",) + tuple(
    p for p in esx_survey_data.SURVEY_MEMBER_PREFIXES
    if p != esx_survey_data.SURVEY_PREFIX)


def _strip_volatile(value):
    """Recursively drop volatile keys and put mappings in a stable order."""
    if isinstance(value, dict):
        #: `status: DELETED` is the one value of `status` that is data: it is
        #: how Ekahau marks a record that is no longer in the project.
        return {k: _strip_volatile(v) for k, v in sorted(value.items())
                if k not in VOLATILE_KEYS
                or (k == "status" and v == "DELETED")}
    if isinstance(value, list):
        return [_strip_volatile(v) for v in value]
    return value


def _canonical(value) -> str:
    return json.dumps(_strip_volatile(value), sort_keys=True,
                      ensure_ascii=False, separators=(",", ":"))


class _MemberView:
    """The members of an archive, each read when it is asked for.

    The comparison used to read every member of both archives into a dict
    first, so a project with its survey samples held all of them decompressed,
    twice, to compare a few JSON documents. This reads one member at a time and
    lets it go.
    """

    def __init__(self, zf: zipfile.ZipFile):
        self._zf = zf
        self._names = [n for n in zf.namelist() if not n.endswith("/")]
        self._set = set(self._names)

    def __iter__(self):
        return iter(self._names)

    def __contains__(self, name) -> bool:
        return name in self._set

    def __getitem__(self, name) -> bytes:
        if name not in self._set:
            raise KeyError(name)
        return self._zf.read(name)

    def get(self, name, default=None):
        return self._zf.read(name) if name in self._set else default


def _as_json(raw: bytes):
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None


def _collection(doc):
    """If the document is `{key: [items with ids]}`, return (key, {id: item}).

    Ekahau's members are almost all of this shape - `accessPoints.json` holds
    `{"accessPoints": [...]}` - and diffing by id is what turns "this file
    differs" into "three access points differ", which is the difference between
    a label he distrusts and a fact he can act on.
    """
    if not isinstance(doc, dict) or len(doc) != 1:
        return None, None
    key, items = next(iter(doc.items()))
    if not isinstance(items, list) or not items:
        return None, None
    by_id = {}
    for item in items:
        if not isinstance(item, dict) or "id" not in item:
            return None, None
        by_id[item["id"]] = item
    return key, by_id


#: How many field names a difference reports. Enough to tell "the position
#: moved" from "every item gained a bookkeeping field", short enough for a row.
MAX_REPORTED_FIELDS = 4


def _differing_fields(pairs):
    """Field names that differ across (local, cloud) item pairs, most common
    first. Names only - never values, because this reaches the page and the
    log, and a value can be a real AP or site name."""
    counts = {}
    for left, right in pairs:
        left = _strip_volatile(left) if isinstance(left, dict) else {}
        right = _strip_volatile(right) if isinstance(right, dict) else {}
        for key in set(left) | set(right):
            if _canonical(left.get(key)) != _canonical(right.get(key)):
                counts[key] = counts.get(key, 0) + 1
    ranked = sorted(counts, key=lambda k: (-counts[k], k))
    return ranked[:MAX_REPORTED_FIELDS]


def _without_id(item):
    return _canonical({k: v for k, v in item.items() if k != "id"})


def _describe_collection(local_doc, cloud_doc):
    """{'added', 'removed', 'changed', 'fields', 'newIdsOnly'} or None if not
    a collection.

    "Real changes: access points, antenna types, application profiles, areas
    and 13 more" - on a project he had only re-saved - with nothing on the row
    to say what had changed. Two facts make that checkable:

    * `fields` - which fields differ on the changed items. One field across
      every item is a format difference; a position on three is an edit.
    * `newIdsOnly` - removed items whose content reappears, unchanged, under a
      new id. Items are matched by id, so a save that re-numbers them reads as
      everything deleted and re-added.
    """
    lkey, litems = _collection(local_doc)
    ckey, citems = _collection(cloud_doc)
    if litems is None or citems is None or lkey != ckey:
        return None
    added = [i for i in citems if i not in litems]
    removed = [i for i in litems if i not in citems]
    changed = [i for i in litems if i in citems
               and _canonical(litems[i]) != _canonical(citems[i])]
    if not (added or removed or changed):
        return None
    pool = {}
    for i in added:
        pool.setdefault(_without_id(citems[i]), []).append(i)
    new_ids_only = 0
    for i in removed:
        twins = pool.get(_without_id(litems[i]))
        if twins:
            twins.pop()
            new_ids_only += 1
    return {"noun": lkey, "added": len(added),
            "removed": len(removed), "changed": len(changed),
            "newIdsOnly": new_ids_only,
            "fields": _differing_fields(
                [(litems[i], citems[i]) for i in changed])}


def _names(doc):
    project = (doc or {}).get("project") if isinstance(doc, dict) else None
    if not isinstance(project, dict):
        return ""
    for key in NAME_KEYS:
        value = project.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def compare_esx(local_bytes: bytes, cloud_bytes: bytes,
                local_file_stem: str = "", data_only: bool = False) -> dict:
    """Describe how two .esx archives differ. Pure; no I/O, no disk.

    Returns a dict with:

    * `identical`      - nothing differs at all, including the name
    * `designDiffers`  - something other than metadata differs
    * `renamedOnly`    - the only difference is the project's name
    * `nameState`      - *which* name differs; see below
    * `differences`    - per-member detail, ids and counts, never values
    * `summary`        - one sentence for the row
    * `dataOnly`       - the image and sample files were not compared

    `data_only` compares every data record and none of the files a record
    points at, for a `cloud_bytes` that was built without them.

    **`nameState` exists because "different name on each side" was useless to
    him.** There are three names in play and they are not the same thing: the
    file on disk, the project name stored inside `project.json`, and the cloud
    project's name. Renaming a file on disk does not touch the one inside it,
    so after renaming both sides to a new convention the two names he can *see*
    match while the internal one still reads the old thing. Being told they
    differ, while looking at two identical names, reads as the tool being
    broken.

    So it reports which:

    * `internal_only` - the file names agree, the name inside the .esx does not
    * `file_only`     - the internal names agree, the file on disk does not
    * `both`          - neither matches
    * `same`          - everything agrees

    `local_file_stem` is the local file's name without `.esx`. Without it only
    the internal name can be compared, and `nameState` stays `None`.
    """
    out = {"identical": False, "designDiffers": False, "renamedOnly": False,
           "differences": [], "imagesCompared": 0, "summary": "",
           "nameState": None,
           "surveyGaps": {"local": 0, "cloud": 0},
           "surveyDataIncomplete": False}

    try:
        lz = esx_guard.open_zip(io.BytesIO(local_bytes))
        cz = esx_guard.open_zip(io.BytesIO(cloud_bytes))
    except zipfile.BadZipFile as exc:
        return {**out, "error": "Could not read one of the archives: %s" % exc}

    try:
        local = _MemberView(lz)
        cloud = _MemberView(cz)
        #: Measured separately from the diff below because the diff only sees
        #: what one side has and the other lacks. Two copies that both lack
        #: the same samples differ in nothing, and used to compare as
        #: identical - which is how a download that had dropped every survey's
        #: signal and noise data read as "the same as the cloud" for as long
        #: as the cloud copy was built the same way.
        out["surveyGaps"] = {
            "local": len(esx_survey_data.missing_members(lz)),
            "cloud": 0 if data_only
                     else len(esx_survey_data.missing_members(cz))}
        out["dataOnly"] = bool(data_only)


        local_name = _names(_as_json(local.get("project.json", b"")))
        cloud_name = _names(_as_json(cloud.get("project.json", b"")))

        def _same(a, b):
            return a.strip().casefold() == b.strip().casefold()

        #: Folded the same way `nameState` folds, or a case-only difference read
        #: as "renamed" beside a `nameState` of "same" - two halves of one result
        #: disagreeing about the one thing the row was showing.
        renamed = bool(local_name and cloud_name
                       and not _same(local_name, cloud_name))

        if cloud_name and local_name:
            internal_ok = _same(local_name, cloud_name)
            file_ok = _same(local_file_stem, cloud_name) if local_file_stem else internal_ok
            out["nameState"] = ("same" if internal_ok and file_ok else
                                "internal_only" if file_ok else
                                "file_only" if internal_ok else "both")
        # Deliberately *not* returned: the cloud project's name. The caller already
        # has it from the ledger row, and this result reaches toasts and the log -
        # the rule-zero test caught it going in here and was right to.

        design_diffs = []
        meta_diffs = []

        for member in sorted(set(local) | set(cloud)):
            if data_only and member.startswith(FILE_MEMBER_PREFIXES):
                continue
            in_local, in_cloud = member in local, member in cloud
            is_meta = member in METADATA_MEMBERS
            is_image = member.startswith("image-")

            if in_local != in_cloud:
                entry = {"member": member,
                         "state": "only in local" if in_local else "only in cloud"}
                (meta_diffs if is_meta else design_diffs).append(entry)
                continue

            if is_image:
                out["imagesCompared"] += 1
                # Images are opaque bytes, so the hash *is* the comparison. This is
                # what catches a re-cropped floor plan, which every JSON document
                # would report as unchanged.
                if hashlib.sha256(local[member]).hexdigest() != \
                        hashlib.sha256(cloud[member]).hexdigest():
                    design_diffs.append({"member": member, "state": "differs",
                                         "kind": "floor plan image"})
                continue

            ldoc, cdoc = _as_json(local[member]), _as_json(cloud[member])
            if ldoc is None or cdoc is None:
                if local[member] != cloud[member]:
                    (meta_diffs if is_meta else design_diffs).append(
                        {"member": member, "state": "differs"})
                continue

            if _canonical(ldoc) == _canonical(cdoc):
                continue

            if member == "project.json":
                # Strip the name too and see whether anything else moved. This is
                # the line that separates "renamed" from "redesigned".
                l2 = _strip_volatile(ldoc)
                c2 = _strip_volatile(cdoc)
                for doc in (l2, c2):
                    if isinstance(doc.get("project"), dict):
                        for key in NAME_KEYS:
                            doc["project"].pop(key, None)
                if json.dumps(l2, sort_keys=True) == json.dumps(c2, sort_keys=True):
                    continue
                meta_diffs.append({"member": member, "state": "differs"})
                continue

            detail = _describe_collection(ldoc, cdoc)
            entry = {"member": member, "state": "differs"}
            if detail:
                entry.update(detail)
            elif isinstance(ldoc, dict) and isinstance(cdoc, dict):
                entry["fields"] = _differing_fields([(ldoc, cdoc)])
            (meta_diffs if is_meta else design_diffs).append(entry)

        out["differences"] = (design_diffs + meta_diffs)[:MAX_REPORTED_MEMBERS]
        out["designDiffers"] = bool(design_diffs)
        out["renamedOnly"] = bool(renamed and not design_diffs)
        out["surveyDataIncomplete"] = bool(out["surveyGaps"]["local"]
                                           or out["surveyGaps"]["cloud"])
        out["identical"] = (not design_diffs and not meta_diffs and not renamed
                            and not out["surveyDataIncomplete"])
        out["renamed"] = renamed
        out["summary"] = _summarise(out, design_diffs, renamed)
    finally:
        lz.close()
        cz.close()

    return out


def _gap_sentence(out) -> str:
    """Which side is short, in words that say what is actually lost."""
    gaps = out["surveyGaps"]
    sides = [("local file", gaps["local"]), ("cloud copy", gaps["cloud"])]
    parts = ["the %s is missing %d survey file%s"
             % (name, n, "" if n == 1 else "s") for name, n in sides if n]
    return ("Survey data is incomplete: " + " and ".join(parts) + " its "
            "surveys refer to, so the signal and noise samples are not in "
            "it.")


def _summarise(out, design_diffs, renamed) -> str:
    if out.get("surveyDataIncomplete"):
        if not design_diffs:
            return _gap_sentence(out)
        return _gap_sentence(out) + " " + _summarise_diffs(
            out, design_diffs, renamed)
    return _summarise_diffs(out, design_diffs, renamed)


def _summarise_diffs(out, design_diffs, renamed) -> str:
    if out["identical"]:
        # The design and the project name agree; only the file on disk is
        # called something else. That is not a difference in the project, but
        # the row pairs these two by name, so saying nothing invites the
        # question "then why does this row look odd".
        if out.get("nameState") == "file_only":
            return ("Identical - though the file on disk is named differently "
                    "from the project inside it.")
        if out.get("dataOnly"):
            return "All project data matches the cloud copy."
        return "Identical - the cloud copy matches your local file."
    if out["renamedOnly"]:
        # Naming *which* name is the whole point. "A different name on each
        # side" told him two visibly identical names were different.
        state = out.get("nameState")
        if state == "internal_only":
            return ("Same design. The project name inside the file still reads "
                    "the old name - the file names match.")
        if state == "file_only":
            return ("Same design. The file on disk has a different name from "
                    "the project - the project names match.")
        if state == "both":
            return ("Same design. Both the file name and the project name "
                    "inside it differ from the cloud.")
        return "Same design - only the name differs."
    if not design_diffs:
        return ("No design change - only bookkeeping differs (dates, revision "
                "history).")

    parts = []
    for d in design_diffs[:4]:
        if d.get("kind") == "floor plan image":
            parts.append("a floor plan image")
            continue
        noun = d.get("noun")
        if noun:
            #: Each count names the side it is on. "added" and "removed" said
            #: neither: they are measured from the local file, so "1 added"
            #: meant "only in the cloud copy", and nothing on the row said so.
            bits = []
            for key, label in (("added", "only in cloud"),
                               ("removed", "only in local"),
                               ("changed", "changed")):
                if d.get(key):
                    bits.append("%d %s" % (d[key], label))
            parts.append("%s (%s)" % (noun, ", ".join(bits)) if bits else noun)
        else:
            parts.append(d["member"].replace(".json", ""))
    more = len(design_diffs) - len(parts)
    text = ", ".join(parts) + (" and %d more" % more if more > 0 else "")
    return "Real changes: " + text + ("; also renamed." if renamed else ".")
