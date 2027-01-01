"""Start WD Wireless Tools from a browser bookmark (`wdwirelesstools:start`).

A browser cannot run a program, but it can hand an address of a registered kind
to Windows. `sync` registers `wdwirelesstools:` for the current user, pointing
at this file; clicking such a link runs `main`, which opens the page when the
server is already running and otherwise runs the Start file.

**Any web page can try such a link**, so nothing in it is ever used: the
registered command leaves the address out, and `main` reads no arguments. The
most a link can do is start the app or open its page. A running server is never
restarted, which is why the Start file is not simply run every time: it
replaces a server that is running older code, or one too busy to answer it.

Windows runs this file by its path, so `tools` is not importable until
the install folder is on the path, and there is no console to print to.
"""
from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
import time
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if __name__ == "__main__":
    # This file's own folder comes first when it is run by path, and modules
    # in it must not be taken for top-level ones.
    sys.path[0] = str(ROOT)

from tools.relaunch import DEFAULT_PORT  # noqa: E402
from tools.terminal_tab import RESTART_IN_PLACE_ENV  # noqa: E402

SCHEME = "wdwirelesstools"
LINK = f"{SCHEME}:start"
KEY = rf"Software\Classes\{SCHEME}"
COMMAND_KEY = KEY + r"\shell\open\command"
PORT_VALUE = "Port"
START_FILE = "Start WD Wireless Tools.bat"

#: How long a click keeps later clicks from starting a second copy. Ends early
#: once the server answers.
START_WAIT_SECONDS = 60.0

#: A browser the app opened inherits these from its terminal. Left in place,
#: the launcher would take itself to be inside that terminal.
TERMINAL_VARIABLES = ("WT_SESSION", "WT_PROFILE_ID", "TERM_PROGRAM")


def supported() -> bool:
    return os.name == "nt"


def started_by_start_file(env=None) -> bool:
    """Whether this server may touch the registration.

    It belongs to the whole Windows account, so a test server must not take it
    over: only the Start file sets the first variable, and everything run
    against scratch settings sets the second.
    """
    env = os.environ if env is None else env
    return (supported() and env.get(RESTART_IN_PLACE_ENV) == "1"
            and not env.get("WD_USER_DIR"))


def link_command(executable: str | None = None, script: Path | None = None) -> str:
    """The command Windows runs for a link. It has no %1 on purpose."""
    python = Path(executable or sys.executable)
    windowless = python.with_name("pythonw.exe")
    if windowless.is_file():
        python = windowless
    return f'"{python}" "{script or Path(__file__).resolve()}"'


def _read(registry, path: str, name: str) -> str | None:
    try:
        with registry.OpenKey(registry.HKEY_CURRENT_USER, path) as key:
            return registry.QueryValueEx(key, name)[0]
    except OSError:
        return None


def sync(enabled: bool, port: int, registry=None) -> None:
    """Register the link for this copy and port, or remove it."""
    if registry is None:
        import winreg as registry
    if not enabled:
        # DeleteKey only takes a key with nothing below it, so deepest first.
        for path in (COMMAND_KEY, KEY + r"\shell\open", KEY + r"\shell", KEY):
            try:
                registry.DeleteKey(registry.HKEY_CURRENT_USER, path)
            except FileNotFoundError:
                pass
        return
    wanted = ((KEY, "", "URL:WD Wireless Tools"),
              (KEY, "URL Protocol", ""),
              # A click carries no environment of ours, so the port a
              # `set PORT=` start uses has to be written down for it.
              (KEY, PORT_VALUE, str(port)),
              (COMMAND_KEY, "", link_command()))
    for path, name, value in wanted:
        if _read(registry, path, name) != value:
            with registry.CreateKey(registry.HKEY_CURRENT_USER, path) as key:
                registry.SetValueEx(key, name, 0, registry.REG_SZ, value)


def link_port(registry=None) -> int:
    """The port the registered copy uses."""
    if registry is None:
        import winreg as registry
    for value in (_read(registry, KEY, PORT_VALUE), os.environ.get("PORT")):
        try:
            port = int(value or 0)
        except ValueError:
            continue
        if 0 < port < 65536:
            return port
    return DEFAULT_PORT


def is_running(port: int) -> bool:
    """Whether anything holds the port.

    A connection rather than `relaunch.probe`: a server too busy to answer
    within the probe's two seconds would look stopped, and the Start file would
    then replace it in the middle of its work.
    """
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            return True
    except OSError:
        return False


def _claim_start():
    """An open, locked file, or None while another click is starting the app.

    Windows drops the lock when the process ends, however it ends.
    """
    import msvcrt

    handle = open(Path(tempfile.gettempdir()) / f"{SCHEME}-link.lock", "a+")
    try:
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        handle.close()
        return None
    return handle


def start_launcher(port: int, popen=subprocess.Popen) -> None:
    env = {name: value for name, value in os.environ.items()
           if name.upper() not in TERMINAL_VARIABLES}
    env["PORT"] = str(port)
    # Named relative to cwd: cmd /c mangles a quoted full path that holds an
    # ampersand or a bracket, as a second copy's folder name often does.
    popen(["cmd.exe", "/c", ".\\" + START_FILE], cwd=str(ROOT), env=env,
          close_fds=True, creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))


def main() -> int:
    port = link_port()
    if is_running(port):
        webbrowser.open(f"http://localhost:{port}/")
        return 0
    claim = _claim_start()
    if claim is None:
        return 0
    with claim:
        # The server opens its own page once it is up.
        start_launcher(port)
        deadline = time.monotonic() + START_WAIT_SECONDS
        while time.monotonic() < deadline and not is_running(port):
            time.sleep(0.5)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        from tools import applog
        applog.install()
        applog.note_failure("starting from the browser bookmark", exc)
        sys.exit(1)
