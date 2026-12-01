"""Write the current version numbers into the documentation.

`web/assets/versions.json` is the only place a current version is typed. The
app's pages read it when they load. README.md is shown by GitHub as it is
stored, so its numbers are written into it here.

    python scripts/stamp_versions.py            # rewrite what is out of date
    python scripts/stamp_versions.py --check    # change nothing; exit 1 if stale

Run it after editing versions.json. The suite fails while README.md disagrees.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

#: The name on each README tool card, and the tool's key in versions.json.
TOOL_CARDS = {
    "Cloud Manager": "cloud",
    "Quick Walls": "walls",
    "Squirrel": "squirrel",
    "Scale": "scale",
    "Report": "report",
    "PlanTrim": "plantrim",
    "AP Labeler": "aprename",
    "Capacity": "capacity",
    "Prep": "prep",
}


class StampError(Exception):
    """A number has nowhere to go, or a place has no number."""


def _write_one(text: str, before: str, version: str, where: str) -> str:
    text, found = re.subn("(" + before + r")\d+\.\d+\.\d+",
                          lambda m: m.group(1) + version, text)
    # A renamed or removed card must not pass as "nothing to change".
    if found != 1:
        raise StampError(f"README.md should have {where} once, and has it {found} times")
    return text


def stamp_readme(text: str, versions: dict) -> str:
    listed = {"suite", *TOOL_CARDS.values()}
    if set(versions) != listed:
        raise StampError("versions.json and TOOL_CARDS name different things: "
                         + ", ".join(sorted(set(versions) ^ listed)))
    text = _write_one(text, r"WIRELESS TOOLS  v", versions["suite"], "the version banner")
    for name, key in TOOL_CARDS.items():
        text = _write_one(text, "<b>" + re.escape(name) + "</b><br><sub>v",
                          versions[key], f"the {name} card")
    return text


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    argv = sys.argv[1:] if argv is None else argv
    check = "--check" in argv
    versions = json.loads((root / "web" / "assets" / "versions.json").read_text(encoding="utf-8"))
    readme = root / "README.md"
    # Bytes in and out, so only the numbers change and line endings stay.
    old = readme.read_bytes().decode("utf-8")
    try:
        new = stamp_readme(old, versions)
    except StampError as e:
        print(e)
        return 1
    if new == old:
        print("README.md matches versions.json")
        return 0
    if check:
        print("README.md is out of date: run python scripts/stamp_versions.py")
        return 1
    readme.write_bytes(new.encode("utf-8"))
    print("README.md updated from versions.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
