# Make Vids MCP use THIS PC's real Chrome profile, signed in, instead of its own empty profile.
#
# The MCP starts its own Chrome with --user-data-dir=<VIDS_MCP_PROFILE>. Pointing that at a COPY of
# the everyday profile gives it the Google sign-in already on the PC. The copy is made once here,
# while Chrome holds the real files open; it starts as a mirror and Vids MCP signs into it only if
# Google ends that session later.
#
# The copy uses the whole "User Data" folder and takes only the profile named in
# VidsMCPProfile.txt, so Local State (the cookie key on Windows) and that profile's own
# Preferences travel together. Navigation is the PROFILE name, not a folder: "Default" is the
# person named "VGkavles" in Local State, and copying "Default" alone would carry a name that
# belongs to the other person.
#
# Caches are skipped: 6.9 GB of Default is Cache, Code Cache and Service Worker, and none of it
# holds a sign-in.
$ErrorActionPreference = 'Stop'
$ud    = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
$dest  = Join-Path $env:USERPROFILE 'vids-chrome-profile'
$srcProf = 'Default'                     # change to 'Profile 1' ... for another of the four accounts
$skip = @('Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'GrShaderCache', 'GraphiteDawnCache',
          'Service Worker', 'DawnCache', 'DawnGraphiteCache', 'Crashpad', 'SwReporter',
          'component_crx_cache', 'extensions_crx_cache')

# Chrome must not hold the destination, and a half copy is worse than none.
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }

$xdg = Join-Path $dest 'User Data'
New-Item -ItemType Directory -Force -Path $xdg | Out-Null

# 1) Local State (cookie key + the people list), straight from the live folder.
Copy-Item (Join-Path $ud 'Local State') (Join-Path $xdg 'Local State') -Force

# 2) The chosen profile: real files, no caches.
$dstProf = Join-Path $xdg $srcProf
New-Item -ItemType Directory -Force -Path $dstProf | Out-Null
$args = @($dstProf, (Join-Path $ud $srcProf), '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1')
foreach ($s in $skip) { $args += '/XD'; $args += (Join-Path $ud $srcProf) }
# /XD is a global list of paths, not per folder: list every skip path for this profile.
$args = @($dstProf, (Join-Path $ud $srcProf), '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1')
$skipFull = $skip | ForEach-Object { Join-Path (Join-Path $ud $srcProf) $_ }
$args += '/XD'
$args += $skipFull
$r = Start-Process robocopy -ArgumentList $args -Wait -PassThru -WindowStyle Hidden
if ($r.ExitCode -ge 8) { throw "robocopy failed ($($r.ExitCode))" }

# 3) Tell the MCP which person to open (Chrome navigates by profile NAME, not folder).
$state = Get-Content (Join-Path $xdg 'Local State') -Raw | ConvertFrom-Json
$client = $state.oauth_client_id
if (-not $client) { throw "Local State has no oauth_client_id; cannot seed the profile id." }
$dirName = ([guid]::NewGuid().ToString('N'))
$infoCache = @{}
foreach ($p in $state.profile.info_cache.PSObject.Properties) {
  $infoCache[$p.Name] = @{
    name = $p.Value.name; user_name = $p.Value.user_name; gaia = $p.Value.gaia
    avatar_icon = $p.Value.avatar_icon; background_color = $p.Value.background_color
    is_using_default_avatar = $p.Value.is_using_default_avatar
    is_default_avatar = $p.Value.is_default_avatar
  }
}
# Only the copied profile is listed, so the copy opens as one person and nothing else.
$chosen = $srcProf
$lastUsed = $state.profile.last_used
$seed = @{
  profile = @{ info_cache = $infoCache; last_used = $chosen; last_active_profiles = @($chosen) }
  oauth_client_id = $client
}
New-Item -ItemType Directory -Force -Path (Join-Path $xdg $dirName) | Out-Null
$seed | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $xdg $dirName 'Local State') -Encoding UTF8
Set-Content (Join-Path $dest 'VidsMCPProfile.txt') "$xdg\$dirName" -Encoding ASCII

# 4) Remove the profile's lockfiles so a copied store can be opened by another Chrome.
Get-ChildItem $dstProf -Filter 'lockfile' -Force -EA SilentlyContinue | Remove-Item -Force -EA SilentlyContinue
$size = (Get-ChildItem $xdg -Recurse -File -EA SilentlyContinue | Measure-Object Length -Sum).Sum
"Copied profile '{0}' for person '{1}'" -f $srcProf, $infoCache[$chosen].name
"Profile home: {0}\{1}" -f $xdg, $dirName
"Size: {0:N0} MB" -f ($size / 1MB)
