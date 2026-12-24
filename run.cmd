@echo off
rem Rocket Lander launcher: prepares Python, builds the browser front end if needed, starts the server.
rem Usage: run.cmd [--port 8000] [--rebuild] [--no-browser]
rem Plain batch, so it works under any PowerShell execution policy.
setlocal EnableExtensions

set "ROOT=%~dp0"
set "BACKEND=%ROOT%backend"
set "FRONTEND=%ROOT%frontend"
set "VENV_PY=%BACKEND%\.venv\Scripts\python.exe"
set "PORT=8000"
set "REBUILD="
set "OPEN=--open"

:parse
if "%~1"=="" goto parsed
if /i "%~1"=="--port" (
  set "PORT=%~2"
  shift
  shift
  goto parse
)
if /i "%~1"=="--rebuild" (
  set "REBUILD=1"
  shift
  goto parse
)
if /i "%~1"=="--no-browser" (
  set "OPEN="
  shift
  goto parse
)
echo Unknown option: %~1
echo Usage: run.cmd [--port 8000] [--rebuild] [--no-browser]
exit /b 2
:parsed

rem ---------------------------------------------------------------- Python environment
if exist "%VENV_PY%" goto have_venv
set "SYS_PY="
for %%P in (python.exe python3.exe py.exe) do call :find_python %%P
if not defined SYS_PY (
  set "MSG=Python 3.11 or newer was not found on PATH. Install it from https://www.python.org/downloads/ and run this again."
  goto fail
)
echo Creating the Python environment with %SYS_PY% ...
"%SYS_PY%" -m venv --system-site-packages "%BACKEND%\.venv"
if errorlevel 1 (
  set "MSG=Could not create backend\.venv"
  goto fail
)
:have_venv

"%VENV_PY%" -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" 1>nul 2>nul
if errorlevel 1 (
  set "MSG=Rocket Lander needs Python 3.11 or newer. Delete backend\.venv, install a newer Python and run this again."
  goto fail
)
"%VENV_PY%" -c "import numpy" 1>nul 2>nul
if errorlevel 1 (
  echo Installing numpy ...
  "%VENV_PY%" -m pip install "numpy>=1.26"
  if errorlevel 1 (
    set "MSG=Could not install numpy with pip. Install numpy into backend\.venv manually."
    goto fail
  )
)

rem ---------------------------------------------------------------- browser front end
if defined REBUILD goto build
if exist "%FRONTEND%\dist\index.html" goto serve
:build
where npm.cmd 1>nul 2>nul
if errorlevel 1 (
  set "MSG=Node.js is required to build the front end. Install it from https://nodejs.org/ and run this again."
  goto fail
)
pushd "%FRONTEND%"
if not exist node_modules (
  echo Installing front-end packages ...
  call npm.cmd install
  if errorlevel 1 (
    popd
    set "MSG=npm install failed."
    goto fail
  )
)
echo Building the front end ...
call npm.cmd run build
if errorlevel 1 (
  popd
  set "MSG=The front-end build failed."
  goto fail
)
popd

rem ---------------------------------------------------------------- server
:serve
echo Starting Rocket Lander on http://127.0.0.1:%PORT% - press Ctrl+C to stop.
pushd "%BACKEND%"
"%VENV_PY%" -m rocket_lander --port %PORT% --static "%FRONTEND%\dist" %OPEN%
set "CODE=%ERRORLEVEL%"
popd
exit /b %CODE%

rem Remember the first python on PATH that is not the Microsoft Store alias (it only opens the Store).
:find_python
if defined SYS_PY exit /b 0
for /f "delims=" %%I in ('where %1 2^>nul') do (
  if not defined SYS_PY (
    echo %%I| findstr /i "WindowsApps" 1>nul || set "SYS_PY=%%I"
  )
)
exit /b 0

:fail
echo.
echo %MSG%
pause
exit /b 1
