# agent-board installer for Windows 10/11 (safe to run again).
#
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-NoPin] [-Port 47393]
#
# Needs Node.js 22.5+ on PATH. Uses what Windows already has: the WebView2 Runtime (built into
# Windows 11; Windows 10 may need it from Microsoft) and .NET Framework 4.6.2+.
#   1. builds the taskbar app into %LOCALAPPDATA%\AgentBoard (tray\build.ps1)
#   2. registers the "AgentBoard" scheduled task: starts it at logon (it starts the local server)
#      and "AgentBoard-Watch": every 5 minutes, starts it again if it is gone or hangs (not after Quit)
#   3. adds a Start menu shortcut "Agent Board"
#   4. starts it now, keeps its tray icon always visible, and tries to pin it to the taskbar
#      (Windows has no official way for a program to pin itself: if it does not stick, right-click
#      the AgentBoard button on the taskbar > Pin to taskbar)
# This file is ASCII-only on purpose (Windows PowerShell 5.1 misreads UTF-8 without BOM).
param([switch]$NoPin, [int]$Port = 47393)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }

# ---------- 0. requirements ----------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 22.5 or newer is needed: https://nodejs.org' }
$nv = [version]((& node --version).Trim().TrimStart('v'))
if ($nv -lt [version]'22.5.0') { throw "Node.js 22.5 or newer is needed (found $nv)" }
$wv = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
if (-not ((Test-Path "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\$wv") -or (Test-Path "HKCU:\Software\Microsoft\EdgeUpdate\Clients\$wv"))) {
  Write-Warning 'WebView2 Runtime not found. Install it: https://developer.microsoft.com/microsoft-edge/webview2/'
}

# ---------- 1. build ----------
Step 'build the taskbar app'
& (Join-Path $root 'tray\build.ps1') -Root $root -Port $Port
$exe = Join-Path $env:LOCALAPPDATA 'AgentBoard\AgentBoard.exe'

# ---------- 2. start at logon ----------
Step 'scheduled task AgentBoard (at logon)'
$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute $exe -Argument '--background'
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$pr = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'AgentBoard' -Description 'agent-board: what every AI agent is doing, in the taskbar' -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Settings $set -Principal $pr -Force | Out-Null

Step 'scheduled task AgentBoard-Watch (every 5 minutes)'
$watch = New-ScheduledTaskAction -Execute $exe -Argument '--watch'
$every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
$wset = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'AgentBoard-Watch' -Description 'agent-board: starts the taskbar app again when it is gone or hangs' -Action $watch -Trigger $every -Settings $wset -Principal $pr -Force | Out-Null

# ---------- 3. Start menu ----------
Step 'Start menu shortcut'
$ws = New-Object -ComObject WScript.Shell
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Board.lnk'
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = $exe; $s.WorkingDirectory = Split-Path $exe; $s.IconLocation = "$exe,0"; $s.Description = 'AI agents at a glance'
$s.Save()

# ---------- 4. start, tray icon, taskbar pin ----------
Step 'start'
Start-ScheduledTask -TaskName 'AgentBoard'
for ($i = 0; $i -lt 20 -and -not (Get-Process AgentBoard -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
Start-Sleep -Seconds 3

# Windows 11 puts new tray icons under the ^ arrow; show this one next to the clock.
$promoted = $false
foreach ($k in @(Get-ChildItem 'HKCU:\Control Panel\NotifyIconSettings' -ErrorAction SilentlyContinue)) {
  if ((Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue).ExecutablePath -eq $exe) { Set-ItemProperty $k.PSPath -Name IsPromoted -Value 1 -Type DWord; $promoted = $true }
}
if (-not $promoted) { Write-Host '    tray icon: if it hides under ^, drag it next to the clock (or Settings > Personalization > Taskbar > Other system tray icons).' }

function Test-Pinned {
  $dir = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
  foreach ($f in @(Get-ChildItem $dir -Filter *.lnk -ErrorAction SilentlyContinue)) { if ($ws.CreateShortcut($f.FullName).TargetPath -eq $exe) { return $true } }
  return $false
}
if (-not $NoPin -and -not (Test-Pinned)) {
  Step 'pin to the taskbar (unofficial; Windows may refuse)'
  # Borrow Explorer's own "Pin to taskbar" command for one call, then remove it again.
  $handler = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\CommandStore\shell\Windows.taskbarpin' -ErrorAction SilentlyContinue).ExplorerCommandHandler
  if ($handler) {
    $key = 'HKCU:\Software\Classes\*\shell\{:}'
    try {
      New-Item -Path $key -Force | Out-Null
      New-ItemProperty -Path $key -Name ExplorerCommandHandler -Value $handler -Force | Out-Null
      $sh = New-Object -ComObject Shell.Application
      $sh.Namespace((Split-Path $lnk)).ParseName((Split-Path $lnk -Leaf)).InvokeVerb('{:}')
      Start-Sleep -Seconds 2
    } catch { } finally { Remove-Item -LiteralPath 'HKCU:\Software\Classes\*\shell\{:}' -Recurse -Force -ErrorAction SilentlyContinue }
  }
  if (Test-Pinned) { Write-Host '    pinned.' } else { Write-Host '    Windows did not allow it: right-click the AgentBoard button on the taskbar > Pin to taskbar.' }
}
Write-Host "Done. Click the tray icon or the taskbar button. Board: http://127.0.0.1:$Port  Logs: $root (logs) and $env:LOCALAPPDATA\AgentBoard\tray.log"
