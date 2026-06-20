# Asset Studio - one-time setup (idempotent): checks prerequisites, builds the
# backend venv + deps, installs frontend deps, and builds the UI. Safe to re-run.
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

function Fail($msg) {
    Write-Host ""
    Write-Host $msg -ForegroundColor Red
    Write-Host ""
    Read-Host "Press Enter to close"
    exit 1
}

try {
    Write-Host "== Asset Studio setup ==" -ForegroundColor Cyan

    # --- prerequisites -----------------------------------------------------
    $py = $null
    foreach ($c in @("python", "py")) { if (Get-Command $c -ErrorAction SilentlyContinue) { $py = $c; break } }
    if (-not $py) { Fail "Python not found. Install Python 3.10+ from https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), then run this again." }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail "Node.js not found. Install the LTS from https://nodejs.org/, then run this again." }
    Write-Host ("Python: " + (& $py --version 2>&1)) -ForegroundColor Green
    Write-Host ("Node:   " + (node --version)) -ForegroundColor Green

    # --- backend venv + deps ----------------------------------------------
    $backend = Join-Path $root "backend"
    $venvPy = Join-Path $backend ".venv\Scripts\python.exe"
    if (-not (Test-Path $venvPy)) {
        Write-Host "Creating Python virtual environment..." -ForegroundColor Yellow
        & $py -m venv (Join-Path $backend ".venv")
    }
    Write-Host "Installing backend dependencies (a few minutes the first time)..." -ForegroundColor Yellow
    & $venvPy -m pip install --upgrade pip --quiet
    & $venvPy -m pip install -r (Join-Path $backend "requirements.txt")
    Write-Host "Backend ready." -ForegroundColor Green
    Write-Host "  (optional GPU/3D backends: $venvPy -m pip install -r backend/requirements-optional.txt)" -ForegroundColor DarkGray

    # --- frontend deps + build --------------------------------------------
    $frontend = Join-Path $root "frontend"
    Push-Location $frontend
    if (-not (Test-Path (Join-Path $frontend "node_modules"))) {
        Write-Host "Installing frontend dependencies (npm install)..." -ForegroundColor Yellow
        npm install --no-fund --no-audit
    }
    Write-Host "Building the app..." -ForegroundColor Yellow
    npm run build
    Pop-Location
    if (-not (Test-Path (Join-Path $frontend "dist\index.html"))) { Fail "UI build did not produce frontend/dist. Check the npm output above." }
    Write-Host "Frontend ready." -ForegroundColor Green

    # --- Claude Code CLI (optional but needed to drive sessions) -----------
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
        Write-Host ""
        Write-Host "NOTE: Claude Code CLI not found. To send/run sessions, install it once:" -ForegroundColor Yellow
        Write-Host "    npm install -g @anthropic-ai/claude-code" -ForegroundColor Yellow
        Write-Host "  then run:  claude   (and log in)." -ForegroundColor Yellow
    } else {
        Write-Host ("Claude CLI: " + (Get-Command claude).Source) -ForegroundColor Green
    }

    # --- optional AI pack --------------------------------------------------
    Write-Host ""
    Write-Host "The studio + Claude features are ready now." -ForegroundColor Green
    $ai = Read-Host "Also install the local AI pack? (background removal + optional GPU image/3D stack) [y/N]"
    if ($ai -match '^(y|yes)$') {
        $aipack = Join-Path $root "Install AI Pack.ps1"
        if (Test-Path $aipack) { & $aipack -NoPause }
        else { Write-Host "Install AI Pack.ps1 not found - skipping." -ForegroundColor Yellow }
    } else {
        Write-Host "Skipped. Run 'Install AI Pack.ps1' anytime (right-click -> Run with PowerShell)." -ForegroundColor DarkGray
    }

    # --- bundled Claude skills -> ~/.claude/skills ------------------------
    # Curated knowledge skills ship with the repo. They install DISABLED by default
    # (disable-model-invocation) so they cost no tokens until you enable them in the
    # studio's Skills tab. Existing skills of the same name are left untouched.
    $bundled = Join-Path $root "skills"
    if (Test-Path $bundled) {
        $skillsDest = Join-Path $env:USERPROFILE ".claude\skills"
        New-Item -ItemType Directory -Force -Path $skillsDest | Out-Null
        $added = 0
        foreach ($s in Get-ChildItem $bundled -Directory) {
            $d = Join-Path $skillsDest $s.Name
            if (-not (Test-Path $d)) { Copy-Item $s.FullName $d -Recurse; $added++ }
        }
        Write-Host ("Bundled skills: installed $added new (disabled by default - enable in the Skills tab).") -ForegroundColor Green
    }

    Write-Host ""
    Write-Host "Setup complete." -ForegroundColor Cyan
}
catch {
    Fail ("Setup failed: " + $_.Exception.Message)
}
