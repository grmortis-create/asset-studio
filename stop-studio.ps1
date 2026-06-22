$ErrorActionPreference = 'SilentlyContinue'
$root = $PSScriptRoot
$feMods = Join-Path (Join-Path $root 'frontend') 'node_modules'

Write-Host ''
Write-Host 'Stopping Asset Studio (backend + frontend) so the files unlock...' -ForegroundColor Cyan
Write-Host ''

# the backend (python -m asset_studio.main) + this install's Vite/Electron (node/electron under
# frontend\node_modules). Only THIS install — won't touch VS Code or other Node/Electron apps.
$procs = @()
$procs += Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains('asset_studio') }
$procs += Get-CimInstance Win32_Process |
  Where-Object { ($_.Name -eq 'node.exe' -or $_.Name -eq 'electron.exe') -and $_.CommandLine -and $_.CommandLine.Contains($feMods) }

foreach ($p in $procs) { Write-Host ('  stopping ' + $p.Name + '  PID ' + $p.ProcessId); Stop-Process -Id $p.ProcessId -Force }
Start-Sleep -Seconds 1

Write-Host ''
if ($procs.Count -gt 0) {
  Write-Host ('Stopped ' + $procs.Count + ' process(es). The folder is free now — you can delete/replace it, or relaunch Asset Studio.') -ForegroundColor Green
} else {
  Write-Host 'No running Asset Studio processes found (already stopped).' -ForegroundColor Yellow
}
Write-Host ''
