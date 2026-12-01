"""Recent errors, cleaned up enough to paste into a public bug report.

The log is the account of what went wrong and it is full of things that must
not be published: folder paths, project and site names, people's addresses,
project ids. This takes the recent warnings and errors and removes those,
for **About → Diagnostics → Copy for GitHub report**.

Every rule errs toward removing too much. A report that lost a few words of a
message can be asked about; a published address cannot be taken back. It is
still shown to the person to read before they post it - a name written in the
middle of a sentence, which nothing here has been told about, gets through.
"""
from __future__ import annotations

import re

#: How much of the report is log: enough for one fault and what led to it.
MAX_ENTRIES = 40
MAX_CHARS = 12000

#: A log entry starts with its date; anything else (a traceback) belongs to
#: the entry above it.
_ENTRY = re.compile(r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\S* +(\w+) ")
_WANTED = {"WARNING", "ERROR", "CRITICAL"}

#: Names shorter than this are left alone: replacing every "A" or "HQ" would
#: shred the message and identify nobody.
_MIN_NAME = 3

_FILE_TYPES = r"(?:esx|json|py|js|log|zip|dwg|png|jpe?g|svg|pdf|tmp|csv|xlsx?)"
#: What cannot be part of a path, and so ends one.
_PATH_CHAR = r"[^:\"<>|*?\r\n]"
_PATH_START = (r"(?:[A-Za-z]:[\\/]|\\\\|(?<![\w<>.])/(?:Users|home|Volumes|"
               r"private|var|tmp|opt|mnt|media|srv|root)/)")
_PATH = re.compile(
    _PATH_START + r"(?:" + _PATH_CHAR + r"*?\." + _FILE_TYPES + r"(?![\w.])"
    r"|" + _PATH_CHAR + r"*)", re.I)
#: A traceback's own frames: the file name is the useful part and names
#: nothing of his.
_FRAME = re.compile(r'File "[^"\r\n]*?([\w\-.]+\.py)"')

_RULES = [
    (re.compile(r"\b[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+\b"), "<email>"),
    (re.compile(r"\b(?:https?|ftp|file)://[^\s\"'<>]+", re.I), "<url>"),
]
_AFTER_PATHS = [
    (re.compile(r"[^\\/:\"'<>\[\]\r\n]+\.esx\b", re.I), "<file>.esx"),
    (re.compile(r"\"[^\"\r\n]{1,300}\""), '"<name>"'),
    (re.compile(r"“[^”\r\n]{1,300}”"), '"<name>"'),
    (re.compile(r"(?<!\w)'[^'\r\n]{1,300}'(?!\w)"), "'<name>'"),
    (re.compile(r"(?<!\w)‘[^’\r\n]{1,300}’(?!\w)"), "'<name>'"),
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-"
                r"[0-9a-f]{12}\b", re.I), "<id>"),
    (re.compile(r"\b(?:[0-9a-f]{2}[:\-]){5}[0-9a-f]{2}\b", re.I), "<mac>"),
    (re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b"), "<ip>"),
    #: A long run with a digit in it: a key or a token. The digit keeps long
    #: function names in a traceback.
    (re.compile(r"\b(?=[A-Za-z0-9_\-]*\d)[A-Za-z0-9_\-]{32,}"
                r"(?:\.[A-Za-z0-9_\-]{8,})*"), "<token>"),
]


def scrub(text: str, names=()) -> str:
    """`text` with paths, addresses, ids and the given names removed."""
    text = _FRAME.sub(r'File <app>/\1', str(text or ""))
    for pattern, put in _RULES:
        text = pattern.sub(put, text)
    text = _PATH.sub("<path>", text)
    #: Longest first, so a short name inside a longer one does not leave the
    #: rest of it behind.
    known = sorted({str(n).strip() for n in names if n}, key=len, reverse=True)
    for name in known:
        if len(name) >= _MIN_NAME:
            text = re.sub(r"(?<!\w)" + re.escape(name) + r"(?!\w)", "<name>",
                          text, flags=re.I)
    for pattern, put in _AFTER_PATHS:
        text = pattern.sub(put, text)
    return text


def recent_problems(log_text: str) -> list:
    """The latest warnings and errors, each with its traceback."""
    entries, keep = [], False
    for line in str(log_text or "").splitlines():
        found = _ENTRY.match(line)
        if found:
            keep = found.group(1) in _WANTED
            if keep:
                entries.append([line])
        elif keep and entries:
            entries[-1].append(line)
    return ["\n".join(e) for e in entries[-MAX_ENTRIES:]]


def build(log_text: str, facts: dict, names=()) -> str:
    """The text to paste: what is installed, then the recent problems.

    `facts` is this program's own description of itself - versions and the
    operating system - and is written as given.
    """
    head = ["%s: %s" % (k, v) for k, v in facts.items()]
    body = scrub("\n".join(recent_problems(log_text)), names)
    if len(body) > MAX_CHARS:
        body = body[-MAX_CHARS:].split("\n", 1)[-1]
    return "\n".join(head + ["", "Recent warnings and errors:",
                             body or "(none recorded)"])
