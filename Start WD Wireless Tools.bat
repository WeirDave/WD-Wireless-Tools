@echo off
title WD Wireless Tools
REM A launcher run from an open Command Prompt must not leave its variables
REM behind there: a server started by hand afterwards would believe a launcher
REM is waiting to restart it.
setlocal
REM Nor may it take them from whatever started it.
set "WD_RESTART_IN_PLACE="
set "WD_RESTARTED="
cd /d "%~dp0"

REM ---- Check for Python -------------------------------------------------------
where python >nul 2>&1
if errorlevel 1 (
    echo.
    echo  Python is not installed, and WD Wireless Tools needs it to run.
    echo.
    echo  How to install Python
    echo.
    echo    Option 1 - Download from python.org
    echo      1. Go to https://www.python.org/downloads/
    echo      2. Click the big yellow "Download Python" button
    echo      3. Run the installer
    echo      4. IMPORTANT: On the first screen, tick "Add python.exe to PATH"
    echo      5. Click "Install Now"
    echo.
    echo    Option 2 - Install from a terminal
    echo      winget install --id Python.Python.3.12 -e
    echo.
    echo  After installing Python, close this window and double-click
    echo  "Start WD Wireless Tools.bat" again.
    echo.
    pause
    exit /b 1
)

REM ---- Already running? -------------------------------------------------------
REM Starting the launcher a second time used to stop the server that was
REM already up, along with whatever it was in the middle of. tools/relaunch.py
REM asks that server first: current and idle or busy, it opens a browser tab on
REM it and this window is done (0); nothing there, or older code, falls through
REM to the usual replace (1); older code that is mid-work is left alone (2).
REM The tab this launcher may open next runs it again with --in-tab, and that
REM pass has already been through this check.
if /i "%~1"=="--in-tab" goto :past_attach
if not defined PORT set "PORT=8675"
python -m tools.relaunch %PORT%
if not errorlevel 1 exit /b 0
if errorlevel 2 (
    pause
    exit /b 1
)
:past_attach

REM ---- Windows Terminal -------------------------------------------------------
REM Open in a tab of the Windows Terminal window already on screen, rather than
REM a console of our own. tools/terminal_tab.py decides: it exits 0 once a tab
REM is running this launcher, and 1 for "stay here" - already inside a terminal,
REM switched off in Settings, or no wt.exe. The tab passes --in-tab back so it
REM can never open a second one from inside itself.
REM The tab's first act is to say it came up. The window that opened it is
REM waiting for that, and runs the launcher itself if it never hears.
if /i "%~1"=="--in-tab" (
    python -m tools.terminal_tab --ack >nul 2>&1
    goto :launcher_ready
)
python -m tools.terminal_tab "%~f0"
if not errorlevel 1 exit /b 0
:launcher_ready
REM WD_RESTART_IN_PLACE is set further down, so it is only here already when a
REM restart jumped back. That is also true when an older copy of this file did
REM the jumping, as on the restart that follows an update. The server is told,
REM and leaves the browser to the page that is waiting for it.
if defined WD_RESTART_IN_PLACE set "WD_RESTARTED=1"

REM ---- Check for dependencies -------------------------------------------------
REM Present is not current. tools.deps compares the installed versions with the
REM floors in requirements.txt, so a package that still imports but is older
REM than its floor is upgraded too. Exit 0 is all current, 1 is something
REM missing, 2 is everything installed but something older than a floor.
python -m tools.deps >nul 2>&1
set "DEPS_STATUS=%errorlevel%"
if not "%DEPS_STATUS%"=="0" (
    echo.
    echo  Installing or updating the required Python packages...
    echo  This can take about a minute.
    echo.
    python -m pip install --disable-pip-version-check -q --upgrade -r requirements.txt
    if errorlevel 1 (
        REM An older package still runs the app, so a failed update, offline
        REM for example, starts with a warning. A missing package cannot start.
        if "%DEPS_STATUS%"=="2" (
            echo.
            echo  Could not update some packages. Starting with the versions installed.
            echo.
        ) else (
            echo.
            echo  Some packages failed to install.
            echo.
            echo  Try running this command yourself in PowerShell or Command Prompt
            echo    python -m pip install --upgrade -r "%~dp0requirements.txt"
            echo.
            echo  If pip itself is missing, run
            echo    python -m ensurepip --upgrade
            echo  then try the pip install command above again.
            echo.
            pause
            exit /b 1
        )
    ) else (
        echo.
        echo  Done. Starting WD Wireless Tools...
        echo.
    )
)

REM Everything from here is one parenthesised block, which cmd reads whole
REM before running any of it. An update replaces this file while the old window
REM is still waiting on python; read line by line, the window would resume at
REM a stale offset in the new file and run half a command.
REM PORT is set before the block because %PORT% is expanded when the block is
REM read, not when it runs.
if not defined PORT set "PORT=8675"
REM Tells the server that a restart is this launcher's job: it only has to exit.
set "WD_RESTART_IN_PLACE=1"
(
REM ---- Stop a stale WD Wireless Tools on the port this run will use -----------
REM Only the port the app binds, and only a process that is running server.py.
REM A different program on 8675, or an instance a second window started on
REM another PORT, is left alone.
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":%PORT% "') do powershell -NoProfile -Command "$p = Get-CimInstance Win32_Process -Filter 'ProcessId=%%p' -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine -like '*server.py*') { Stop-Process -Id %%p -Force }" >nul 2>&1

REM ---- Launch -----------------------------------------------------------------
python server.py

REM 75 is "restart": start again from :launcher_ready, in this window. The goto
REM leaves this block and finds the label in the file as it is on disk now, so
REM a restart after an update runs the new launcher. Running the launcher file
REM from here instead stacks one batch inside the last until cmd runs out of
REM stack.
if errorlevel 75 if not errorlevel 76 (
    cls
    goto :launcher_ready
)

if errorlevel 1 (
    echo.
    echo WD Wireless Tools could not start. Review the error above.
) else (
    echo.
    echo WD Wireless Tools has closed normally.
)

pause
exit /b
)
