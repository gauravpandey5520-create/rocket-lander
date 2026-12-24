<#
.SYNOPSIS
    Starts Rocket Lander: prepares Python, builds the browser front end if needed, runs the server.

.DESCRIPTION
    1. Uses backend\.venv if it exists, otherwise creates it (re-using a system-wide numpy when one
       is installed, otherwise installing numpy with pip).
    2. Builds frontend\dist with npm if it is missing (or when -Rebuild is given).
    3. Starts the simulation server and opens the game in your browser.

.EXAMPLE
    .\run.ps1
.EXAMPLE
    .\run.ps1 -Port 8080 -Rebuild -NoBrowser
#>
param(
    [int]$Port = 8000,
    [switch]$Rebuild,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$backend = Join-Path $root 'backend'
$frontend = Join-Path $root 'frontend'
$venvPython = Join-Path $backend '.venv\Scripts\python.exe'

function Find-SystemPython {
    foreach ($name in @('python', 'python3', 'py')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        # Skip the Microsoft Store "python" alias, which only opens the Store.
        if ($cmd -and $cmd.Source -notlike '*\WindowsApps\*') { return $cmd.Source }
    }
    throw 'Python 3.11 or newer was not found on PATH. Install it from https://www.python.org/downloads/ and run this script again.'
}

# True when the snippet runs without error in the venv (stderr is discarded).
function Test-VenvPython([string]$Code) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $venvPython -c $Code 2>&1 | Out-Null
        return ($LASTEXITCODE -eq 0)
    }
    finally {
        $ErrorActionPreference = $previous
    }
}

# ---------------------------------------------------------------- Python environment
if (-not (Test-Path $venvPython)) {
    $systemPython = Find-SystemPython
    Write-Host "Creating the Python environment with $systemPython ..." -ForegroundColor Cyan
    & $systemPython -m venv --system-site-packages (Join-Path $backend '.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Could not create backend\.venv' }
}

if (-not (Test-VenvPython 'import sys; assert sys.version_info >= (3, 11)')) {
    throw 'Rocket Lander needs Python 3.11 or newer. Delete backend\.venv, install a newer Python and run this script again.'
}

if (-not (Test-VenvPython 'import numpy')) {
    Write-Host 'Installing numpy ...' -ForegroundColor Cyan
    & $venvPython -m pip install 'numpy>=1.26'
    if ($LASTEXITCODE -ne 0) { throw 'Could not install numpy (pip failed). Install numpy into backend\.venv manually.' }
}

# ---------------------------------------------------------------- browser front end
$distIndex = Join-Path $frontend 'dist\index.html'
if ($Rebuild -or -not (Test-Path $distIndex)) {
    # npm.cmd avoids the npm.ps1 shim, which strict execution policies block.
    $npm = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue
    if (-not $npm) { throw 'Node.js (npm) is required to build the front end. Install it from https://nodejs.org/ and run this script again.' }
    Push-Location $frontend
    try {
        if (-not (Test-Path (Join-Path $frontend 'node_modules'))) {
            Write-Host 'Installing front-end packages ...' -ForegroundColor Cyan
            & $npm.Source install
            if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
        }
        Write-Host 'Building the front end ...' -ForegroundColor Cyan
        & $npm.Source run build
        if ($LASTEXITCODE -ne 0) { throw 'The front-end build failed' }
    }
    finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------- server
$serverArgs = @('-m', 'rocket_lander', '--port', $Port, '--static', (Join-Path $frontend 'dist'))
if (-not $NoBrowser) { $serverArgs += '--open' }
Write-Host "Starting Rocket Lander on http://127.0.0.1:$Port  (Ctrl+C to stop)" -ForegroundColor Green
Push-Location $backend
try {
    & $venvPython @serverArgs
}
finally {
    Pop-Location
}
