"""Put a wall-type template into an .esx, server-side.

Quick Walls has done this since the beginning, but in the browser with JSZip.
That is fine when the browser is the whole workflow; it is not fine for a
preparation pass that also trims the canvas and injects a requirement area,
because both of those are Python. Doing walls in the browser would mean the
file bouncing to the server and back mid-pass, which is the same set of round
trips he asked to be rid of, in a nicer wrapper.

**Adding, not swapping.** Quick Walls remaps drawn segments from one type to
another. This does not touch ``wallSegments.json`` at all - it makes the types
available so he can draw with them, which is what preparation means. Nothing
that is already drawn changes.

**The template wins, the way it does in Quick Walls.** A type the project
already has is replaced by the template's version, keeping the project's own id
so every wall already drawn with it still points at it. This used to be the
other way round - "a type already in the project wins" - and it meant his
template never reached a project at all: every Ekahau project already carries
Ekahau's twenty-one stock types, his template is those same twenty-one with his
colours and his number-key layout plus five of his own, so Prep added the five
and skipped everything that made it *his*. Quick Walls got the same rule wrong
once and was put back (see CLAUDE.md, "A wall template updates every type it
carries"); a template that means one thing in Quick Walls and another in Prep
is not a template.

A type the template carries unchanged is left alone and not reported as work,
so a second run over a prepared project still has nothing to do.

Same posture as everything else here that writes to an .esx: ``metersPerUnit``
and every other member are passed through byte-identical, the rebuild goes to
a temp file that is renamed over the top, and anything that cannot be verified
is refused rather than guessed at.
"""
from __future__ import annotations

import json
import shutil
import uuid
import zipfile
from pathlib import Path
from tools import esx_guard
from tools import esx_stamp

MEMBER = "wallTypes.json"


def _key(name) -> str:
    """How two wall types are decided to be the same one.

    By name, folded and stripped. Ids are useless for this - a template carries
    whatever ids it was captured with, and two projects that both have a
    "Concrete" will not agree on one. The name is what he sees in Ekahau and
    what he means when he says the project already has it.
    """
    return " ".join(str(name or "").split()).casefold()


def _words(name) -> tuple:
    """The same name with Ekahau's own renaming folded out.

    Ekahau renamed its stock wall types between releases: "Dry Wall" became
    "Wall, Dry", "Thin Door" became "Door, Thin", "Thick Window" became
    "Window, Thick". An exact name match sees those as different types, so a
    project made in an older release collected a second copy of each - one real
    run came out with 43 wall types and ten near-duplicate pairs, which is not
    a project anybody wants to open.

    Same words, in any order, with punctuation dropped: that is the same type
    under a new name. Different words are left alone, so "Wall, Dry" and
    "Wall, Dry, Hollow" stay two types, and none of his own five - Framery Pod,
    the steel and rack walls - collides with anything stock.
    """
    cleaned = "".join(c if (c.isalnum() or c.isspace()) else " " for c in str(name or ""))
    return tuple(sorted(cleaned.casefold().split()))


def _read_members(path: Path) -> dict:
    """The one member this module changes, by name. Nothing else is read: the
    rest of the project is copied across, one member at a time, on write."""
    with esx_guard.open_zip(path) as z:
        return {MEMBER: z.read(MEMBER)} if MEMBER in z.namelist() else {}


def _stock_key(wt) -> str:
    """Ekahau's own ``key`` ("Concrete", "ThickWindow"), which survives the
    renames the display name went through. Quick Walls matches on it first."""
    return str((wt or {}).get("key") or "").strip()


def _same(a: dict, b: dict) -> bool:
    """Whether two wall types are identical apart from their id."""
    strip = lambda w: {k: v for k, v in w.items() if k != "id"}
    return strip(a) == strip(b)


def _match(existing: list):
    """A finder for the project's own copy of a template type: by Ekahau key,
    then by name, then by the same words in another order (Ekahau's renaming).
    """
    by_stock = {}
    by_name = {}
    by_words = {}
    for i, w in enumerate(existing):
        sk = _stock_key(w)
        if sk:
            by_stock.setdefault(sk, i)
        by_name.setdefault(_key(w.get("name")), i)
        by_words.setdefault(_words(w.get("name")), i)

    def find(wt):
        sk = _stock_key(wt)
        if sk and sk in by_stock:
            return by_stock[sk]
        k = _key(wt.get("name"))
        if k in by_name:
            return by_name[k]
        return by_words.get(_words(wt.get("name")))
    return find


def _stock_keys() -> frozenset:
    """Ekahau's own keys for its stock wall types, read from the shipped
    ``ekahau_defaults.json``. Empty when that file cannot be read, which the
    plan reports as "not known" rather than calling every type the template's
    own."""
    from tools import template_store
    try:
        doc = json.loads(Path(template_store.DEFAULTS_FILE).read_text(encoding="utf-8"))
        return frozenset(k for k in (_stock_key(w) for w in doc["wallTypes"]) if k)
    except (OSError, ValueError, KeyError, TypeError):
        return frozenset()


def _attenuation(wt: dict):
    return sorted(
        ((p or {}).get("band") or "", (p or {}).get("attenuationFactor") or 0)
        for p in (wt.get("propagationProperties") or []))


#: What an update can change, in the words the Prep page uses for them.
_CHANGE_LABELS = (
    ("name", lambda w: w.get("name")),
    ("colour", lambda w: str(w.get("color") or "").lower()),
    ("number key", lambda w: w.get("keybindNumber")),
    ("attenuation", _attenuation),
    ("thickness", lambda w: w.get("thickness")),
    ("height", lambda w: (w.get("lowerEdge"), w.get("upperEdge"))),
)

#: Fields the labels above already cover (and the id, which never counts).
_COVERED = {"id", "name", "color", "keybindNumber", "propagationProperties",
            "thickness", "lowerEdge", "upperEdge"}


def _what_differs(have: dict, wt: dict) -> list:
    """The things about a type that applying the template would change, as
    short labels. A difference that is none of those is "other settings", so a
    row never claims to change something while naming nothing."""
    out = [label for label, read in _CHANGE_LABELS if read(have) != read(wt)]
    rest = lambda w: {k: v for k, v in w.items() if k not in _COVERED}
    if rest(have) != rest(wt):
        out.append("other settings")
    return out


def _colour(wt: dict):
    c = str(wt.get("color") or "")
    ok = len(c) in (4, 7, 9) and c.startswith("#") and all(
        ch in "0123456789abcdefABCDEF" for ch in c[1:])
    return c if ok else None


def plan_into_members(members: dict, wall_types: list) -> dict:
    """What applying these types would do, without doing it.

    ``add`` are new to the project, ``update`` replace the project's own copy
    (``was`` names it, which differs when Ekahau renamed it), ``unchanged``
    counts the ones already exactly as the template has them, and ``skip`` is
    only for entries that cannot be applied at all.

    Each entry also says whether it is one of Ekahau's own stock types
    (``stock``; ``None`` when the stock list could not be read), the colour to
    show beside it, and for an update ``changes``, the labels of what differs.
    ``same`` lists the unchanged ones the same way, so the page can show the
    whole template instead of only the part that is work.
    """
    if MEMBER not in members:
        return {"error": "This project has no wallTypes.json, so there is "
                         "nothing to add types to."}
    try:
        doc = json.loads(members[MEMBER])
        existing = doc["wallTypes"]
    except (ValueError, KeyError, TypeError) as exc:
        return {"error": f"wallTypes.json could not be read: {exc}"}

    find = _match(existing)
    stock_keys = _stock_keys()

    def describe(wt, **more):
        entry = {"name": wt.get("name"), "color": _colour(wt),
                 "stock": (_stock_key(wt) in stock_keys) if stock_keys else None}
        entry.update(more)
        return entry

    add, update, skip, same = [], [], [], []
    unchanged = 0
    seen, seen_words, seen_targets = set(), set(), set()
    for wt in wall_types or []:
        name = wt.get("name")
        k = _key(name)
        if not k:
            skip.append({"name": name or "(unnamed)",
                         "why": "the template entry has no name"})
            continue
        w = _words(name)
        at = find(wt)
        if k in seen or w in seen_words or (at is not None and at in seen_targets):
            skip.append({"name": name,
                         "why": "the template names this type twice"})
            continue
        seen.add(k)
        seen_words.add(w)
        if at is None:
            add.append(describe(wt))
            continue
        seen_targets.add(at)
        have = existing[at]
        if _same(have, wt):
            unchanged += 1
            same.append(describe(wt))
            continue
        update.append(describe(wt, was=have.get("name"),
                               changes=_what_differs(have, wt)))
    return {"ok": True, "add": add, "update": update, "unchanged": unchanged,
            "same": same, "skip": skip, "existing": len(existing),
            "total": len(existing) + len(add)}


def inject_into_members(members: dict, wall_types: list) -> dict:
    """Apply the template to ``members`` in place.

    Returns the same report ``plan_into_members`` gives, so a preview and a run
    describe themselves identically - the preview is not a second description
    that can drift from what actually happens.
    """
    plan = plan_into_members(members, wall_types)
    if plan.get("error"):
        return plan

    doc = json.loads(members[MEMBER])
    existing = doc["wallTypes"]
    find = _match(existing)
    used_ids = {w.get("id") for w in existing if w.get("id")}
    # The first entry of a name, as `plan_into_members` keeps it: a dict
    # comprehension keeps the last, and the preview would describe one wall
    # type while another was written.
    by_key = {}
    for w in wall_types or []:
        by_key.setdefault(_key(w.get("name")), w)
    incoming = []

    for entry in plan["update"]:
        source = by_key[_key(entry["name"])]
        at = find(source)
        wt = json.loads(json.dumps(source))       # never share structure
        # The project's id, not the template's: wall segments reference the
        # type by id, and this is what keeps every drawn wall on it.
        wt["id"] = existing[at].get("id") or wt.get("id") or str(uuid.uuid4())
        existing[at] = wt
        incoming.append(wt)

    for entry in plan["add"]:
        source = by_key[_key(entry["name"])]
        wt = json.loads(json.dumps(source))
        # Keep the template's id when it is free. A template captured out of
        # another project carries that project's ids, and two projects can
        # legitimately collide, so a taken id gets a fresh one rather than
        # overwriting whatever already answers to it.
        if not wt.get("id") or wt["id"] in used_ids:
            wt["id"] = str(uuid.uuid4())
        used_ids.add(wt["id"])
        existing.append(wt)
        incoming.append(wt)

    _resolve_keybind_collisions(existing, incoming)

    members[MEMBER] = (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    return plan


def _resolve_keybind_collisions(existing: list, added: list) -> None:
    """One number key, one wall type. The incoming type wins.

    ``added`` is the type objects this pass wrote, new or replaced.

    Adding types without touching this leaves two wall types claiming the same
    slot, and in Ekahau a number key can only draw one of them - so a shortcut
    he has used for months silently starts drawing something else, or nothing.

    Found by applying his template to a project holding Ekahau's stock types:
    the project's "Wall, Concrete" carried Ekahau's slot 5, his template put
    "Door, Steel Fire/Exit" on 5, and the result had two types on 5 and nothing
    on 2. Nothing errored, and the file opened.

    Quick Walls has always done this - `mergeTemplateTypes` in `walls.js` drops
    the older binding with the same reasoning written beside it. Injection is
    the other way his template reaches a project, through Prep, and it did not.
    Keeping the two in step matters more than which rule wins: a shortcut that
    depends on which tool applied the template is not a shortcut.

    Only bindings the *incoming* types claim are resolved. A collision already
    sitting in the project is his and is left alone - this adds types, it does
    not tidy up after Ekahau.
    """
    incoming = {id(w) for w in added}
    claimed = {}
    for wt in existing:
        if id(wt) in incoming:
            num = wt.get("keybindNumber")
            if isinstance(num, int) and 1 <= num <= 9:
                claimed[num] = id(wt)
    for wt in existing:
        num = wt.get("keybindNumber")
        if num in claimed and id(wt) != claimed[num]:
            wt.pop("keybindNumber", None)


def plan_injection(esx_path, wall_types: list) -> dict:
    path = Path(esx_path)
    if not path.is_file():
        return {"error": f"No such project: {path}"}
    try:
        members = _read_members(path)
    except (OSError, zipfile.BadZipFile) as exc:
        return {"error": f"Could not read the project: {exc}"}
    return plan_into_members(members, wall_types)


def inject(esx_path, wall_types: list, dest=None) -> dict:
    """Write the types into the project.

    ``dest`` writes a copy and leaves the source alone, which is how the
    preparation pass chains steps. With no ``dest`` the project is rewritten
    in place, through a temp file that is renamed over the top - so the `.esx`
    is either entirely the old one or entirely the new one.

    **Nothing is copied aside first.** Quick Walls, the only thing a person
    drives this from, hands the result back as a browser download under a new
    name and never touches the original at all.
    """
    path = Path(esx_path)
    if not path.is_file():
        return {"error": f"No such project: {path}"}
    try:
        members = _read_members(path)
    except (OSError, zipfile.BadZipFile) as exc:
        return {"error": f"Could not read the project: {exc}"}

    report = inject_into_members(members, wall_types)
    if report.get("error"):
        return report
    if not report["add"] and not report["update"]:
        return {**report, "ok": True, "written": False,
                "note": "Every type in the template is already in this project, "
                        "exactly as the template has it."}

    target = Path(dest) if dest else path

    tmp = target.with_suffix(target.suffix + ".wd-inject.tmp")
    try:
        # `dest` may be another file; the source is still `path`.
        esx_guard.copy_with_replacements(
            path, tmp, {MEMBER: members[MEMBER], **esx_stamp.replacement(path)})
        tmp.replace(target)
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        return {"error": f"Write failed, the project was not changed: {exc}"}

    return {**report, "ok": True, "written": True, "path": str(target)}
