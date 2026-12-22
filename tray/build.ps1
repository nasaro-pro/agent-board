# Builds AgentBoard.exe into %LOCALAPPDATA%\AgentBoard (install.ps1 runs this).
#   - WebView2 SDK DLLs from NuGet, once, checked against a pinned SHA-256
#   - the app icon (drawn here, no image files)
#   - csc.exe of the .NET Framework that ships with Windows (C# 5)
#   - config.json: where agent-board lives, its port, and node
# This file is ASCII-only on purpose (Windows PowerShell 5.1 misreads UTF-8 without BOM).
param(
  [string]$Root = (Split-Path -Parent $PSScriptRoot),
  [int]$Port = 47393
)
$ErrorActionPreference = 'Stop'
$out = Join-Path $env:LOCALAPPDATA 'AgentBoard'
New-Item -ItemType Directory -Force $out | Out-Null

# ---------- 1. WebView2 SDK ----------
$ver = '1.0.4370.26'
$sha = '1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4'
$sdk = Join-Path $out "sdk\$ver"
$need = 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'
if (@($need | Where-Object { -not (Test-Path (Join-Path $sdk $_)) }).Count) {
  New-Item -ItemType Directory -Force $sdk | Out-Null
  $pkg = Join-Path $sdk 'webview2.nupkg'
  Write-Host "Downloading WebView2 SDK $ver from nuget.org"
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$ver/microsoft.web.webview2.$ver.nupkg" -OutFile $pkg
  if ((Get-FileHash $pkg -Algorithm SHA256).Hash.ToLower() -ne $sha) { Remove-Item $pkg; throw 'WebView2 package hash mismatch: not using it' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($pkg)
  try {
    foreach ($e in $zip.Entries) {
      if ($e.FullName -in 'lib/net462/Microsoft.Web.WebView2.Core.dll', 'lib/net462/Microsoft.Web.WebView2.WinForms.dll', 'runtimes/win-x64/native/WebView2Loader.dll') {
        [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $sdk $e.Name), $true)
      }
    }
  } finally { $zip.Dispose() }
  Remove-Item $pkg
}

# ---------- 2. icon: a blue-violet rounded square with a white pulse line ----------
Add-Type -AssemblyName System.Drawing
function New-IconPng([int]$s) {
  $bmp = New-Object Drawing.Bitmap $s, $s
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([Drawing.Color]::Transparent)
  $r = New-Object Drawing.RectangleF 0, 0, ($s - 1), ($s - 1)
  $d = $s * 0.46
  $p = New-Object Drawing.Drawing2D.GraphicsPath
  $p.AddArc($r.X, $r.Y, $d, $d, 180, 90); $p.AddArc($r.Right - $d, $r.Y, $d, $d, 270, 90)
  $p.AddArc($r.Right - $d, $r.Bottom - $d, $d, $d, 0, 90); $p.AddArc($r.X, $r.Bottom - $d, $d, $d, 90, 90); $p.CloseFigure()
  $brush = New-Object Drawing.Drawing2D.LinearGradientBrush $r, ([Drawing.Color]::FromArgb(37, 99, 235)), ([Drawing.Color]::FromArgb(124, 58, 237)), 45
  $g.FillPath($brush, $p)
  $u = $s / 32.0
  $pen = New-Object Drawing.Pen ([Drawing.Color]::White), ([single](2.8 * $u))
  $pen.LineJoin = 'Round'; $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  $pts = @((New-Object Drawing.PointF (6 * $u), (17 * $u)), (New-Object Drawing.PointF (11 * $u), (17 * $u)), (New-Object Drawing.PointF (14 * $u), (9 * $u)),
           (New-Object Drawing.PointF (18 * $u), (24 * $u)), (New-Object Drawing.PointF (21 * $u), (15 * $u)), (New-Object Drawing.PointF (26 * $u), (15 * $u)))
  $g.DrawLines($pen, [Drawing.PointF[]]$pts)
  $g.Dispose()
  $ms = New-Object IO.MemoryStream
  $bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return , $ms.ToArray()
}
$sizes = 16, 20, 24, 32, 40, 48, 64, 256
$pngs = @($sizes | ForEach-Object { , (New-IconPng $_) })
$ico = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $ico
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]; $len = $pngs[$i].Length
  $w.Write([byte]($s % 256)); $w.Write([byte]($s % 256)); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$len); $w.Write([uint32]$offset)
  $offset += $len
}
foreach ($b in $pngs) { $w.Write([byte[]]$b) }
$w.Flush()
[IO.File]::WriteAllBytes((Join-Path $out 'app.ico'), $ico.ToArray())

# ---------- 3. compile ----------
$csc = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw ".NET Framework compiler not found: $csc" }
$exe = Join-Path $out 'AgentBoard.exe'
# AgentBoard-Watch would start the old app in the middle of the build and lock the file: off until it is built
$watch = Get-ScheduledTask -TaskName 'AgentBoard-Watch' -ErrorAction SilentlyContinue | Where-Object { $_.State -ne 'Disabled' }
if ($watch) { $watch | Disable-ScheduledTask | Out-Null }
try {
$running = @(Get-Process AgentBoard -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
$running | Stop-Process -Force
$running | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20 -and (Test-Path $exe); $i++) {
  # the file stays locked for a moment after the process ends
  try { [IO.File]::Open($exe, 'Open', 'ReadWrite', 'None').Close(); break } catch { Start-Sleep -Milliseconds 500 }
}
$args = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
  "/out:$exe", "/win32icon:$(Join-Path $out 'app.ico')", "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')",
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
  "/r:$(Join-Path $sdk 'Microsoft.Web.WebView2.Core.dll')", "/r:$(Join-Path $sdk 'Microsoft.Web.WebView2.WinForms.dll')",
  (Join-Path $PSScriptRoot 'AgentBoard.cs'))
& $csc @args
if ($LASTEXITCODE -ne 0) { throw "compile failed ($LASTEXITCODE)" }
foreach ($f in $need) { Copy-Item (Join-Path $sdk $f) $out -Force }
} finally { if ($watch) { Enable-ScheduledTask -TaskName 'AgentBoard-Watch' | Out-Null } }

# ---------- 4. config ----------
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'node' }
$cfg = [ordered]@{ root = (Resolve-Path $Root).Path; port = $Port; node = $node } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $out 'config.json'), $cfg, (New-Object Text.UTF8Encoding $false))
Write-Host "Built $exe"

# ---------- 5. start it again (only when it was running) ----------
# Through the scheduled task, so it does not belong to whatever started this build (an AI session's
# shell: closing that session would take the board down with it). A first install starts it in install.ps1.
if ($running.Count -gt 0) {
  try { Start-ScheduledTask -TaskName 'AgentBoard' -ErrorAction Stop; Write-Host 'Started again by the scheduled task AgentBoard' }
  catch { Write-Warning "Not started again: scheduled task AgentBoard missing or disabled ($($_.Exception.Message)). Start it from the Start menu." }
}
