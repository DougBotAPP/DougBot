# The Tauri app's update, run on a Windows machine (docs/adr/doug-0104-desktop-electron.md, "Self-update"): the released
# Tauri app is installed, given data and a login entry and started; then the new installer runs with exactly the
# arguments tauri-plugin-updater gives an NSIS installer (`/P /UPDATE /R /ARGS`, plus the app's own arguments after
# /ARGS). What must hold afterwards: the new app is installed and running (and still is 20 s later), the old folder, its
# processes and its uninstall entry are gone, there is one DougBot entry in Apps, the login entry and the shortcut start
# the new app, and the person's data is where it was.
param(
  [Parameter(Mandatory)][string]$NewSetup,
  [string]$OldVersion = "0.8.19",
  # The released installer's digest (`/api/desktop/latest`, the release's own `.sha256`): the server has no file for it.
  [string]$OldSha256 = "8e94f001e5e47cef00612be320b3d64ea79f1698a2e209fe8cec0f342cf559c3",
  # Where the old app is installed (a folder with letters outside ASCII, in the second variant of the job).
  [string]$OldDir = "",
  [string]$UpdaterArgs = "/P /UPDATE /R /ARGS"
)
$ErrorActionPreference = "Stop"
$work = Join-Path ([IO.Path]::GetTempPath()) "bridge-check"
New-Item -ItemType Directory -Force $work | Out-Null
function Fail($m) { Write-Host "::error::$m"; exit 1 }
function Entries { Get-ChildItem "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall" | Where-Object { (Get-ItemProperty $_.PSPath).DisplayName -like "DougBot*" } }

# The released app, as a person has it.
$base = "https://dougbot.app/api/desktop/download/$OldVersion/DougBot_${OldVersion}_x64-setup.exe"
$old = Join-Path $work "old-setup.exe"
Invoke-WebRequest $base -OutFile $old
if ((Get-FileHash $old -Algorithm SHA256).Hash.ToLower() -ne $OldSha256) { Fail "the released installer's checksum differs" }
$flags = @("/S"); if ($OldDir) { $flags += "/D=$OldDir" }
Start-Process $old -ArgumentList $flags -Wait
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\DougBot"
if (-not (Test-Path $key)) { Fail "the old app did not install (no uninstall entry)" }
$oldDirNow = (Get-ItemProperty $key).InstallLocation.Trim('"')
$oldExe = Join-Path $oldDirNow (Get-ItemProperty $key).MainBinaryName
if (-not (Test-Path $oldExe)) { Fail "the old app's exe is not at $oldExe" }
Write-Host "old app: $oldExe"

# What the person has: data, a login entry (the autostart plugin's), the app running.
$data = Join-Path $env:APPDATA "app.dougbot.desktop"
New-Item -ItemType Directory -Force $data | Out-Null
Set-Content (Join-Path $data "bridge-sentinel.txt") "keep"
Set-Content (Join-Path $data "servers.json") '{"current":"https://dougbot.app","servers":["https://dougbot.app"]}'
$agentes = Join-Path $HOME ".agentes"
New-Item -ItemType Directory -Force $agentes | Out-Null
Set-Content (Join-Path $agentes "bridge-sentinel.txt") "keep"
$run = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
# A fresh account has no Run key yet.
if (-not (Test-Path $run)) { New-Item -Path $run -Force | Out-Null }
Set-ItemProperty $run -Name DougBot -Value "`"$oldExe`" --autostart"
$oldProc = Start-Process $oldExe -PassThru
Start-Sleep 8
Write-Host "old app still running before the update: $(-not $oldProc.HasExited)"

# The update.
$start = Get-Date
# Not -Wait: it waits for the whole tree, and the app the installer opens again is in it.
$setup = Start-Process $NewSetup -ArgumentList $UpdaterArgs -PassThru
if (-not $setup.WaitForExit(240000)) { Fail "the installer did not end in 4 minutes" }
Write-Host "installer took $([int]((Get-Date) - $start).TotalSeconds) s"

$newDir = Join-Path $env:LOCALAPPDATA "Programs\DougBot"
$newExe = Join-Path $newDir "DougBot.exe"
if (-not (Test-Path $newExe)) { Fail "the new app is not at $newExe" }
if (Test-Path $oldDirNow) { Fail "the old folder is still there: $oldDirNow" }
if ($oldProc -and -not $oldProc.HasExited) { Fail "the old app is still running" }
$entries = @(Entries)
if ($entries.Count -ne 1) { Fail "expected one DougBot entry in Apps, found $($entries.Count)" }
if ((Get-ItemProperty $entries[0].PSPath).UninstallString -notlike "*$newDir*") { Fail "the one entry is not the new app's" }
if ((Get-ItemProperty $run).DougBot -ne "`"$newExe`" --autostart") { Fail "the login entry is $((Get-ItemProperty $run).DougBot)" }
foreach ($file in @((Join-Path $data "bridge-sentinel.txt"), (Join-Path $agentes "bridge-sentinel.txt"), (Join-Path $data "servers.json"))) {
  if (-not (Test-Path $file)) { Fail "the person's data is gone: $file" }
}
$lnk = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\DougBot.lnk"
if (-not (Test-Path $lnk)) { Fail "no Start menu shortcut" }
$target = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath
if ($target -ne $newExe) { Fail "the shortcut points to $target" }

# The restart (/R): the new app opens by itself and stays up.
$deadline = (Get-Date).AddSeconds(60)
while (-not (Get-Process DougBot -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep 1 }
if (-not (Get-Process DougBot -ErrorAction SilentlyContinue)) { Fail "the new app did not open after the update" }
Start-Sleep 20
$running = @(Get-Process DougBot -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $newExe })
if ($running.Count -eq 0) { Fail "the new app ended within 20 s" }
Write-Host "ok: the new app runs from $newExe, the old install ($oldDirNow) is gone"
Get-Process | Where-Object { $_.Path -like "$newDir*" } | Stop-Process -Force -ErrorAction SilentlyContinue
