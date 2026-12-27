#!/usr/bin/env bash
# install.sh — WD Wireless Tools installer and updater (macOS / Linux)
#
# The counterpart to install.ps1.  Two ways to run it, same script:
#
#   Bootstrap (no install yet):
#     curl -fsSL https://raw.githubusercontent.com/WeirDave/WD-Wireless-Tools/main/install.sh | bash
#
#   Update an existing install:
#     bash install.sh          (from inside the app folder)
#
# It picks its own mechanism rather than asking:
#   git available  -> clone, then fetch + checkout the newest release tag.
#   no git         -> download the release ZIP, verify its SHA-256, install it,
#                     keeping the old folder as a dated backup.
#
# Your settings, cloud session and wall templates live in
# ~/.wd_wireless_tools/ — outside the install folder — so nothing here touches
# your work.  See tools/template_store.py for why that split exists.
#
# The app has an Update button that does the same thing (About -> Update now).

# Everything is inside main(), called on the last line, so bash has read the
# whole script before any of it runs. bash reads a script as it goes, and the
# ZIP path copies a new install.sh over this very file: without the wrapper it
# carried on reading the new file at the old byte offset, ran garbage, skipped
# the dependency step and "Ready", and exited 127. The same wrapper keeps a
# `curl | bash` cut off mid-download from running half a script.
main() {
set -euo pipefail

REPO="WeirDave/WD-Wireless-Tools"
CLONE_URL="https://github.com/$REPO.git"
API_LATEST="https://api.github.com/repos/$REPO/releases/latest"

CHANNEL="release"
TARGET=""
NO_LAUNCH=0
METHOD="ask"

while [ $# -gt 0 ]; do
  case "$1" in
    --path)     TARGET="${2:-}"; shift 2 ;;
    --channel)  CHANNEL="${2:-release}"; shift 2 ;;
    --method)   METHOD="${2:-ask}"; shift 2 ;;
    --no-launch) NO_LAUNCH=1; shift ;;
    *) shift ;;
  esac
done

step() { printf '\033[36m%s\033[0m\n' "$1"; }
ok()   { printf '\033[32m%s\033[0m\n' "$1"; }
warn() { printf '\033[33m%s\033[0m\n' "$1"; }
err()  { printf '\033[31m%s\033[0m\n' "$1" >&2; }

have_git() { command -v git >/dev/null 2>&1; }

json_field() {
  # $1 = json, $2 = field. Simple "field":"value" only — all we need here.
  printf '%s' "$1" | grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" \
    | head -1 | sed -E 's/.*:[[:space:]]*"([^"]*)"/\1/'
}

suite_version() {
  local f="$1/web/assets/versions.json"
  [ -f "$f" ] || return 1
  grep -o '"suite"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" \
    | head -1 | sed -E 's/.*"([^"]*)"$/\1/'
}

# Echoes 1 if $1 > $2, 0 if equal, -1 if $1 < $2.
cmp_ver() {
  local a="${1#v}" b="${2#v}" a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "$a"
  IFS='.' read -r b1 b2 b3 <<< "$b"
  a1=${a1:-0}; a2=${a2:-0}; a3=${a3:-0}
  b1=${b1:-0}; b2=${b2:-0}; b3=${b3:-0}
  if [ "$a1" -gt "$b1" ] || { [ "$a1" -eq "$b1" ] && [ "$a2" -gt "$b2" ]; } \
     || { [ "$a1" -eq "$b1" ] && [ "$a2" -eq "$b2" ] && [ "$a3" -gt "$b3" ]; }; then
    echo 1
  elif [ "$a1" -eq "$b1" ] && [ "$a2" -eq "$b2" ] && [ "$a3" -eq "$b3" ]; then
    echo 0
  else
    echo -1
  fi
}

validate_tree() {
  local root="$1" expected="$2" f d v
  for f in server.py requirements.txt web/assets/versions.json; do
    [ -f "$root/$f" ] || { err "Downloaded release is missing $f"; return 1; }
  done
  for d in tools web templates docs; do
    [ -d "$root/$d" ] || { err "Downloaded release is missing $d/"; return 1; }
  done
  v="$(suite_version "$root")" || { err "Downloaded release has no readable versions.json"; return 1; }
  if [ -n "$expected" ] && [ "$v" != "$expected" ]; then
    err "Downloaded release says v$v but the tag says v$expected"; return 1
  fi
  printf '%s' "$v"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print tolower($1)}'
  else return 1
  fi
}

PY_MIN_MAJOR=3
PY_MIN_MINOR=11

# The interpreter the app will actually run under, checked before anything is
# downloaded. Installing an app that cannot start, and then saying "Ready", is
# worse than not installing it.
find_python() {
  PY_FOUND=""; PY_VER=""; PY_TOO_OLD=""
  for c in python3 python; do
    command -v "$c" >/dev/null 2>&1 || continue
    code="$("$c" -c 'import sys;print(sys.version_info[0]*1000+sys.version_info[1])' 2>/dev/null)" || continue
    case "$code" in ''|*[!0-9]*) continue ;; esac
    maj=$(( code / 1000 )); min=$(( code % 1000 ))
    if [ "$maj" -gt "$PY_MIN_MAJOR" ] || { [ "$maj" -eq "$PY_MIN_MAJOR" ] && [ "$min" -ge "$PY_MIN_MINOR" ]; }; then
      PY_FOUND="$c"; PY_VER="$maj.$min"; return 0
    fi
    PY_TOO_OLD="$maj.$min"
  done
  return 1
}

# $1 is 1 when a missing Python should stop the run. An existing install is only
# warned: the update itself runs fine without it.
require_python() {
  if find_python; then
    ok "  Python $PY_VER found."
    return 0
  fi
  echo
  if [ -n "$PY_TOO_OLD" ]; then
    err "Python $PY_TOO_OLD is too old. This needs Python $PY_MIN_MAJOR.$PY_MIN_MINOR or newer."
  else
    err "Python is not installed. This needs Python $PY_MIN_MAJOR.$PY_MIN_MINOR or newer."
  fi
  echo
  # As with git on this platform, the routes are slow and intrusive, so a
  # missing Python is explained rather than installed.
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "  Install it with one of:"
    echo "    brew install python@3.12"
    echo "    xcode-select --install"
  else
    echo "  Install it with your package manager, for example:"
    echo "    sudo apt install python3 python3-pip"
  fi
  echo "  or download it from https://www.python.org/downloads/"
  echo
  if [ "$1" -eq 1 ]; then
    err "Stopping here rather than installing an app that cannot start."
    echo "  Nothing has been installed. Run this again once Python is in place."
    echo
    return 1
  fi
  warn "  Updating anyway - the update itself does not need Python, but the"
  warn "  app will not start until it is installed."
  return 0
}

# ---- Resolve where we are working -------------------------------------------
# $0 is "bash" (or a pipe) when curl'd through bash, which is how we tell a
# bootstrap run from an in-folder update.
SCRIPT_DIR=""
IN_PLACE=0
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [ -n "$TARGET" ]; then
  :
elif [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/server.py" ]; then
  TARGET="$SCRIPT_DIR"; IN_PLACE=1
else
  TARGET="$HOME/Applications/WD Wireless Tools"
fi

EXISTING=0
[ -f "$TARGET/server.py" ] && EXISTING=1
CURRENT=""
[ "$EXISTING" -eq 1 ] && CURRENT="$(suite_version "$TARGET" || true)"

echo
step "WD Wireless Tools"
echo "  Folder:  $TARGET"
[ -n "$CURRENT" ] && echo "  Version: v$CURRENT"
echo

step "Checking Python..."
if [ "$EXISTING" -eq 1 ]; then require_python 0; else require_python 1 || exit 1; fi
echo

IS_GIT=0
[ -d "$TARGET/.git" ] && IS_GIT=1

# Decide the mechanism. An existing install keeps what it already uses; only a
# fresh install gets a choice, and only when someone is there to answer.
#
# Unlike Windows — where `winget install Git.Git` is quick enough to offer as a
# step in this flow — the macOS routes (xcode-select --install, Homebrew) are
# slow and intrusive, so a missing git is explained rather than installed.
# The menu goes to stderr so the chosen value is the only thing on stdout,
# which is what makes `METHOD="$(choose_method)"` work.
choose_method() {
  {
    echo
    echo "  How would you like to install?"
    echo
    if have_git; then
      echo "    [1] Git  - tracked checkout, updates take seconds. Git is installed."
    else
      echo "    [1] Git  - tracked checkout, updates take seconds. Needs git first:"
      if [ "$(uname -s)" = "Darwin" ]; then
        echo "             xcode-select --install   (or: brew install git)"
      else
        echo "             install git with your package manager"
      fi
    fi
    echo "    [2] ZIP  - no dependencies, each update re-downloads the app."
    echo
  } >&2

  while :; do
    printf 'Choose 1 or 2 [1] ' >&2
    read -r choice || choice=""
    case "$choice" in
      ''|1) echo "git"; return ;;
      2)    echo "zip"; return ;;
      *)    warn "  Enter 1 or 2." ;;
    esac
  done
}

if [ "$EXISTING" -eq 1 ]; then
  METHOD=$([ "$IS_GIT" -eq 1 ] && echo git || echo zip)
elif [ "$METHOD" = "ask" ]; then
  if [ -t 0 ]; then
    METHOD="$(choose_method)"
  else
    # Piped through `curl | bash` with no terminal to prompt on.
    METHOD=$(have_git && echo git || echo zip)
  fi
fi

if [ "$METHOD" = "git" ] && ! have_git; then
  warn "Git isn't installed, so falling back to the ZIP method."
  if [ "$(uname -s)" = "Darwin" ]; then
    warn "Install it with 'xcode-select --install' or 'brew install git', then"
    warn "switch over from Menu -> About inside the app."
  else
    warn "Install git with your package manager, then switch over from Menu -> About."
  fi
  METHOD="zip"
fi

if [ "$METHOD" = "git" ] && { [ "$IS_GIT" -eq 1 ] || [ "$EXISTING" -eq 0 ]; }; then
  # ---- git path --------------------------------------------------------------
  if [ "$EXISTING" -eq 0 ] && [ "$IS_GIT" -eq 0 ]; then
    step "Cloning ${REPO}…"
    mkdir -p "$TARGET"
    git clone --quiet "$CLONE_URL" "$TARGET"
  else
    step "Fetching updates…"
    git -C "$TARGET" fetch --tags --force --prune origin
  fi

  if [ "$CHANNEL" = "main" ]; then
    REF="origin/main"; LABEL="main"
  else
    REF="$(git -C "$TARGET" tag --list 'v*' \
          | grep -E '^v[0-9]+(\.[0-9]+)+$' \
          | sort -t. -k1.2,1n -k2,2n -k3,3n | tail -1)"
    [ -n "$REF" ] || { err "No release tags found on the remote."; exit 1; }
    LABEL="$REF"
  fi

  if [ -n "$CURRENT" ] && [ "$CHANNEL" = "release" ] \
     && [ "$(cmp_ver "${REF#v}" "$CURRENT")" -le 0 ]; then
    ok "Already up to date (v$CURRENT)."
  else
    # Preserve an in-place edit to a shipped template before it blocks the
    # checkout.  The app reads user templates from ~/.wd_wireless_tools.
    while IFS= read -r line; do
      case "$line" in
        ?M*_walltemplate.json|M*_walltemplate.json)
          rel="$(printf '%s' "$line" | sed -E 's/^.{2,3}//' | tr -d '"')"
          leaf="$(basename "$rel")"
          mkdir -p "$HOME/.wd_wireless_tools/templates"
          if [ ! -f "$HOME/.wd_wireless_tools/templates/$leaf" ]; then
            cp "$TARGET/$rel" "$HOME/.wd_wireless_tools/templates/$leaf"
            warn "  Kept your customized $leaf as a personal copy."
          fi
          git -C "$TARGET" checkout -- "$rel" 2>/dev/null || true
          ;;
      esac
    done < <(git -C "$TARGET" status --porcelain -- templates 2>/dev/null || true)

    # `checkout --force` below discards every other edit to a tracked file,
    # silently. Stop and name them instead, as the in-app updater does
    # (_dirty_paths in tools/updater.py). Untracked files are never touched
    # by a checkout, and a permissions-only change is not an edit.
    DIRTY="$(git -C "$TARGET" -c core.fileMode=false status --porcelain 2>/dev/null \
             | grep -v '^??' | cut -c4- | tr -d '"' || true)"
    if [ -n "$DIRTY" ]; then
      err "This install has local edits that an update would overwrite:"
      printf '%s\n' "$DIRTY" | sed 's/^/    /' >&2
      err "Nothing was changed. Revert or move them, then run this again."
      exit 1
    fi

    # Commits that exist nowhere else. A tag checkout detaches HEAD, and from a
    # branch holding unpushed work that leaves the work reachable only by
    # reflog. In-app updates refuse the same case (is_dev_checkout).
    AHEAD="$(git -C "$TARGET" rev-list --count '@{u}..HEAD' 2>/dev/null || true)"
    case "$AHEAD" in
      ''|0) ;;
      *) err "This install has $AHEAD commit(s) that are not pushed anywhere, and an update would leave them behind."
         err "Nothing was changed. Push or move them, then run this again."
         exit 1 ;;
    esac

    step "Checking out ${LABEL}…"
    git -C "$TARGET" -c advice.detachedHead=false checkout --force "$REF" >/dev/null
    NEW="$(suite_version "$TARGET")"
    if [ -n "$CURRENT" ]; then ok "Updated v$CURRENT -> v$NEW"; else ok "Installed v$NEW"; fi
  fi
else
  # ---- ZIP path --------------------------------------------------------------
  if ! have_git && [ "$EXISTING" -eq 0 ]; then
    warn "Using the ZIP method. Each update re-downloads the app."
    warn "You can switch to git updates later from Menu -> About."
  fi

  RELEASE_JSON="$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API_LATEST")" \
    || { err "Could not reach GitHub."; exit 1; }
  TAG="$(json_field "$RELEASE_JSON" tag_name)"
  # The same shape install.ps1 and tools/updater.py accept. `v[0-9]*` is a
  # glob, and let through anything that merely begins with v and a digit.
  if ! printf '%s' "$TAG" | grep -Eq '^v[0-9]+(\.[0-9]+)+$'; then
    err "GitHub returned an unexpected release tag: ${TAG:-(none)}"; exit 1
  fi
  VERSION="${TAG#v}"

  if [ -n "$CURRENT" ] && [ "$(cmp_ver "$VERSION" "$CURRENT")" -le 0 ]; then
    ok "Already up to date (v$CURRENT)."
  else
    ASSET="WD-Wireless-Tools-$TAG.zip"
    BASE="https://github.com/$REPO/releases/download/$TAG"
    STAGING="$(mktemp -d "${TMPDIR:-/tmp}/WDWirelessToolsUpdate.XXXXXX")"
    trap 'rm -rf "$STAGING"' EXIT

    step "Downloading ${TAG}…"
    curl -fsSL -o "$STAGING/release.zip" "$BASE/$ASSET" \
      || { err "Release download failed."; exit 1; }

    # A missing manifest and a wrong one are the same answer: this download
    # cannot be shown to be the one that was published, so it is not
    # installed. This warned and carried on until 2026-09-20, which made the
    # check decorative - whoever can serve the ZIP has no reason to serve a
    # checksum beside it. Note that a *transient* fetch failure landed in the
    # same branch, so a dropped connection also skipped verification.
    if ! curl -fsSL -o "$STAGING/release.sha256" "$BASE/$ASSET.sha256" 2>/dev/null; then
      err "Could not fetch $ASSET.sha256, so this download cannot be verified"
      err "and was not installed. Download it by hand from"
      err "https://github.com/$REPO/releases if you are sure, or wait for the"
      err "release to finish publishing."
      exit 1
    fi
    step "Verifying SHA-256…"
    EXPECTED="$(awk 'NR==1 && $1 ~ /^[0-9A-Fa-f]{64}$/ { print tolower($1) }' "$STAGING/release.sha256")"
    [ -n "$EXPECTED" ] || { err "Checksum file is malformed."; exit 1; }
    ACTUAL="$(sha256_of "$STAGING/release.zip")" || { err "No SHA-256 tool available."; exit 1; }
    [ "$ACTUAL" = "$EXPECTED" ] \
      || { err "SHA-256 mismatch — expected $EXPECTED, got $ACTUAL. The download was not used."; exit 1; }
    ok "  Verified $ACTUAL"

    step "Extracting…"
    mkdir -p "$STAGING/extracted"
    unzip -q "$STAGING/release.zip" -d "$STAGING/extracted" \
      || { err "The downloaded release is not a valid ZIP."; exit 1; }

    TREE="$STAGING/extracted"
    KIDS=0; ONLY=""
    for d in "$TREE"/*/; do [ -d "$d" ] && { KIDS=$((KIDS+1)); ONLY="${d%/}"; }; done
    FILES_AT_ROOT="$(find "$TREE" -maxdepth 1 -type f | wc -l | tr -d ' ')"
    if [ "$KIDS" -eq 1 ] && [ "$FILES_AT_ROOT" -eq 0 ]; then TREE="$ONLY"; fi

    step "Verifying contents…"
    NEW="$(validate_tree "$TREE" "$VERSION")" || exit 1
    ok "  v$NEW, all expected files present."

    if [ "$EXISTING" -eq 1 ]; then
      STAMP="$(date +%Y%m%d-%H%M%S)"
      BACKUP="$(dirname "$TARGET")/$(basename "$TARGET").previous-v${CURRENT}-${STAMP}"
      step "Backing up the current install…"
      cp -R "$TARGET" "$BACKUP"
      echo "  $BACKUP"
    fi

    step "Installing…"
    mkdir -p "$TARGET"
    # The shipped folders are replaced, not merged: a module or page removed in
    # a release would otherwise stay on disk - and `web/` is served as it
    # stands. Each is renamed aside first and put back if the copy fails, so
    # the install is the old one or the new one.
    for d in tools web templates docs; do
      rm -rf "$TARGET/.$d.wd-old"
      if [ -d "$TARGET/$d" ]; then
        mv "$TARGET/$d" "$TARGET/.$d.wd-old" || { err "Could not move $d aside."; exit 1; }
      fi
    done
    if ! cp -R "$TREE"/. "$TARGET"/; then
      for d in tools web templates docs; do
        if [ -d "$TARGET/.$d.wd-old" ]; then
          rm -rf "$TARGET/$d"
          mv "$TARGET/.$d.wd-old" "$TARGET/$d"
        fi
      done
      err "The copy failed and the previous install was put back."
      exit 1
    fi
    # A template the user put into the install's own templates folder is theirs;
    # the old folder is about to be deleted, so carry over any the release does
    # not ship. (The in-app update also keeps edited ones; see rescue_zip_edits.)
    for f in "$TARGET/.templates.wd-old"/*_walltemplate.json; do
      if [ -f "$f" ] && [ ! -e "$TARGET/templates/$(basename "$f")" ]; then
        cp -p "$f" "$TARGET/templates/" || true
      fi
    done
    for d in tools web templates docs; do rm -rf "$TARGET/.$d.wd-old"; done
    chmod +x "$TARGET/Start WD Wireless Tools.command" 2>/dev/null || true

    if [ -n "$CURRENT" ]; then ok "Updated v$CURRENT -> v$NEW"; else ok "Installed v$NEW"; fi

    # The copy is for an install that dies partway, where it is the only
    # complete version on disk. Reaching here means it did not, so it goes;
    # a failure above exits first and leaves it in place.
    if [ -n "${BACKUP:-}" ]; then
      rm -rf "$BACKUP" 2>/dev/null || true
      if [ -e "$BACKUP" ]; then
        echo "  The copy taken before updating could not be removed: $BACKUP"
      fi
    fi
  fi
fi

# ---- Dependencies -------------------------------------------------------------
# **Present is not the same as current, and this asked the wrong question.**
# The probe was `import flask, waitress, ... PIL`, so an install where every
# package imported never ran pip at all - and the version floors in
# requirements.txt, which are the security boundary, were never consulted. A
# Pillow from two years ago satisfied `import PIL` through any number of
# updates, and Pillow decodes floor-plan images out of `.esx` archives that
# arrive by email.
#
# `pip install -r` is what reads the floors, so pip is asked whether it is
# satisfied rather than the interpreter being asked whether the name exists.
step "Checking Python dependencies…"
PY="${PY_FOUND:-python3}"
REQS="$TARGET/requirements.txt"

# `tools/deps.py` compares what is installed against the floors in
# requirements.txt and exits non-zero if anything is missing or older. It
# ships in the payload, so a ZIP install has it too.
if ( cd "$TARGET" && "$PY" -m tools.deps ); then
  ok "  All dependencies present and current."
else
  echo "  Installing or updating packages…"
  # --upgrade, because "already installed at some version" was the whole
  # bug: without it pip leaves an old package that satisfies the name alone.
  if "$PY" -m pip install --disable-pip-version-check -q --upgrade -r "$REQS"; then
    if ( cd "$TARGET" && "$PY" -m tools.deps >/dev/null 2>&1 ); then
      ok "  Dependencies updated."
    else
      warn "  Some dependencies are still older than this version needs."
    fi
  else
    warn "  Some packages failed to install. Run the launcher to see details."
  fi
fi

echo
ok "Ready: $TARGET"
echo "  Start it with \"Start WD Wireless Tools.command\""
echo

if [ "$NO_LAUNCH" -eq 0 ] && [ "$IN_PLACE" -eq 0 ] && [ -t 0 ]; then
  printf 'Launch it now? [Y/n] '
  read -r answer || answer=""
  case "$answer" in
    ''|[Yy]*)
      if command -v open >/dev/null 2>&1; then
        open "$TARGET/Start WD Wireless Tools.command"
      else
        bash "$TARGET/Start WD Wireless Tools.command" &
      fi
      ;;
  esac
fi
}

main "$@"; exit $?
