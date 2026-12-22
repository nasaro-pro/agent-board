# Removes agent-board's taskbar app from this PC (the folder with the code stays).
#
#   powershell -ExecutionPolicy Bypass -File uninstall.ps1
#
#   - stops the taskbar app and the local server
#   - removes the "AgentBoard" and "AgentBoard-Watch" scheduled tasks and the Start menu shortcut
#   - puts the Claude Code status line commands it wrapped back as they were
#   - deletes %LOCALAPPDATA%\AgentBoard (the built app, its WebView2 data, window size)
# A taskbar pin stays until you unpin it (right-click > Unpin from taskbar).
# This file is ASCII-only on purpose (Windows PowerShell 5.1 misreads UTF-8 without BOM).
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$out = Join-Path $env:LOCALAPPDATA 'AgentBoard'

Unregister-ScheduledTask -TaskName 'AgentBoard-Watch' -Confirm:$false -ErrorAction SilentlyContinue   # first: it would start the app again
Get-Process AgentBoard -ErrorAction SilentlyContinue | Stop-Process -Force
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$root*server.mjs*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Unregister-ScheduledTask -TaskName 'AgentBoard' -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Board.lnk') -ErrorAction SilentlyContinue
& node --no-warnings (Join-Path $root 'lib\statusline.mjs') --unwrap
# WebView2's helper processes can hold the data folder for a few seconds after the app quits: retry
for ($i = 0; $i -lt 20 -and (Test-Path $out); $i++) {
  Start-Sleep -Milliseconds 500
  Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
}
if (Test-Path $out) { Write-Host "Could not delete $out (still in use). Delete it after signing out and in again." }
Write-Host 'agent-board removed. Unpin the taskbar button if it is still there.'
