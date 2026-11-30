"""
WD Wireless Tools — ESX Trimmer

Ekahau's CAD import routinely lands a building drawing on a canvas many times
its size — 10000x7500 with the plan occupying 15-20% of it is typical.  The
whole canvas ships inside the .esx, so the file is mostly empty pixels.

This module crops each floor plan image to its content and rebases every piece
of coordinate metadata by the same offset, so the project still opens correctly
in Ekahau.

Coordinate space
----------------
Every coordinate in an .esx — access points, wall points, area polygons,
reference-point projections, survey route points — lives in *full image pixel
space*, the same space as the floor plan's own ``cropMinX/Y/MaxX/Y`` rectangle.
That was verified against 109 real projects: 2832 of 2832 coordinates fell
inside their floor's crop rect.  Because they share one space, a physical crop
is a single translation applied uniformly to all of them, including the crop
rect itself.  There is no double-application hazard.

What it refuses
---------------
The tool would rather do nothing than corrupt a project, so it refuses per
floor and explains why:

  * A vector plan whose ``<svg>`` root cannot be read — there is nothing to
    move the window on.  An SVG that *can* be read is cropped by editing its
    ``viewBox`` rather than its pixels, and a companion raster, where Ekahau
    wrote one, takes the same region in its own resolution.  The two axes are
    scaled independently on purpose: Ekahau renders a 792x612 plan to 5000x3863
    and 612 x (5000/792) is 3863.6, so the rasteriser rounded and one shared
    ratio would refuse every real file over the artefact.
  * A raster in a format a crop cannot re-encode as itself.  PNG, JPEG, BMP,
    GIF, TIFF and WebP all round-trip through Pillow and are cropped; the crop
    never changes what the file is, because an .esx carries a GIF only because
    Ekahau accepted a GIF.  **WBMP is the one Ekahau supports and this cannot
    touch**, from both ends at once: it has no magic number, so only
    ``images.json``'s ``imageFormat`` can name it, and Pillow ships no WBMP
    codec in either direction.  It is named from its declaration and refused by
    name rather than as "unrecognised".
  * An image holding more than one frame — an animated GIF, a multipage TIFF.
    A crop would keep the first and drop the rest without erroring, which is
    the worst shape a loss can take.
  * Populated ``gpsReferencePoints`` — geo-anchored plans, shape never observed
    (0 of 173 floors), so the correct offset behaviour is unknown.
  * Content that already fills most of the canvas — nothing worth reclaiming.
  * Empty floor plans — cropping to nothing is worse than leaving them alone.

``wallTypes.json`` and ``metersPerUnit`` are never touched; ``metersPerUnit``
is asserted byte-identical after the rewrite and aborts the whole file if it
ever moves, because scale drift silently ruins every attenuation calculation
downstream.

Pillow ships in requirements.txt, so a normal install already has it, and the
installers' dependency probe checks for it.  It is still imported lazily: both
install scripts treat a pip failure as a warning and carry on, so on a machine
where the wheel will not install the rest of the suite keeps working and only
this tool has to explain itself.
"""
from __future__ import annotations

import io
import json
import re
import struct
import zipfile
from dataclasses import dataclass, field
from pathlib import Path

from tools import image_format
from tools import esx_guard
from tools import esx_stamp

# Files whose entries carry `location.coord` and a `location.floorPlanId`.
POINT_FILES = {
    "accessPoints.json": "accessPoints",
    "wallPoints.json": "wallPoints",
    "interferers.json": "interferers",
    "pictureNotes.json": "pictureNotes",
}

# Files whose entries carry a top-level `floorPlanId` and an `area` polygon.
AREA_FILES = {
    "areas.json": "areas",
    "attenuationAreas.json": "attenuationAreas",
    "exclusionAreas.json": "exclusionAreas",
}

# Never rewritten, listed so the intent is explicit rather than implied by
# absence.  AP position lives only in accessPoints.json; the radio files
# reference an AP by id and carry no geometry of their own.
NEVER_TOUCH = (
    "wallTypes.json",
    "accessPointMeasurements.json",
    "notes.json",
    "requirements.json",
    "buildingFloors.json",
    "surveyLookups.json",
)

# Carry no geometry either, but they reference objects that do. A drawn box
# that cuts an access point away has to take its radios with it, and one that
# cuts a wall point has to take the segments built on it - otherwise the
# project ships with ids pointing at things that are gone. They are rewritten
# only for that reason: an automatic trim never drops anything, so it never
# touches them, and the guard below holds that.
CUT_CASCADE = (
    "wallSegments.json",
    "simulatedRadios.json",
    "measuredRadios.json",
)

DEFAULT_MARGIN = 10

FEET_PER_METRE = 3.280839895013123
#: Exact, by definition.  Used so a preset chosen in feet is stored as the
#: metres that number really is, rather than as a rounded approximation.
METRES_PER_FOOT = 0.3048

MARGIN_PRESET_FEET = {
    "tight":       3,
    "normal":     10,
    "wide":       20,
    "extra-wide": 35,
    "parking-lot": 200,
}
#: The same presets in metres, which is what the trimmer actually works in.
MARGIN_PRESETS = {k: round(v * METRES_PER_FOOT, 4)
                  for k, v in MARGIN_PRESET_FEET.items()}
DEFAULT_MARGIN_PRESET = "normal"
#: What the custom box starts at when nobody has set one. His number, and the
#: reason it is a box rather than a constant is that he said "I don't know if
#: 200 ft is the magic number, I just threw it out".
DEFAULT_CUSTOM_MARGIN_FEET = 200


def parse_margin(raw, default=DEFAULT_MARGIN_PRESET):
    """Read a margin off the wire.

    Three forms, and they have to stay distinguishable:

    * a preset name          -> that preset
    * ``"60.96m"``           -> that many **metres**, as a float
    * a bare integer         -> that many **pixels**, the legacy form that
                                predates presets and still means pixels to
                                ``_plan_floor``

    The trailing ``m`` is what keeps a custom distance from being read as a
    pixel count: ``60`` and ``60m`` are both plausible requests and mean very
    different things.
    """
    raw = (raw or "").strip()
    if not raw:
        return default
    if raw in MARGIN_PRESETS:
        return raw
    if raw[-1:].lower() == "m":
        try:
            metres = float(raw[:-1])
        except ValueError:
            return default
        return metres if metres > 0 else default
    try:
        return int(raw)
    except ValueError:
        return default


def margin_px(preset_or_metres, meters_per_unit=None):
    """Convert a margin preset name or metre value to pixels.

    Falls back to ``DEFAULT_MARGIN`` (10 px) when the plan carries no scale
    (``metersPerUnit`` is None or zero), which keeps the old behaviour on
    files that lack the field.
    """
    if isinstance(preset_or_metres, str):
        metres = MARGIN_PRESETS.get(preset_or_metres, 0)
    else:
        metres = float(preset_or_metres)

    if metres <= 0:
        return DEFAULT_MARGIN

    if not meters_per_unit or meters_per_unit <= 0:
        return DEFAULT_MARGIN

    # One pixel, not ten.  The old floor was `max(DEFAULT_MARGIN, ...)`, which
    # quietly replaced any distance smaller than ten pixels with ten pixels -
    # so on a coarsely-scaled plan the tightest presets all collapsed to the
    # same crop and none of them was the distance it claimed. A margin is
    # allowed to be small; what it is not allowed to be is a different number
    # from the one on the label.
    return max(1, int(round(metres / meters_per_unit)))


# Above this fraction of the canvas there is nothing worth reclaiming.
FILL_SKIP_RATIO = 0.90
# Column/row is "content" once it holds this share of the darkest column's ink.
DENSITY_CUTOFF = 0.001
# Never demand more of one row or column than its busiest can supply.
DENSITY_PEAK_CAP = 0.5
INK_THRESHOLD = 245


class TrimError(Exception):
    """Raised when a file must not be trimmed at all."""


@dataclass
class FloorResult:
    floor_id: str
    name: str
    action: str               # "trimmed" | "skipped" | "refused"
    reason: str = ""
    old_size: tuple | None = None
    new_size: tuple | None = None
    offset: tuple | None = None
    #: "auto" when the bounds were detected, "manual" when the user drew them.
    source: str = "auto"
    #: The box actually used, in image pixels, so the page can draw it back.
    box: tuple | None = None
    #: Objects a drawn box would leave off the plan, named and located so the
    #: page can mark them on the canvas instead of reporting a bare count.
    stranded: list = field(default_factory=list)
    stranded_count: int = 0
    #: Objects cut away because they sat outside a drawn box.
    dropped_count: int = 0
    #: Metres of drawing beyond the content in each direction, before any
    #: margin was applied: ``{"left": .., "top": .., "right": .., "bottom": ..}``.
    #: None on a plan with no scale, or where no ink was measured.
    clearance: dict | None = None
    #: A vector plan an earlier trim left without its page behind the drawing,
    #: put back on this save. Independent of ``action``: a floor with nothing
    #: left to cut can still need it.
    repaired: bool = False

    @property
    def trimmed(self) -> bool:
        return self.action == "trimmed"


@dataclass
class TrimReport:
    source: Path
    floors: list = field(default_factory=list)
    bytes_before: int = 0
    bytes_after: int = 0
    written: bool = False

    @property
    def trimmed_count(self) -> int:
        return sum(1 for f in self.floors if f.trimmed)

    @property
    def repaired_count(self) -> int:
        return sum(1 for f in self.floors if f.repaired)

    @property
    def grew(self) -> bool:
        return bool(self.written and self.bytes_after > self.bytes_before)

    def summary(self) -> str:
        parts = [
            f"{self.source.name}: {self.trimmed_count} of {len(self.floors)} floor plans trimmed"
        ]
        if self.repaired_count:
            parts.append(f"{self.repaired_count} repaired")
        if self.bytes_before and self.bytes_after:
            delta = self.bytes_after - self.bytes_before
            pct = abs(delta) / self.bytes_before * 100
            word = "larger" if delta > 0 else "smaller"
            parts.append(f"{_mb(self.bytes_before)} -> {_mb(self.bytes_after)} ({pct:.0f}% {word})")
        return ", ".join(parts)


def _mb(n: int) -> str:
    return f"{n / 1_048_576:.1f} MB"


def _require_pillow():
    try:
        from PIL import Image  # noqa: F401
    except ImportError as exc:  # pragma: no cover - depends on environment
        raise TrimError(
            "Trimming needs the Pillow imaging library, which is not installed.\n"
            "Install it with:  python -m pip install Pillow"
        ) from exc
    from PIL import Image
    return Image


def image_kind(blob: bytes) -> str:
    """Identify an image from its magic bytes rather than trusting metadata.

    The magic numbers live in ``tools.image_format`` because two copies of them
    is how one file comes to be two different things depending on which module
    is asking. The name is upper-cased here because it is what gets handed to
    Pillow as ``format=``.

    A format this tool cannot crop is still *named*: "unrecognised image format"
    and "a WBMP floor plan cannot be cropped" send somebody to different places,
    and only one of them is true.
    """
    kind = image_format.sniff(blob[:512])
    return kind.upper() if kind else "UNKNOWN"


def croppable(kind: str) -> bool:
    """Whether a crop can re-encode this format without changing what it is."""
    return kind.lower() in image_format.CROPPABLE_RASTERS


def png_size(blob: bytes) -> tuple | None:
    if blob[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    w, h = struct.unpack(">II", blob[16:24])
    return w, h


def content_bounds(image, margin: int = DEFAULT_MARGIN):
    """Bounding box of the drawn content, by row/column ink density.

    A strict min/max over dark pixels is defeated by JPEG ringing and stray
    speckle — one dark pixel in a corner and the box is the whole canvas.
    Summing ink per row and per column and cutting at a small percentile
    ignores that noise while still catching genuine thin linework.
    """
    grey = image.convert("L")
    w, h = grey.size
    # Subsample very large canvases; a 10000x7500 plan does not need every
    # pixel inspected to find its edges.
    step = max(1, min(w, h) // 1200)
    px = grey.load()
    cols = [0] * w
    rows = [0] * h
    for y in range(0, h, step):
        for x in range(0, w, step):
            if px[x, y] < INK_THRESHOLD:
                cols[x] += 1
                rows[y] += 1

    def span(counts):
        total = sum(counts)
        if not total:
            return None
        peak = max(counts)
        cutoff = max(1, int(DENSITY_CUTOFF * total))
        # The cutoff is a share of the *total* ink but is compared against a
        # single row or column, so on a dense image it asks for more than any
        # one row can hold and nothing ever qualifies - the whole plan then
        # reports "no detectable content". A photographed or heavily shaded
        # scan is exactly that case: one of his is 100% below the ink
        # threshold, giving a cutoff of 1794 against a peak column of 1085.
        # Capping at half the peak guarantees the densest row always counts,
        # and changes nothing on a sparse plan, where the cap is never the
        # smaller of the two.
        cutoff = min(cutoff, max(1, int(DENSITY_PEAK_CAP * peak)))
        hits = [i for i, c in enumerate(counts) if c >= cutoff]
        return (hits[0], hits[-1]) if hits else None

    sx, sy = span(cols), span(rows)
    if not sx or not sy:
        return None
    x0 = max(0, sx[0] - margin)
    y0 = max(0, sy[0] - margin)
    x1 = min(w, sx[1] + 1 + margin)
    y1 = min(h, sy[1] + 1 + margin)
    if x1 <= x0 or y1 <= y0:
        return None
    return x0, y0, x1, y1


def _expand_bounds(raw, margin, w, h):
    """Pad an ink box by *margin* pixels, clamped to the sheet.

    A margin never invents canvas. Asking for 200 ft on a sheet that only has
    80 ft of site drawn on it keeps all 80 and stops at the paper edge.
    """
    x0 = max(0, raw[0] - margin)
    y0 = max(0, raw[1] - margin)
    x1 = min(w, raw[2] + margin)
    y1 = min(h, raw[3] + margin)
    if x1 <= x0 or y1 <= y0:
        return None
    return x0, y0, x1, y1


def _clearance_metres(raw, w, h, meters_per_unit):
    """How much drawing lies beyond the content, each way, in metres.

    This is what tells someone whether a margin they are about to choose is a
    real choice or just "keep the whole sheet": a 200 ft margin on a plan
    carrying 80 ft of site beyond the building is the second one.  Returns
    ``None`` when the plan has no scale, because then there is no honest
    distance to quote.
    """
    if not meters_per_unit or meters_per_unit <= 0:
        return None
    m = float(meters_per_unit)
    return {
        "left": round(raw[0] * m, 2),
        "top": round(raw[1] * m, 2),
        "right": round((w - raw[2]) * m, 2),
        "bottom": round((h - raw[3]) * m, 2),
    }


#: How an object is described to the user when it falls outside a drawn box.
#: A count of 13 is unactionable; "Note: Rev A" sitting at 9,100 x 300 is not.
_KIND_LABELS = {
    "accessPoints.json": "Access point",
    "wallPoints.json": "Wall point",
    "interferers.json": "Interferer",
    "pictureNotes.json": "Picture note",
    "areas.json": "Area",
    "attenuationAreas.json": "Attenuation area",
    "exclusionAreas.json": "Exclusion area",
    "referencePoints.json": "Reference point",
}


def _floor_coords(members: dict, floor_id: str, placeholders=()):
    """Yield ``(coord, kind, name)`` for every coordinate on one floor.

    One traversal, used to bound the coordinates, to find the ones a drawn box
    would leave behind, and to name them. Separate copies of this walk would
    drift, and the consequence of missing a carrier is an object stranded off
    the plan - so the kind and the name ride along with the coordinate rather
    than being looked up again somewhere else.

    *placeholders* names requirement areas to leave out (see ``_run``).
    """
    def take(c):
        if isinstance(c, dict) and isinstance(c.get("x"), (int, float)):
            return c
        return None

    for name, key in POINT_FILES.items():
        kind = _KIND_LABELS.get(name, key)
        for item in _entries(members, name, key):
            loc = item.get("location") or {}
            if loc.get("floorPlanId") == floor_id:
                c = take(loc.get("coord"))
                if c:
                    yield c, kind, item.get("name") or item.get("title") or ""

    for name, key in AREA_FILES.items():
        kind = _KIND_LABELS.get(name, key)
        for item in _entries(members, name, key):
            if item.get("floorPlanId") == floor_id:
                if name == "areas.json" and item.get("id") in placeholders:
                    continue
                label = item.get("name") or ""
                for c in item.get("area") or []:
                    c = take(c)
                    if c:
                        yield c, kind, label

    for item in _entries(members, "referencePoints.json", "referencePoints"):
        # floorPlanId is per projection: one physical point can be projected
        # onto several floors, so filter inside the list, not outside it.
        label = item.get("name") or ""
        for proj in item.get("projections") or []:
            if proj.get("floorPlanId") == floor_id:
                c = take(proj.get("coord"))
                if c:
                    yield c, "Reference point", label

    for name in _survey_members(members):
        for survey in _entries(members, name, "surveys"):
            if survey.get("floorPlanId") != floor_id:
                continue
            label = survey.get("name") or ""
            for leg in survey.get("routePoints") or []:
                # routePoints is a list of lists, and the coordinate sits
                # directly under `location` rather than `location.coord`.
                for rp in (leg if isinstance(leg, list) else [leg]):
                    if isinstance(rp, dict):
                        c = take(rp.get("location"))
                        if c:
                            yield c, "Survey route point", label


#: Most a refusal will itemise. Enough to see the pattern; a survey walk can
#: strand thousands of route points and a list that long helps nobody.
MAX_STRANDED_LISTED = 40


def _describe(item) -> str:
    """"Access point 'AP-12' at 9100, 300" - something a person can act on."""
    label = f" '{item['name']}'" if item.get("name") else ""
    return f"{item['kind']}{label} at {item['x']:.0f}, {item['y']:.0f}"


def stranded_objects(members: dict, floor_id: str, box):
    """Objects on *floor_id* that a crop to *box* would leave off the plan.

    Returns ``(items, total)``. Each item names what the object is, what it is
    called and where it sits, because the only useful thing to tell someone
    whose crop was refused is which things are in the way - a bare count sends
    them widening the box until the title block is back inside it, which is the
    one outcome the box was drawn to avoid.
    """
    x0, y0, x1, y1 = box
    items, total = [], 0
    seen = set()
    for c, kind, name in _floor_coords(members, floor_id):
        x, y = float(c["x"]), float(c["y"])
        if x0 <= x <= x1 and y0 <= y <= y1:
            continue
        total += 1
        # Areas and survey walks contribute many coordinates each; listing one
        # per object is what a person can read.
        key = (kind, name)
        if key in seen and name:
            continue
        seen.add(key)
        if len(items) < MAX_STRANDED_LISTED:
            items.append({"kind": kind, "name": name,
                          "x": round(x, 1), "y": round(y, 1)})
    return items, total


def _floor_coord_bbox(members: dict, floor_id: str, placeholders=()):
    """Bounding box of every coordinate that belongs to one floor.

    The crop must never land inside this box or metadata would end up off the
    image, so it is unioned into the final bounds.
    """
    xs, ys = [], []
    for c, _kind, _name in _floor_coords(members, floor_id, placeholders):
        xs.append(float(c["x"]))
        ys.append(float(c["y"]))
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)




def _entries(members: dict, name: str, key: str):
    doc = members.get(name)
    if not isinstance(doc, dict):
        return []
    items = doc.get(key)
    return items if isinstance(items, list) else []


#: The older layout keeps every walk in one ``surveys.json`` (see the v1.9.16
#: release note; report.js still reads it). Matching only ``survey-*.json``
#: left those walks unmoved by a crop, outside the bounds and unchecked.
_LEGACY_SURVEYS = "surveys.json"


def _survey_members(members: dict):
    return [n for n in members
            if n == _LEGACY_SURVEYS
            or (n.startswith("survey-") and n.endswith(".json"))]


def _shift_coord(c, dx: float, dy: float, clamp=None) -> bool:
    """Translate one coordinate, optionally holding it inside the new canvas.

    *clamp* is the new ``(width, height)``. Without it a coordinate outside the
    crop goes negative and the object lands off the drawing, which is why that
    case is refused by default. With it the object is pulled to the nearest
    edge: still visible, still selectable in Ekahau, and no longer where it
    was - which is a trade the user has to make knowingly, not one made for
    them.
    """
    if isinstance(c, dict) and isinstance(c.get("x"), (int, float)):
        x = float(c["x"]) - dx
        y = float(c["y"]) - dy
        if clamp:
            x = min(max(x, 0.0), float(clamp[0]))
            y = min(max(y, 0.0), float(clamp[1]))
        c["x"] = x
        c["y"] = y
        return True
    return False


def offset_metadata(members: dict, floor_id: str, dx: float, dy: float,
                    clamp=None) -> dict:
    """Subtract (dx, dy) from every coordinate belonging to *floor_id*.

    With *clamp* set to the new ``(width, height)``, anything that would end up
    outside the cropped canvas is pulled to its edge instead of going negative.
    """
    counts = {}

    def bump(k, n=1):
        if n:
            counts[k] = counts.get(k, 0) + n

    for name, key in POINT_FILES.items():
        n = 0
        for item in _entries(members, name, key):
            loc = item.get("location") or {}
            if loc.get("floorPlanId") == floor_id:
                n += _shift_coord(loc.get("coord"), dx, dy, clamp)
        bump(name, n)

    for name, key in AREA_FILES.items():
        n = 0
        for item in _entries(members, name, key):
            if item.get("floorPlanId") == floor_id:
                for c in item.get("area") or []:
                    n += _shift_coord(c, dx, dy, clamp)
        bump(name, n)

    n = 0
    for item in _entries(members, "referencePoints.json", "referencePoints"):
        for proj in item.get("projections") or []:
            if proj.get("floorPlanId") == floor_id:
                n += _shift_coord(proj.get("coord"), dx, dy, clamp)
    bump("referencePoints.json", n)

    for name in _survey_members(members):
        n = 0
        for survey in _entries(members, name, "surveys"):
            if survey.get("floorPlanId") != floor_id:
                continue
            for leg in survey.get("routePoints") or []:
                for rp in (leg if isinstance(leg, list) else [leg]):
                    if isinstance(rp, dict):
                        n += _shift_coord(rp.get("location"), dx, dy, clamp)
        bump(name, n)

    return counts


#: The root tag never sits far into the file, and these documents run to
#: megabytes - there is no reason to parse the whole thing to edit one element.
_SVG_HEAD_BYTES = 8192
_SVG_ROOT = re.compile(rb"<svg\b[^>]*>", re.S)
#: Anchored by what may not come before the name, not by `\b`: a word boundary
#: sits after a hyphen, so `stroke-width` or `data-height` on the root would
#: otherwise be read, and rewritten, as the size.
_SVG_NAME_START = rb"(?<![\w:.-])"
_SVG_ATTR = re.compile(
    _SVG_NAME_START + rb'((?:width|height|viewBox)\s*=\s*)(["\'])(.*?)\2', re.S)


def svg_viewport(blob: bytes):
    """The root element's ``width``/``height``/``viewBox``, or None.

    Returns ``(start, end, width, height, viewbox)`` where the first two are the
    byte span of the root tag. A missing viewBox is normal and means user units
    are the declared pixels, which is what Ekahau's own exporter writes.
    """
    m = _SVG_ROOT.search(blob[:_SVG_HEAD_BYTES])
    if not m:
        return None
    tag = m.group(0)
    attrs = {}
    for a in _SVG_ATTR.finditer(tag):
        attrs[a.group(1).split(b"=")[0].strip().decode("ascii").lower()] = a.group(3)

    def number(raw):
        if raw is None:
            return None
        try:
            return float(re.sub(rb"[a-zA-Z%]+$", b"", raw.strip()) or b"nan")
        except ValueError:
            return None

    w = number(attrs.get("width"))
    h = number(attrs.get("height"))
    vb = None
    if attrs.get("viewbox") is not None:
        parts = attrs["viewbox"].replace(b",", b" ").split()
        if len(parts) == 4:
            try:
                vb = tuple(float(v) for v in parts)
            except ValueError:
                vb = None
        if vb is None:
            return None          # a viewBox we cannot read is not one to edit
    if not w or not h or w <= 0 or h <= 0:
        return None
    return m.start(), m.end(), w, h, vb


def _svg_num(v: float) -> str:
    return f"{v:.6f}".rstrip("0").rstrip(".") or "0"


# Lengths a drawing can give as a percentage of the page, on the elements that
# take them from the page. Everything else a percentage appears on - gradient
# stops, filter regions - is measured against something a crop does not move.
_SVG_PCT_ELEMENT = re.compile(
    rb"<(?:rect|image|use|foreignObject|line|circle|ellipse|text|tspan)\b[^>]*>")
_SVG_PCT_ATTR = re.compile(
    rb'(\s)(x|y|width|height|x1|y1|x2|y2|cx|cy|r|rx|ry)(\s*=\s*)(["\'])\s*'
    rb'([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*%\s*\4')
_SVG_ACROSS = frozenset((b"x", b"width", b"x1", b"x2", b"cx", b"rx"))
_SVG_DOWN = frozenset((b"y", b"height", b"y1", b"y2", b"cy", b"ry"))
# A percentage inside any of these is of a box other than the page, so turning
# it into page units would move it. Only the unit declarations that change what
# an element's *content* is measured against count; a gradient's own units do
# not touch any element this edits.
_SVG_OTHER_BOX = re.compile(
    rb"<svg\b|<symbol\b|(?:clipPathUnits|maskContentUnits|patternContentUnits)"
    rb"\s*=\s*[\"']objectBoundingBox")


def _left_by_an_earlier_trim(w, h, vb) -> bool:
    """The root has the exact shape an earlier crop wrote.

    Ekahau writes no viewBox. Every crop before 2.190.0 added one whose size is
    the new width and height and whose origin is where the crop started. That
    is the signature; a crop from the origin (only the right and bottom cut)
    moved nothing and never needed repair.
    """
    return bool(vb and (vb[0] or vb[1])
                and abs(vb[2] - w) < 1e-6 and abs(vb[3] - h) < 1e-6)


def _percent_basis(w, h, vb):
    """The page size a percentage in this document was written against.

    For a document an earlier crop left behind, the page began at the user-space
    origin and reached at least to the far edge of what is shown - the original
    size is not recorded anywhere, and that is the smallest page that puts back
    everything visible. A "100%" background drawn from the origin then covers
    the window again, which is the case that matters.
    """
    if _left_by_an_earlier_trim(w, h, vb):
        return vb[0] + vb[2], vb[1] + vb[3]
    if vb:
        return vb[2], vb[3]
    return w, h


def _svg_percentages(body: bytes) -> bool:
    return any(_SVG_PCT_ATTR.search(tag)
               for tag in _SVG_PCT_ELEMENT.findall(body))


def svg_percentages_unresolvable(blob: bytes) -> bool:
    """True when a percentage is measured against a box other than the page.

    A crop has to turn page percentages into lengths, and inside a nested
    viewport or an object-bounding-box unit the same number means something
    else. Rather than guess, the floor is refused.
    """
    info = svg_viewport(blob)
    if info is None:
        return False
    body = blob[info[1]:]
    return _svg_percentages(body) and bool(_SVG_OTHER_BOX.search(body))


def _resolve_svg_percentages(body: bytes, basis) -> bytes:
    """Replace page percentages in *body* with the lengths they stood for.

    A percentage is of the viewBox, and a crop moves the viewBox: a background
    drawn at ``width="100%"`` from the origin stops covering a window that no
    longer starts there, and what shows through is whatever is behind the
    image. Fixed to the page it was written against, it covers what it did.
    """
    bw, bh = basis
    diag = ((bw * bw + bh * bh) / 2.0) ** 0.5

    def attr(m):
        name, pct = m.group(2), float(m.group(5)) / 100.0
        whole = bw if name in _SVG_ACROSS else bh if name in _SVG_DOWN else diag
        return (m.group(1) + name + m.group(3) + m.group(4)
                + _svg_num(pct * whole).encode() + m.group(4))

    return _SVG_PCT_ELEMENT.sub(lambda t: _SVG_PCT_ATTR.sub(attr, t.group(0)), body)


def repair_svg(blob: bytes):
    """Put back what an earlier crop lost from a vector plan, or None.

    Crops before 2.190.0 moved the viewBox and left page percentages in place,
    so a white page drawn at 100% stopped covering the plan and the drawing sat
    on transparency. Only the percentages change; the drawing is untouched.
    None when the document is not in that shape or has nothing to put back.
    """
    info = svg_viewport(blob)
    if info is None:
        return None
    start, end, w, h, vb = info
    if not _left_by_an_earlier_trim(w, h, vb):
        return None
    body = blob[end:]
    if not _svg_percentages(body) or _SVG_OTHER_BOX.search(body):
        return None
    return blob[:end] + _resolve_svg_percentages(body, _percent_basis(w, h, vb))


def crop_svg(blob: bytes, box) -> bytes:
    """Crop a vector floor plan by moving its window, not its pixels.

    An SVG has no pixel grid to cut, so the crop is a viewBox edit: the same
    drawing, shown through a smaller opening, with width and height reduced to
    match. The body is copied through untouched apart from one thing: a length
    given as a percentage of the page is written out as the length it was, since
    the page it was a percentage of is the thing being cut. Left alone, a white
    background drawn at 100% from the origin no longer covers the window.

    Where the document already carries a viewBox, the box arrives in the
    declared pixel space and is converted into user units before being applied,
    so a document whose user units are not pixels crops in the right place.
    """
    info = svg_viewport(blob)
    if info is None:
        raise TrimError("the SVG floor plan has no readable <svg> element to crop")
    start, end, w, h, vb = info
    x0, y0, x1, y1 = (float(v) for v in box)
    new_w, new_h = x1 - x0, y1 - y0
    if new_w <= 0 or new_h <= 0:
        raise TrimError("the crop of the SVG floor plan has no area")

    body = blob[end:]
    if _svg_percentages(body):
        if _SVG_OTHER_BOX.search(body):  # pragma: no cover - refused by _plan_floor
            raise TrimError("the SVG floor plan sizes parts of itself in "
                            "percentages a crop cannot keep")
        body = _resolve_svg_percentages(body, _percent_basis(w, h, vb))

    if vb:
        sx, sy = vb[2] / w, vb[3] / h
        view = (vb[0] + x0 * sx, vb[1] + y0 * sy, new_w * sx, new_h * sy)
    else:
        # No viewBox: user units are the declared pixels, which is what
        # Ekahau's exporter writes.
        view = (x0, y0, new_w, new_h)

    tag = blob[start:end]
    for attr, value in (("width", _svg_num(new_w)), ("height", _svg_num(new_h)),
                        ("viewBox", " ".join(_svg_num(v) for v in view))):
        pattern = re.compile(_SVG_NAME_START + attr.encode() + rb'\s*=\s*(["\']).*?\1',
                             re.S | re.I)
        replacement = f'{attr}="{value}"'.encode()
        if pattern.search(tag):
            tag = pattern.sub(replacement, tag, count=1)
        else:
            tag = tag[:-1].rstrip() + b" " + replacement + b">"
    return blob[:start] + tag + body


def _crop_image(blob: bytes, box, kind: str) -> bytes:
    """Crop and re-encode, keeping a JPEG as close to its original as possible."""
    if not croppable(kind):  # pragma: no cover - guarded by the caller
        raise TrimError(f"cannot crop image kind {kind}")
    Image = _require_pillow()
    im = Image.open(io.BytesIO(blob))
    im.load()
    out = io.BytesIO()
    cropped = im.crop(box)
    if kind not in ("PNG", "JPEG"):
        # BMP, GIF, TIFF and WebP: re-encode as what it already was. The format
        # is never changed by a crop - an .esx carrying a GIF carries it because
        # Ekahau accepted a GIF, and handing back a PNG under the same image id
        # is a decision this tool has no business making.
        #
        # A mode fix only ever fires on a source that was already unusual for
        # its format, and it is the one place a crop can lose something: a
        # palette is rebuilt when an RGB image is written as a GIF. Cropping
        # does not change a mode, so a file that was valid going in is written
        # back untouched.
        want = image_format.save_mode(kind, cropped.mode)
        if want:
            cropped = cropped.convert(want)
        cropped.save(out, format=kind)
    elif kind == "PNG":
        cropped.save(out, format="PNG", optimize=True)
    elif kind == "JPEG":
        # A crop forces one re-encode. Reusing the source's own quantization
        # tables and chroma sampling keeps that generation as close to the
        # original as JPEG allows: picking a `quality` number instead either
        # throws away detail the source had or inflates the file describing
        # detail it never had. Pillow's quality="keep" cannot be used because
        # cropping detaches the image from its original JPEG.
        if cropped.mode not in ("RGB", "L"):
            cropped = cropped.convert("RGB")
        kwargs = {"optimize": True}
        try:
            from PIL import JpegImagePlugin
            qtables = getattr(im, "quantization", None)
            sampling = JpegImagePlugin.get_sampling(im)
            if qtables:
                kwargs["qtables"] = qtables
            if isinstance(sampling, int):
                kwargs["subsampling"] = sampling
        except Exception:
            # Any surprise in the source's tables: fall back to a high quality
            # rather than failing the trim.
            kwargs = {"optimize": True, "quality": 92}
        try:
            cropped.save(out, format="JPEG", **kwargs)
        except (TypeError, ValueError, OSError):
            out = io.BytesIO()
            cropped.save(out, format="JPEG", quality=92, optimize=True)
    return out.getvalue()


def _companion(plan: dict, images: dict):
    """The floor's second image, if it has one: ``(id, blob)`` or None.

    ``imageId`` is the space coordinates live in; ``bitmapImageId`` is a render
    of the same plan at another resolution, which Ekahau writes for every vector
    import. Both have to receive the same crop, or the two stop agreeing about
    where the building is.
    """
    bid = plan.get("bitmapImageId")
    if not bid or bid == plan.get("imageId"):
        return None
    blob = images.get(bid)
    return (bid, blob) if blob is not None else None


def _plan_floor(members: dict, plan: dict, images: dict, margin,
                manual_box=None, placeholders=()) -> tuple:
    """Decide what to do with one floor. Returns (FloorResult, box or None).

    *margin* may be an ``int`` (pixel count, legacy), a ``float`` (metres), or
    a preset name like ``"normal"``.  When it is not a plain pixel count it is
    converted using the floor's own ``metersPerUnit``.

    *manual_box* is an ``(x0, y0, x1, y1)`` rectangle in image pixels that the
    user drew. Automatic detection reads a title block and a drawing frame as
    content, which is why a bare floor plate trims and a titled CAD sheet does
    not; a drawn box says what to keep and is taken at its word.
    """
    if isinstance(margin, int):
        mpx = margin
    else:
        mpx = margin_px(margin, plan.get("metersPerUnit"))
    fid = plan.get("id")
    name = plan.get("name") or "(unnamed)"

    def refuse(reason):
        return FloorResult(fid, name, "refused", reason), None

    def skip(reason):
        return FloorResult(fid, name, "skipped", reason), None

    if plan.get("gpsReferencePoints"):
        return refuse("floor plan is geo-anchored (gpsReferencePoints is populated)")

    image_id = plan.get("imageId")
    blob = images.get(image_id)
    if not image_id or blob is None:
        return refuse("floor plan image is missing from the archive")

    kind = image_kind(blob)
    if kind == "UNKNOWN":
        # The bytes said nothing we recognise. images.json's own ``imageFormat``
        # is the only thing that can name a WBMP - it has no magic number - so
        # the refusal can still say what the plan is rather than shrugging.
        declared = _declared_format(members, image_id)
        if declared:
            return refuse(f"a {declared} floor plan cannot be cropped")
        return refuse("unrecognised image format")
    if kind != "SVG" and not croppable(kind):
        return refuse(f"a {kind} floor plan cannot be cropped")

    # A vector plan has no pixel grid, so its size comes from the root element
    # and its crop is a viewBox edit rather than a cut. Coordinates live in this
    # same space either way, which is what makes both paths one operation
    # underneath: a translation by the crop offset.
    im = None
    companion = _companion(plan, images)
    if kind == "SVG":
        viewport = svg_viewport(blob)
        if viewport is None:
            return refuse("the SVG floor plan has no readable <svg> element to crop")
        if svg_percentages_unresolvable(blob):
            return refuse("the SVG floor plan sizes parts of itself in percentages "
                          "of a nested frame, which a crop cannot keep in place")
        w, h = int(round(viewport[2])), int(round(viewport[3]))
    else:
        Image = _require_pillow()
        im = Image.open(io.BytesIO(blob))
        w, h = im.size
        # An animated GIF or a multipage TIFF crops to its first frame and the
        # rest go. Nothing errors and the result opens, which is the worst
        # shape a loss can take, so it is refused instead. No real floor plan
        # has ever been observed with more than one frame; a file that has is
        # not the thing this tool was asked to crop.
        if getattr(im, "n_frames", 1) > 1:
            return refuse(
                f"the {kind} floor plan holds {im.n_frames} frames and only the "
                "first would survive a crop"
            )

    declared_w, declared_h = plan.get("width"), plan.get("height")
    if declared_w and abs(float(declared_w) - w) > 0.5:
        return refuse(
            f"floorPlans.json says {declared_w:.0f}x{declared_h:.0f} but the image is {w}x{h}"
        )
    if companion and not croppable(image_kind(companion[1])):
        ckind = image_kind(companion[1])
        return refuse(
            "the second image on this floor is a "
            f"{ckind if ckind != 'UNKNOWN' else 'format'} that cannot be cropped"
        )

    if manual_box is not None:
        return _plan_manual(members, plan, fid, name, manual_box, w, h, refuse, skip)

    if kind == "SVG":
        # There is no ink to measure on a vector document. Where Ekahau kept a
        # raster of the same plan the bounds are found there and divided back
        # into vector space; without one, a box has to be drawn instead.
        if not companion:
            return skip("a vector floor plan needs a drawn box; there is nothing "
                        "to measure content on")
        Image = _require_pillow()
        cim = Image.open(io.BytesIO(companion[1]))
        cbounds = content_bounds(cim, margin=0)
        if cbounds is None:
            return skip("floor plan has no detectable content")
        sx, sy = cim.size[0] / float(w), cim.size[1] / float(h)
        raw = (cbounds[0] / sx, cbounds[1] / sy, cbounds[2] / sx, cbounds[3] / sy)
    else:
        raw = content_bounds(im, margin=0)
    if raw is None:
        return skip("floor plan has no detectable content")
    # The ink is found once, with no margin, and the margin applied afterwards.
    # It used to be found again for every margin; measuring it once also leaves
    # the *unpadded* box in hand, which is the only thing that can answer "how
    # much drawing is there beyond the building on this sheet" - the question
    # behind choosing a margin at all.
    clearance = _clearance_metres(raw, w, h, plan.get("metersPerUnit"))
    bounds = _expand_bounds(raw, mpx, w, h)
    if bounds is None:
        return skip("content bounds collapsed to nothing")

    # The crop must contain the drawing, every coordinate, and whatever region
    # Ekahau itself is displaying. Union all three, then clamp.
    x0, y0, x1, y1 = bounds
    coord_box = _floor_coord_bbox(members, fid, placeholders)
    if coord_box:
        x0 = min(x0, coord_box[0] - mpx)
        y0 = min(y0, coord_box[1] - mpx)
        x1 = max(x1, coord_box[2] + mpx)
        y1 = max(y1, coord_box[3] + mpx)

    rect = _existing_crop_rect(plan, w, h)
    if rect:
        x0 = min(x0, rect[0])
        y0 = min(y0, rect[1])
        x1 = max(x1, rect[2])
        y1 = max(y1, rect[3])

    x0 = int(max(0, min(x0, w)))
    y0 = int(max(0, min(y0, h)))
    x1 = int(max(0, min(x1, w)))
    y1 = int(max(0, min(y1, h)))
    if x1 - x0 < 2 or y1 - y0 < 2:
        return skip("content bounds collapsed to nothing")

    if (x1 - x0) * (y1 - y0) >= FILL_SKIP_RATIO * w * h:
        res, _ = skip(f"content already fills {(x1-x0)*(y1-y0)/(w*h)*100:.0f}% of the canvas")
        res.clearance = clearance
        return res, None

    return (
        FloorResult(fid, name, "trimmed", old_size=(w, h),
                    new_size=(x1 - x0, y1 - y0), offset=(x0, y0),
                    clearance=clearance),
        (x0, y0, x1, y1),
    )


MIN_MANUAL_SIDE = 8


#: How far a box may stray past the sheet and still be taken as drawn on it.
#: A box dragged to the edge is stored as the edge, rounding included; the
#: same pixel PlanTrim's ``fitsSheet`` allows.
BOX_SHEET_SLACK = 1.0


def box_fits_sheet(box, w, h) -> bool:
    """Does *box* lie on a ``w`` x ``h`` sheet, give or take a pixel?

    Both editors clamp a drag to the sheet before it is sent or saved, so a box
    that overhangs was drawn on a different sheet. The case that matters: boxes
    are saved under the project's id, and a cropped copy keeps that id, so the
    box drawn on the full-size original came back for the smaller output.
    Clamping it to that sheet cropped the plan a second time and cut whatever
    had been placed on it since. An unknown sheet size cannot rule a box out.
    """
    try:
        x0, y0, x1, y1 = (float(v) for v in box)
    except (TypeError, ValueError):
        return False
    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    try:
        w, h = float(w or 0), float(h or 0)
    except (TypeError, ValueError):
        return True
    if not (w > 0 and h > 0):
        return True
    s = BOX_SHEET_SLACK
    return x0 >= -s and y0 >= -s and x1 <= w + s and y1 <= h + s


def _plan_manual(members, plan, fid, name, box, w, h, refuse, skip) -> tuple:
    """Honour a drawn box, refusing only what cannot be made safe.

    A drawn box is deliberately *not* unioned with the detected content or with
    Ekahau's own display rectangle. Both of those include the drawing frame and
    the title block, which is the whole reason the box exists - widening it back
    out would quietly undo the drag.

    What is not negotiable is that everything on the floor stays on the plan. A
    box that leaves an AP or a wall point outside the kept region would put that
    object at a negative coordinate, so that is refused with a count rather than
    written and explained afterwards.
    """
    try:
        x0, y0, x1, y1 = (int(round(float(v))) for v in box)
    except (TypeError, ValueError):
        return refuse("the drawn area could not be read as a rectangle")

    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    if not box_fits_sheet((x0, y0, x1, y1), w, h):
        return refuse(
            f"the drawn area ({x0}, {y0} to {x1}, {y1}) does not fit this "
            f"{w}x{h} plan - it was drawn on a larger copy of the sheet, and "
            "this one has already been cropped")
    x0 = max(0, min(x0, w))
    y0 = max(0, min(y0, h))
    x1 = max(0, min(x1, w))
    y1 = max(0, min(y1, h))

    if x1 - x0 < MIN_MANUAL_SIDE or y1 - y0 < MIN_MANUAL_SIDE:
        return refuse("the drawn area is too small to crop to")

    if (x1 - x0) >= w and (y1 - y0) >= h:
        return skip("the drawn area covers the whole canvas")

    return (
        FloorResult(fid, name, "trimmed", old_size=(w, h),
                    new_size=(x1 - x0, y1 - y0), offset=(x0, y0),
                    source="manual", box=(x0, y0, x1, y1)),
        (x0, y0, x1, y1),
    )


#: Files that reference an object by id rather than carrying geometry. When a
#: cut removes the object, these have to lose the reference too or the project
#: ships with a dangling id.
_AP_REFERENCING = (("simulatedRadios.json", "simulatedRadios"),
                   ("measuredRadios.json", "measuredRadios"))


def _inside(c, box) -> bool:
    x0, y0, x1, y1 = box
    return x0 <= float(c["x"]) <= x1 and y0 <= float(c["y"]) <= y1


def cut_outside(members: dict, floor_id: str, box, changed: set | None = None,
                keep=()) -> int:
    """Remove everything on *floor_id* that falls outside *box*.

    A drawn box is a pair of scissors: what is inside is kept and what is
    outside is gone. Cropping to one conference room and keeping the access
    points from the rest of the building would be the surprising behaviour, not
    this one.

    The only thing not left to the cut is referential integrity. An access
    point carries its radios by id in separate files and a wall point is
    referenced by its segments, so removing either without removing what points
    at it would ship a project with dangling ids - corruption the user cannot
    see and did not ask for. Those cascades are followed here.

    Every member it modifies is added to *changed*. The caller must write each
    one: a file whose only object on this floor was cut has nothing left for
    the offset to move, and keying the rewrite on the offset alone copied the
    original bytes through - the cut object came back, off the plan, while its
    radios were gone.

    *keep* names requirement areas to leave alone - the placeholders ``_run``
    fits onto the new canvas. A placeholder is the whole old canvas, so every
    corner lies outside any drawn box; cut first, it was gone before it could be
    fitted, and a Re-measure that then refused left the floor with no area.
    """
    if changed is None:
        changed = set()
    removed = 0
    dropped_aps: set = set()
    dropped_wall_points: set = set()

    for member, key in POINT_FILES.items():
        doc = members.get(member)
        if not isinstance(doc, dict) or not isinstance(doc.get(key), list):
            continue
        kept = []
        for item in doc[key]:
            loc = item.get("location") or {}
            coord = loc.get("coord")
            if loc.get("floorPlanId") == floor_id and isinstance(coord, dict)                     and isinstance(coord.get("x"), (int, float))                     and not _inside(coord, box):
                removed += 1
                if member == "accessPoints.json" and item.get("id"):
                    dropped_aps.add(item["id"])
                elif member == "wallPoints.json" and item.get("id"):
                    dropped_wall_points.add(item["id"])
                continue
            kept.append(item)
        if len(kept) != len(doc[key]):
            doc[key] = kept
            changed.add(member)

    # An area is a polygon: if any corner is outside the cut it is not wholly
    # kept, and half an attenuation area is a worse claim than none.
    for member, key in AREA_FILES.items():
        doc = members.get(member)
        if not isinstance(doc, dict) or not isinstance(doc.get(key), list):
            continue
        kept = []
        for item in doc[key]:
            if item.get("floorPlanId") == floor_id and not (
                    member == "areas.json" and item.get("id") in keep):
                pts = [c for c in (item.get("area") or [])
                       if isinstance(c, dict) and isinstance(c.get("x"), (int, float))]
                if pts and not all(_inside(c, box) for c in pts):
                    removed += 1
                    continue
            kept.append(item)
        if len(kept) != len(doc[key]):
            doc[key] = kept
            changed.add(member)

    # A reference point can be projected onto several floors; only this floor's
    # projection is cut.
    doc = members.get("referencePoints.json")
    if isinstance(doc, dict) and isinstance(doc.get("referencePoints"), list):
        for item in doc["referencePoints"]:
            projs = item.get("projections")
            if not isinstance(projs, list):
                continue
            kept = []
            for pr in projs:
                c = pr.get("coord") if isinstance(pr, dict) else None
                if pr.get("floorPlanId") == floor_id and isinstance(c, dict)                         and isinstance(c.get("x"), (int, float)) and not _inside(c, box):
                    removed += 1
                    continue
                kept.append(pr)
            if len(kept) != len(projs):
                item["projections"] = kept
                changed.add("referencePoints.json")

    # Survey route points are samples along a walk: drop the ones outside and
    # keep the rest of the walk, which is what cutting the sheet would leave.
    for member in _survey_members(members):
        doc = members.get(member)
        if not isinstance(doc, dict) or not isinstance(doc.get("surveys"), list):
            continue
        for survey in doc["surveys"]:
            if survey.get("floorPlanId") != floor_id:
                continue
            legs = survey.get("routePoints")
            if not isinstance(legs, list):
                continue
            new_legs = []
            for leg in legs:
                pts = leg if isinstance(leg, list) else [leg]
                keep = []
                for rp in pts:
                    c = rp.get("location") if isinstance(rp, dict) else None
                    if isinstance(c, dict) and isinstance(c.get("x"), (int, float))                             and not _inside(c, box):
                        removed += 1
                        continue
                    keep.append(rp)
                if len(keep) != len(pts):
                    changed.add(member)
                if keep:
                    new_legs.append(keep if isinstance(leg, list) else keep[0])
            survey["routePoints"] = new_legs

    # --- cascades, so nothing is left pointing at what was cut -------------
    if dropped_wall_points:
        doc = members.get("wallSegments.json")
        if isinstance(doc, dict) and isinstance(doc.get("wallSegments"), list):
            kept = [
                seg for seg in doc["wallSegments"]
                if not (set(seg.get("wallPoints") or []) & dropped_wall_points)
            ]
            if len(kept) != len(doc["wallSegments"]):
                doc["wallSegments"] = kept
                changed.add("wallSegments.json")
    if dropped_aps:
        for member, key in _AP_REFERENCING:
            doc = members.get(member)
            if isinstance(doc, dict) and isinstance(doc.get(key), list):
                kept = [r for r in doc[key]
                        if r.get("accessPointId") not in dropped_aps]
                if len(kept) != len(doc[key]):
                    doc[key] = kept
                    changed.add(member)

    return removed


def _assert_nothing_off_the_plan(members: dict, floor_id: str, w: float, h: float) -> None:
    """After a cut, no coordinate on this floor may sit off the new canvas.

    A negative coordinate is the one outcome nobody asked for: the object is
    neither kept nor cut, just invisible. Across 109 real projects not one of
    51,394 coordinates was ever negative, so Ekahau does not produce them and
    this tool will not be the first thing that does.
    """
    for c, kind, name in _floor_coords(members, floor_id):
        x, y = float(c["x"]), float(c["y"])
        if x < -0.5 or y < -0.5 or x > w + 0.5 or y > h + 0.5:
            label = f" {name!r}" if name else ""
            raise TrimError(
                f"internal error: {kind}{label} ended up at {x:.0f}, {y:.0f} on a "
                f"{w:.0f}x{h:.0f} floor plan; refusing to write it"
            )


def companion_box(box, from_size, to_size):
    """The same region, expressed in a companion image's own pixels.

    The axes are scaled independently on purpose. Ekahau renders a 792x612
    vector plan to 5000x3863, and 612 x (5000/792) is 3863.6 - the rasteriser
    rounded, so the two axes genuinely do not share one ratio. Insisting they
    match would refuse every real file of his for a rounding artefact.
    """
    fw, fh = float(from_size[0]), float(from_size[1])
    tw, th = float(to_size[0]), float(to_size[1])
    if fw <= 0 or fh <= 0 or tw <= 0 or th <= 0:
        raise TrimError("cannot map a crop onto an image of unknown size")
    sx, sy = tw / fw, th / fh
    x0 = max(0, min(int(round(box[0] * sx)), int(tw)))
    y0 = max(0, min(int(round(box[1] * sy)), int(th)))
    x1 = max(0, min(int(round(box[2] * sx)), int(tw)))
    y1 = max(0, min(int(round(box[3] * sy)), int(th)))
    if x1 - x0 < 1 or y1 - y0 < 1:
        raise TrimError("the crop maps to nothing in the companion image")
    return x0, y0, x1, y1


def _declared_format(members: dict, image_id: str) -> str:
    """What images.json says this image is, upper-cased, or ``""``.

    Believed only where the bytes say nothing. A declaration that disagrees
    with a recognised magic number loses, every time - the bytes are what the
    file is, and trusting the label over them is what named an SVG ``.png``.
    """
    doc = members.get("images.json")
    if not isinstance(doc, dict) or not isinstance(doc.get("images"), list):
        return ""
    for img in doc["images"]:
        if img.get("id") == image_id:
            fmt = img.get("imageFormat")
            return str(fmt).upper() if fmt else ""
    return ""


def _set_resolution(members: dict, image_id: str, w, h, dirty: set) -> None:
    """Keep images.json honest about how big the image now is.

    It was never updated, so a trimmed project carried an image of 3275x4469
    while images.json still claimed 10000x7500. floorPlans.json was correct, so
    nothing obviously broke - but two records of the same fact disagreeing is
    the kind of thing that surfaces later as a scaling bug nobody can place.
    """
    doc = members.get("images.json")
    if not isinstance(doc, dict) or not isinstance(doc.get("images"), list):
        return
    for img in doc["images"]:
        if img.get("id") == image_id:
            img["resolutionWidth"] = float(w)
            img["resolutionHeight"] = float(h)
            dirty.add("images.json")
            return


def _existing_crop_rect(plan: dict, w: int, h: int):
    """Ekahau's own display rectangle, if it is a real sub-rectangle.

    An identity rect (0,0,width,height) carries no information.  A real one is
    kept and translated with everything else — his CAD imports all have one,
    and it is the closest thing the file has to a statement of what matters.
    """
    keys = ("cropMinX", "cropMinY", "cropMaxX", "cropMaxY")
    if not all(isinstance(plan.get(k), (int, float)) for k in keys):
        return None
    x0, y0, x1, y1 = (float(plan[k]) for k in keys)
    if x1 <= x0 or y1 <= y0:
        return None
    if x0 <= 0 and y0 <= 0 and x1 >= w and y1 >= h:
        return None
    return x0, y0, x1, y1


def _rebase_crop_rect(plan: dict, dx: float, dy: float, new_w: int, new_h: int) -> None:
    keys = ("cropMinX", "cropMinY", "cropMaxX", "cropMaxY")
    if not all(isinstance(plan.get(k), (int, float)) for k in keys):
        return
    plan["cropMinX"] = max(0.0, float(plan["cropMinX"]) - dx)
    plan["cropMinY"] = max(0.0, float(plan["cropMinY"]) - dy)
    plan["cropMaxX"] = min(float(new_w), float(plan["cropMaxX"]) - dx)
    plan["cropMaxY"] = min(float(new_h), float(plan["cropMaxY"]) - dy)


def analyze(source: Path, margin: int | str = DEFAULT_MARGIN,
            boxes=None, placeholders=()) -> TrimReport:
    """Report what trimming would do, without writing anything."""
    return _run(Path(source), None, margin, dry_run=True, boxes=boxes,
                placeholders=placeholders)


def trim(source: Path, dest: Path | None = None,
         margin: int | str = DEFAULT_MARGIN,
         in_place: bool = False, boxes=None, placeholders=()) -> TrimReport:
    """Trim *source* into *dest* (or alongside it) and return a report.

    Never writes over the input while working: the archive is built at a
    temporary path and moved into place only once it is complete.
    """
    source = Path(source)
    if in_place:
        dest = source
    elif dest is None:
        dest = source.with_name(source.stem + " (trimmed)" + source.suffix)
    return _run(source, Path(dest), margin, dry_run=False, boxes=boxes,
                placeholders=placeholders)


def _fit_placeholders(members: dict, floor_id: str, ids, w: float, h: float) -> bool:
    """Pull each named area onto the new canvas, corner by corner.

    A placeholder is the old canvas rectangle, so after the offset it overhangs
    the crop on every side; clamped, it is the new canvas rectangle - still the
    shape the areas step recognises as its own and replaces.
    """
    changed = False
    for item in _entries(members, "areas.json", "areas"):
        if item.get("floorPlanId") != floor_id or item.get("id") not in ids:
            continue
        for c in item.get("area") or []:
            if isinstance(c, dict) and isinstance(c.get("x"), (int, float)):
                x = min(max(float(c["x"]), 0.0), w)
                y = min(max(float(c["y"]), 0.0), h)
                if (x, y) != (c["x"], c["y"]):
                    c["x"], c["y"] = x, y
                    changed = True
    return changed


def _run(source: Path, dest: Path | None, margin, dry_run: bool,
         boxes=None, placeholders=()) -> TrimReport:
    """*placeholders* names requirement areas that still cover the whole canvas
    and that the caller is about to replace (Prep's Re-measure). They are left
    out of the bounds - otherwise a placeholder holds the crop open to the full
    sheet and the floor skips as "already fills 100%" - and are fitted to the
    new canvas rather than cut or shifted off it.
    """
    placeholders = set(placeholders or ())
    if not source.exists():
        raise TrimError(f"no such file: {source}")

    report = TrimReport(source=source, bytes_before=source.stat().st_size)
    raw: dict = {}
    with esx_guard.open_zip(source) as z:
        names = z.namelist()
        # Only what the analysis reads. The survey samples (`track-*.bin`,
        # `spectrum-*.bin`) are most of a surveyed project's size and were read
        # into memory on every analyze, plan and dry run only to be written
        # straight back; they are streamed through at write time instead.
        for n in names:
            if n.endswith(".json") or n.startswith("image-"):
                raw[n] = z.read(n)

    members: dict = {}
    for n, blob in raw.items():
        if n.endswith(".json"):
            try:
                members[n] = json.loads(blob.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                members[n] = None

    plans_doc = members.get("floorPlans.json")
    plans = (plans_doc or {}).get("floorPlans") if isinstance(plans_doc, dict) else None
    if not plans:
        raise TrimError("no floorPlans.json — this does not look like an Ekahau project")

    images = {n[len("image-"):]: blob for n, blob in raw.items() if n.startswith("image-")}

    scale_before = {p.get("id"): p.get("metersPerUnit") for p in plans}
    new_images: dict = {}
    # Members we actually rewrote. Everything else is copied through byte for
    # byte, so wallSegments.json and friends stay bit-identical rather than
    # merely equivalent after a re-serialisation.
    dirty: set = set()

    for plan in plans:
        result, box = _plan_floor(members, plan, images, margin,
                                  manual_box=(boxes or {}).get(plan.get("id")),
                                  placeholders=placeholders)
        report.floors.append(result)

        # Repaired before any crop, so a floor cut again this time starts from
        # a page that covers it; crop_svg would get the same answer on its own,
        # and this is also the only path for a floor with nothing left to cut.
        blob = images.get(plan.get("imageId"))
        if blob is not None and image_kind(blob) == "SVG":
            fixed = repair_svg(blob)
            if fixed is not None:
                result.repaired = True
                images[plan["imageId"]] = fixed
                if not dry_run:
                    new_images[plan["imageId"]] = fixed

        if box is None or dry_run:
            continue

        x0, y0, x1, y1 = box
        blob = images[plan["imageId"]]
        kind = image_kind(blob)
        old_w, old_h = result.old_size
        if kind == "SVG":
            new_images[plan["imageId"]] = crop_svg(blob, box)
        else:
            new_images[plan["imageId"]] = _crop_image(blob, box, kind)
        _set_resolution(members, plan["imageId"], x1 - x0, y1 - y0, dirty)

        # The companion render takes the same region in its own pixels, so both
        # images keep describing the same building. The axes are scaled
        # independently: Ekahau renders 792x612 to 5000x3863, and 612 scaled by
        # 5000/792 is 3863.6 - the rasteriser rounded, so one shared ratio would
        # refuse every real file over an artefact.
        companion = _companion(plan, images)
        if companion:
            cid, cblob = companion
            cim = _require_pillow().open(io.BytesIO(cblob))
            cbox = companion_box(box, (old_w, old_h), cim.size)
            new_images[cid] = _crop_image(cblob, cbox, image_kind(cblob))
            _set_resolution(members, cid, cbox[2] - cbox[0], cbox[3] - cbox[1], dirty)

        # A drawn box cuts: anything outside it goes, along with whatever
        # referenced it. Automatic bounds always contain every coordinate, so
        # there is nothing to cut on that path.
        if result.source == "manual":
            result.dropped_count = cut_outside(members, plan["id"],
                                               (x0, y0, x1, y1), dirty,
                                               keep=placeholders)
        touched = offset_metadata(members, plan["id"], float(x0), float(y0))
        if placeholders and _fit_placeholders(members, plan["id"], placeholders,
                                              float(x1 - x0), float(y1 - y0)):
            dirty.add("areas.json")
        _assert_nothing_off_the_plan(members, plan["id"],
                                     float(x1 - x0), float(y1 - y0))
        dirty.update(name for name, count in touched.items() if count)
        dirty.add("floorPlans.json")
        new_w, new_h = x1 - x0, y1 - y0
        _rebase_crop_rect(plan, float(x0), float(y0), new_w, new_h)
        plan["width"] = float(new_w)
        plan["height"] = float(new_h)

    # Scale is never a thing we adjust; if it moved, something is very wrong
    # and the whole file must be abandoned rather than half-written.
    for plan in plans:
        if plan.get("metersPerUnit") != scale_before.get(plan.get("id")):
            raise TrimError(
                f"metersPerUnit changed for floor {plan.get('name')!r} — aborting without writing"
            )

    protected = dirty.intersection(NEVER_TOUCH)
    if protected:
        raise TrimError(
            "refusing to rewrite protected member(s): " + ", ".join(sorted(protected))
        )
    # The cascade files may only move when a drawn box actually cut something.
    if dirty.intersection(CUT_CASCADE) and not any(f.dropped_count for f in report.floors):
        raise TrimError(
            "refusing to rewrite reference member(s) when nothing was cut: "
            + ", ".join(sorted(dirty.intersection(CUT_CASCADE)))
        )

    if dry_run:
        report.bytes_after = report.bytes_before
        return report

    #: Only a write that changed something is a save. A copy with nothing cut
    #: or repaired keeps the date of the file it is a copy of.
    if (dirty or new_images) and esx_stamp.mark(members.get(esx_stamp.MEMBER)):
        dirty.add(esx_stamp.MEMBER)

    tmp = Path(str(dest) + ".tmp")
    tmp.parent.mkdir(parents=True, exist_ok=True)
    try:
        with esx_guard.open_zip(source) as zin, \
                zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
            for info in zin.infolist():
                n = info.filename
                if n.startswith("image-") and n[len("image-"):] in new_images:
                    zout.writestr(n, new_images[n[len("image-"):]])
                elif n in dirty and members.get(n) is not None:
                    zout.writestr(n, json.dumps(members[n], indent=1))
                else:
                    zout.writestr(info, raw[n] if n in raw else zin.read(n))
        # One rename, never shutil.move: on Windows a rename onto an existing
        # file raises, and move() then copies straight over the destination,
        # where a failure part-way leaves a truncated project.
        tmp.replace(dest)
    finally:
        tmp.unlink(missing_ok=True)
    report.bytes_after = Path(dest).stat().st_size
    report.written = True
    return report


# ---------------------------------------------------------------------------
# Web API — thin JSON wrappers used by /api/plantrim/<action>.
#
# Everything above is a plain library; nothing below it changes behaviour, it
# only shapes results for the browser and keeps server.py free of file dialogs.
# ---------------------------------------------------------------------------

def _floor_json(f: FloorResult) -> dict:
    saved = None
    if f.old_size and f.new_size:
        before = f.old_size[0] * f.old_size[1]
        after = f.new_size[0] * f.new_size[1]
        saved = round((1 - after / before) * 100) if before else 0
    return {
        "id": f.floor_id,
        "name": f.name,
        "action": f.action,
        "reason": f.reason,
        "oldSize": list(f.old_size) if f.old_size else None,
        "newSize": list(f.new_size) if f.new_size else None,
        "offset": list(f.offset) if f.offset else None,
        "areaSavedPct": saved,
        "source": f.source,
        "box": list(f.box) if f.box else None,
        "droppedCount": f.dropped_count,
        # Metres of drawing beyond the building, each way, before any margin.
        # The page turns it into feet; it is sent metric because the file is.
        "clearance": f.clearance,
        "repaired": f.repaired,
    }


def _report_json(report: TrimReport, dest: Path | None = None) -> dict:
    return {
        "ok": True,
        "source": str(report.source),
        "sourceName": report.source.name,
        "dest": str(dest) if dest else None,
        "floors": [_floor_json(f) for f in report.floors],
        "trimmedCount": report.trimmed_count,
        "repairedCount": report.repaired_count,
        "floorCount": len(report.floors),
        "bytesBefore": report.bytes_before,
        "bytesAfter": report.bytes_after,
        "written": report.written,
        "summary": report.summary(),
    }


def api_analyze(path: str, margin: int | str = DEFAULT_MARGIN,
                boxes=None) -> dict:
    try:
        return _report_json(analyze(Path(path), margin=margin, boxes=boxes))
    except TrimError as exc:
        return {"ok": False, "error": str(exc)}


def api_trim_to(path: str, dest: str, margin: int | str = DEFAULT_MARGIN,
                boxes=None) -> dict:
    """Trim *path* into an explicit *dest*, for the upload/download flow."""
    try:
        report = trim(Path(path), Path(dest), margin=margin, boxes=boxes)
        return _report_json(report, dest=Path(dest))
    except TrimError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:  # pragma: no cover - surfaced to the UI
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
