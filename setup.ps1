# Asset Studio - one setup that fixes everything (idempotent + self-healing).
# Stops any running instance, (re)builds a working Python venv, installs + VERIFIES the backend,
# installs frontend deps + builds the UI, verifying each step with a clear message on failure.
# Safe to re-run anytime. Pass -Yes to skip the optional-AI-pack prompt and the final pause.
param([switch]$Yes)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$backend = Join-Path $root "backend"
$frontend = Join-Path $root "frontend"
$venvDir = Join-Path $backend ".venv"
$venvPy = Join-Path $venvDir "Scripts\python.exe"
$feMods = Join-Path $frontend "node_modules"

function Fail($msg) { Write-Host ""; Write-Host ("[X] " + $msg) -ForegroundColor Red; Write-Host ""; if (-not $Yes) { Read-Host "Press Enter to close" }; exit 1 }
function Step($msg) { Write-Host ("==> " + $msg) -ForegroundColor Cyan }
function Good($msg) { Write-Host ("[ok] " + $msg) -ForegroundColor Green }

try {
    Write-Host ""
    Write-Host "===== Asset Studio - setup / repair =====" -ForegroundColor Cyan

    # 0) stop any running instance so nothing is file-locked and port 8777 is free
    Step "Stopping any running Asset Studio instance..."
    $stop = @()
    $stop += Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains("asset_studio.main") }
    $stop += Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -eq "node.exe" -or $_.Name -eq "electron.exe") -and $_.CommandLine -and $_.CommandLine.Contains($feMods) }
    foreach ($p in $stop) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    if ($stop.Count -gt 0) { Start-Sleep -Milliseconds 1000 }

    # 1) prerequisites: Python 3.10+, Node.js and Claude Code. Installed with winget when missing,
    #    so a fresh PC needs nothing done by hand first.
    Step "Checking Python and Node..."
    function Refresh-Path {
        $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
    }
    function Try-Winget($id, $what) {
        if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
        Step ("Installing " + $what + " with winget (one time, a few minutes)...")
        $eap = $ErrorActionPreference; $ErrorActionPreference = "Continue"
        & winget install --id $id -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity 2>&1 | Out-Host
        $ErrorActionPreference = $eap
        Refresh-Path
        return $true
    }
    function Find-Python {
        # A python that really RUNS and is 3.10+. The Store's python.exe stub and a stale PATH entry both fail here.
        $cands = @()
        foreach ($c in @("py", "python", "python3")) { $g = Get-Command $c -ErrorAction SilentlyContinue; if ($g) { $cands += $g.Source } }
        foreach ($d in @((Join-Path $env:LOCALAPPDATA "Programs\Python"), "C:\Program Files", "C:\")) {
            if (Test-Path $d) {
                Get-ChildItem $d -Directory -Filter "Python3*" -ErrorAction SilentlyContinue | Sort-Object Name -Descending |
                    ForEach-Object { $cands += (Join-Path $_.FullName "python.exe") }
            }
        }
        foreach ($c in $cands) {
            if (-not (Test-Path $c)) { continue }
            $isPy = ((Split-Path $c -Leaf) -ieq "py.exe")
            $v = $null
            try {
                if ($isPy) { $v = (& $c -3 -c "import sys;print('%d.%d'%sys.version_info[:2])" 2>$null | Select-Object -First 1) }
                else { $v = (& $c -c "import sys;print('%d.%d'%sys.version_info[:2])" 2>$null | Select-Object -First 1) }
            } catch { $v = $null }
            if ($v -and ("$v" -match '^(\d+)\.(\d+)$')) {
                $maj = [int]$Matches[1]; $min = [int]$Matches[2]
                if ($maj -gt 3 -or ($maj -eq 3 -and $min -ge 10)) { return @{ exe = $c; ver = "$v"; py3 = $isPy } }
            }
        }
        return $null
    }
    $found = Find-Python
    if (-not $found) {
        if (Try-Winget "Python.Python.3.12" "Python 3.12") { $found = Find-Python }
    }
    if (-not $found) { Fail "Python 3.10+ not found and winget could not install it. Install it from https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), then run this again." }
    $pyExe = $found.exe; $pyVer = $found.ver
    $pyArgs = @(); if ($found.py3) { $pyArgs = @("-3") }
    Good ("Python " + $pyVer + " (" + $pyExe + ")")
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Try-Winget "OpenJS.NodeJS.LTS" "Node.js LTS" | Out-Null }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail "Node.js not found and winget could not install it. Install the LTS from https://nodejs.org/, then run this again." }
    Good ("Node " + (node --version))
    # Claude Code itself, so a new PC can send its first message. Logging in stays a one-time step.
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
        Step "Installing Claude Code (npm install -g @anthropic-ai/claude-code)..."
        $eap = $ErrorActionPreference; $ErrorActionPreference = "Continue"
        npm install -g @anthropic-ai/claude-code --no-fund --no-audit 2>&1 | Out-Host
        $ErrorActionPreference = $eap
        Refresh-Path
        if (Get-Command claude -ErrorAction SilentlyContinue) { Good "Claude Code installed. Log in once: the app asks, or run 'claude' in a terminal." }
        else { Write-Host "[!] Claude Code did not install; Settings in the app can install it later." -ForegroundColor Yellow }
    }

    # 2) Python venv - create it, or REBUILD it if the existing one is broken/incomplete
    $venvGood = $false
    if (Test-Path $venvPy) {
        try { & $venvPy -c "import ensurepip" 2>$null; if ($LASTEXITCODE -eq 0) { $venvGood = $true } } catch {}
    }
    if (-not $venvGood) {
        if (Test-Path $venvDir) {
            Step "The Python environment is missing pieces - rebuilding it..."
            try { Remove-Item $venvDir -Recurse -Force }
            catch { Fail "Could not replace the old environment - is Asset Studio still open? Close it (tray icon -> Quit) and run this again." }
        }
        else { Step "Creating the Python environment..." }
        & $pyExe @pyArgs -m venv $venvDir
        if (-not (Test-Path $venvPy)) { Fail "Could not create the Python environment. Reinstall Python 3.10+ and run this again." }
    }
    Good "Python environment ready."

    # 3) backend dependencies (prefer prebuilt wheels so nothing has to compile from source)
    Step "Installing backend dependencies (can take a few minutes the first time)..."
    & $venvPy -m pip install --upgrade pip --quiet
    & $venvPy -m pip install --prefer-binary -r (Join-Path $backend "requirements.txt")
    if ($LASTEXITCODE -ne 0) {
        Fail ("Installing backend dependencies failed (see the pip messages above). " +
              "If it mentions a COMPILER or 'building from source' (e.g. for numpy/scipy), your Python " +
              "(" + $pyVer + ") is too new for a prebuilt download - install Python 3.12 from " +
              "https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), delete backend\.venv, " +
              "and run this again. Otherwise check your internet connection and re-run.")
    }
    Good "Backend dependencies installed."

    # 4) VERIFY the backend actually imports - this is exactly what 'Backend didn't start' means.
    #    It also checks the FEATURE endpoints are mounted: importing proves the code parses, but a
    #    router that failed to register leaves a whole tab dead at runtime with no error anywhere.
    Step "Verifying the backend loads..."
    $verify = @'
import sys
sys.path.insert(0, sys.argv[1])      # run as a FILE, so the backend dir is not on sys.path by default
import asset_studio.main as m
def paths(routes):
    out = []
    for r in routes:
        p = getattr(r, "path", None)
        if p:
            out.append(p)
        sub = getattr(r, "original_router", None)     # FastAPI keeps included routers nested
        if sub is not None:
            out += paths(getattr(sub, "routes", []) or [])
    return out
have = set(paths(m.app.routes))
need = ["/api/health", "/api/settings", "/api/plugins", "/api/chat-providers", "/api/plans",
        "/api/bridge/{pid}/v1/messages", "/api/mission/agents", "/api/workspace/raw",
        "/api/jobs", "/api/providers",
        # The Studio engine, the forge and what every agent is told about. A router that fails to
        # register leaves a whole window dead at runtime with no error anywhere, so name them here
        # and let setup refuse rather than let the user find out by opening the tab.
        "/api/engine/projects", "/api/engine/module", "/api/engine/loader",
        "/api/live/forge", "/api/live/look", "/api/live/bench",
        "/api/graphify/query", "/api/web/fetch", "/api/review/render"]
missing = [n for n in need if n not in have]
print("MISSING_ROUTES " + ", ".join(missing) if missing else "IMPORT_OK %d routes" % len(have))
'@
    # Run it from a FILE, not `python -c`: passing a multi-line script as one native-command
    # argument makes Windows strip the embedded double quotes, and the probe dies on a
    # SyntaxError that has nothing to do with the app.
    $verifyFile = Join-Path ([System.IO.Path]::GetTempPath()) "asset-studio-verify.py"
    # UTF-8 with NO byte-order mark: Set-Content -Encoding utf8 adds one on Windows PowerShell 5.1.
    [System.IO.File]::WriteAllText($verifyFile, $verify, (New-Object System.Text.UTF8Encoding($false)))
    Push-Location $backend
    $eap = $ErrorActionPreference; $ErrorActionPreference = "Continue"
    $probe = (& $venvPy $verifyFile $backend 2>&1 | Out-String)
    $probeCode = $LASTEXITCODE
    $ErrorActionPreference = $eap
    Pop-Location
    Remove-Item $verifyFile -ErrorAction SilentlyContinue
    if ($probeCode -ne 0 -or $probe -notmatch "IMPORT_OK") {
        Write-Host ""
        Write-Host $probe.Trim() -ForegroundColor Red
        Fail "The backend could not load (error above). Run this setup again; if it still fails, send me that red text."
    }
    Good ("Backend loads cleanly - " + ($probe.Trim() -replace "IMPORT_OK ", "") + " served.")

    # 5) frontend dependencies + build (the UI is a pre-built bundle, so it must be rebuilt)
    Push-Location $frontend
    Step "Installing / updating the UI dependencies..."
    npm install --no-fund --no-audit
    if ($LASTEXITCODE -ne 0) { Pop-Location; Fail "npm install failed (see output above). Check Node.js / your internet, then run this again." }
    Step "Building the UI..."
    # the app is one large bundle; on a low-RAM fresh PC the tsc+vite build can OOM
    # ("JavaScript heap out of memory") — give Node headroom so setup doesn't fail there.
    $env:NODE_OPTIONS = "--max-old-space-size=4096"
    npm run build
    $buildCode = $LASTEXITCODE
    Remove-Item Env:\NODE_OPTIONS -ErrorAction SilentlyContinue
    Pop-Location
    if ($buildCode -ne 0 -or -not (Test-Path (Join-Path $frontend "dist\index.html"))) { Fail "Building the UI failed (see output above)." }
    Good "UI built."

    # 6) bundled Claude skills -> ~/.claude/skills (disabled by default; enable in the Skills tab)
    $bundled = Join-Path $root "skills"
    if (Test-Path $bundled) {
        $skillsDest = Join-Path $env:USERPROFILE ".claude\skills"
        New-Item -ItemType Directory -Force -Path $skillsDest | Out-Null
        $added = 0
        foreach ($s in Get-ChildItem $bundled -Directory) {
            $d = Join-Path $skillsDest $s.Name
            if (-not (Test-Path $d)) { Copy-Item $s.FullName $d -Recurse; $added++ }
        }
        Good ("Bundled skills: " + $added + " new installed (disabled by default).")
    }

    # 6b) graphify - the code knowledge-graph that powers the Graphify chat toggle.
    #     RELIABLE install = the backend's OWN self-contained one (a dedicated venv under data/, prebuilt
    #     wheels, no pipx / no PATH) - the exact path the app uses at runtime; it also wires the /graphify
    #     Claude skill. We still try pipx first (best-effort) so the bare `graphify` CLI is on PATH for
    #     manual terminal use, but success no longer DEPENDS on pipx - which is flaky on a fresh Windows
    #     PC (that is why this step used to report "graphify is not installed yet").
    Step "Installing graphify (knowledge-graph for the Graphify toggle)..."
    try {   # best-effort: put `graphify` on PATH via pipx (fine if it fails; the venv install below covers it)
        & $pyExe @pyArgs -m pip install --user --quiet --upgrade pipx 2>&1 | Out-Null
        & $pyExe @pyArgs -m pipx install graphifyy 2>&1 | Out-Null
        & $pyExe @pyArgs -m pipx upgrade graphifyy 2>&1 | Out-Null
        & $pyExe @pyArgs -m pipx ensurepath 2>&1 | Out-Null
        $g = Get-Command graphify -ErrorAction SilentlyContinue
        if ($g) { & $g.Source install --platform claude 2>&1 | Out-Null }
    } catch {}
    # RELIABLE: the backend's self-contained install (dedicated venv, no pipx/PATH) + wires the /graphify
    # skill. This is the one that MUST succeed - it builds each project's graph. On failure we print the
    # actual pip error (not a vague "not installed") so it's diagnosable.
    $gOut = ""
    Push-Location $backend
    try {
        $gOut = (& $venvPy -c "from asset_studio import graphify_index as g; ok=g.ensure_installed(block=True, timeout=900); print('READY' if ok else 'FAILED: ' + str(g.install_status().get('error') or 'unknown'))" 2>&1 | Out-String).Trim()
    } catch { $gOut = "FAILED: " + $_.Exception.Message }
    Pop-Location
    if ($gOut -match 'READY') { Good "graphify ready (self-contained) - the Graphify toggle builds a graph in EVERY project." }
    else {
        Write-Host ("  graphify install problem -> " + $gOut) -ForegroundColor Yellow
        Write-Host "  (Not fatal: the Graphify toggle retries this same install the first time you turn it on.)" -ForegroundColor Yellow
    }

    # 7) Claude Code CLI note (needed to drive AI sessions)
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
        Write-Host ""
        Write-Host "NOTE: Claude Code CLI not found. To run AI sessions, install it once:" -ForegroundColor Yellow
        Write-Host "    npm install -g @anthropic-ai/claude-code" -ForegroundColor Yellow
        Write-Host "  then run 'claude' once and log in." -ForegroundColor Yellow
    }

    # 7b) OpenAI Codex CLI - the Studio's second chat agent (and the co-run reviewer).
    #     Auto-installed because it is tiny (~2 packages, seconds) and the Codex agent is dead
    #     without it. Signing in stays manual (it opens a browser). Non-fatal either way: the
    #     Studio just shows Codex as "not installed" and everything else keeps working.
    Step "Checking the Codex agent CLI..."
    if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
        try { & npm install -g "@openai/codex" --no-fund --no-audit 2>&1 | Out-Null } catch {}
    }
    if (Get-Command codex -ErrorAction SilentlyContinue) {
        $cv = ""
        try { $cv = (& codex --version 2>&1 | Select-Object -First 1) } catch {}
        Good ("Codex CLI ready. " + $cv)
        $cstat = ""
        try { $cstat = (& codex login status 2>&1 | Out-String) } catch {}
        if ($cstat -match "(?i)not logged in") {
            Write-Host "  NOTE: Codex is installed but NOT signed in - run 'codex login' once." -ForegroundColor Yellow
        }
    }
    else {
        Write-Host "  Codex CLI unavailable (optional) - install later: npm install -g @openai/codex" -ForegroundColor Yellow
    }

    # 8) optional local AI pack
    if (-not $Yes) {
        Write-Host ""
        $ai = Read-Host "Also install the optional local AI pack (background removal + GPU image/3D)? [y/N]"
        if ($ai -match '^(y|yes)$') {
            $aipack = Join-Path $root "Install AI Pack.ps1"
            if (Test-Path $aipack) { & $aipack -NoPause } else { Write-Host "Install AI Pack.ps1 not found - skipping." -ForegroundColor Yellow }
        }
    }

    Write-Host ""
    Good "Setup complete - Asset Studio is ready."
    Write-Host "    Launch it with 'Asset Studio.vbs' (or the desktop shortcut)." -ForegroundColor Green
    Write-Host ""
    if (-not $Yes) { Read-Host "Press Enter to close" }
}
catch {
    Fail ("Setup hit an error: " + $_.Exception.Message)
}
