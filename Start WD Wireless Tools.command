#!/bin/bash

cd "$(dirname "$0")"
# A full path: a restart runs this file again, after the cd above.
launcher="$PWD/$(basename "$0")"

# Already running? Starting this a second time used to stop the server that was
# up, along with whatever it was in the middle of. tools/relaunch.py asks that
# server first: current, it opens a browser tab on it and there is nothing left
# to do (0); nothing there, or older code, carries on to the usual replace (1);
# older code that is mid-work is left alone (2). A restart from the app
# (--restarted) has no running copy to ask about, and the server is told, so it
# leaves the browser to the page that is waiting for it.
restarted=""
if [ "$1" = "--restarted" ]; then
    restarted=1
else
    python3 -m tools.relaunch "${PORT:-8675}" 2>/dev/null
    relaunch_status=$?
    if [ "$relaunch_status" -eq 0 ]; then
        exit 0
    elif [ "$relaunch_status" -eq 2 ]; then
        exit 1
    fi
fi

# Present is not current: the check reads the version floors in
# requirements.txt, so an old package that still imports is upgraded too.
# Exit 2 is "installed, but older than a floor" - the app still runs, so a
# failed upgrade (offline, say) warns and carries on rather than refusing.
python3 -m tools.deps >/dev/null 2>&1
deps_status=$?
if [ "$deps_status" -ne 0 ]; then
    echo
    echo "Installing or updating required Python packages..."
    if ! python3 -m pip install --disable-pip-version-check -q --upgrade -r requirements.txt; then
        if [ "$deps_status" -eq 2 ]; then
            echo "Could not update some packages. Starting with the versions installed."
        else
            echo "Some packages failed to install. Try: python3 -m pip install -r requirements.txt"
            exit 1
        fi
    fi
fi

# One function, called last, with `exit` after it: bash reads a script by byte
# offset, and an update replaces this file while the old window is still
# waiting on python. Everything it needs is read before the server starts.
run_server() {
    local port="${PORT:-8675}" pid
    # Only the port this run will use, and only a process running server.py.
    # SIGTERM first: SIGKILL gave a stale instance no chance to close cleanly.
    for pid in $(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null); do
        if ps -p "$pid" -o command= 2>/dev/null | grep -q "server.py"; then
            kill "$pid" 2>/dev/null
            sleep 1
            kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
        fi
    done

    # The variable tells the server that a restart is this launcher's job: it
    # exits with 75, and the file now on disk is run again in this window.
    WD_RESTART_IN_PLACE=1 WD_RESTARTED="$restarted" python3 server.py
    if [ "$?" -eq 75 ]; then
        clear 2>/dev/null
        exec bash "$launcher" --restarted
    fi

    echo
    echo "WD Wireless Tools has closed."
}

run_server
exit $?
