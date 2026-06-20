# Asset Studio — launch backend + frontend (Electron dev).
# Backend starts in its own window on :8777; Vite + Electron run here.
param([switch]$NoElectron)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$backend = Join-Path $root "backend"
$frontend = Join-Path $root "frontend"
$venvPy = Join-Path $backend ".venv\Scripts\python.exe"

if (-not (Test-Path $venvPy)) {
    Write-Host "Backend venv missing — running setup first..." -ForegroundColor Yellow
    & (Join-Path $root "setup.ps1")
}

Write-Host "Starting backend on http://127.0.0.1:8777 ..." -ForegroundColor Cyan
Start-Process -FilePath $venvPy -ArgumentList "-m", "asset_studio.main" -WorkingDirectory $backend

# wait for health
$ok = $false
for ($i = 0; $i -lt 40; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:8777/api/health" -TimeoutSec 1 | Out-Null; $ok = $true; break }
    catch { Start-Sleep -Milliseconds 500 }
}
if ($ok) { Write-Host "Backend is up." -ForegroundColor Green }
else { Write-Host "Backend not responding yet; continuing anyway." -ForegroundColor Yellow }

Push-Location $frontend
if ($NoElectron) {
    Write-Host "Starting Vite dev server (open http://localhost:5173) ..." -ForegroundColor Cyan
    npm run dev
} else {
    Write-Host "Starting Vite + Electron ..." -ForegroundColor Cyan
    npm run app
}
Pop-Location
