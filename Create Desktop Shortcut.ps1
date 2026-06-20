# Creates a Desktop + Start-Menu shortcut to the silent Asset Studio launcher,
# with the app icon. Run once:  right-click -> Run with PowerShell.
$root = $PSScriptRoot
$vbs  = Join-Path $root "Asset Studio.vbs"
$icon = Join-Path $root "frontend\electron\icon.ico"

if (-not (Test-Path $vbs))  { Write-Host "Launcher not found: $vbs" -ForegroundColor Red; exit 1 }

$ws = New-Object -ComObject WScript.Shell
$targets = @(
    [Environment]::GetFolderPath('Desktop'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
)
foreach ($dir in $targets) {
    $lnk = Join-Path $dir 'Asset Studio.lnk'
    $sc  = $ws.CreateShortcut($lnk)
    $sc.TargetPath       = "wscript.exe"
    $sc.Arguments        = '"' + $vbs + '"'
    $sc.WorkingDirectory = $root
    if (Test-Path $icon) { $sc.IconLocation = $icon }
    $sc.Description       = "Asset Studio"
    $sc.Save()
    Write-Host "Created $lnk" -ForegroundColor Green
}
Write-Host ""
Write-Host "Done. Double-click 'Asset Studio' on your Desktop to launch it." -ForegroundColor Cyan
Write-Host "It opens in a window and stays in your system tray (right-click the tray icon for options)."
