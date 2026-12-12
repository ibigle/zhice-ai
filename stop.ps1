# career-ops -- stop the web app started by .\start.ps1
# Usage:
#   .\stop.ps1              stop the app (uses .run/web.pid, falls back to the port)
#   .\stop.ps1 -Port 4000   stop whatever listens on a custom port
#   .\stop.ps1 -Force       do not prompt

param(
  [int]$Port = 0,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $MyInvocation.MyCommand.Path
$WebDir  = Join-Path $Root 'web'
$RunDir  = Join-Path $Root '.run'
$PidFile = Join-Path $RunDir 'web.pid'
$EnvFile = Join-Path $WebDir '.env'

function Get-ConfiguredPort {
  if (Test-Path $EnvFile) {
    foreach ($line in Get-Content $EnvFile) {
      if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') { return [int]$Matches[1] }
    }
  }
  return 3000
}

if ($Port -le 0) { $Port = Get-ConfiguredPort }

$targets = @()

# 1) PID file written by start.ps1
if (Test-Path $PidFile) {
  $raw = (Get-Content $PidFile -Raw).Trim()
  if ($raw -match '^\d+$') {
    $p = Get-Process -Id ([int]$raw) -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -match 'node') { $targets += [int]$raw }
  }
}

# 2) fallback: whatever is listening on the port
if (-not $targets) {
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object {
      $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($_.OwningProcess)" -ErrorAction SilentlyContinue
      if ($proc -and $proc.CommandLine -match 'server\.mjs') { $targets += [int]$_.OwningProcess }
    }
}

$targets = $targets | Select-Object -Unique

if (-not $targets) {
  Write-Host "[OK] Not running on port $Port -- nothing to stop."
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  exit 0
}

foreach ($id in $targets) {
  Write-Host "Stopping PID $id ..."
  if ($Force) {
    Stop-Process -Id $id -Force
  } else {
    Stop-Process -Id $id
  }
}

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  $alive = @($targets | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
  if (-not $alive) { break }
  Start-Sleep -Milliseconds 300
}

$alive = @($targets | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
if ($alive) {
  Write-Host "[WARN] PID(s) still alive after graceful stop: $($alive -join ', '). Retrying with -Force..."
  foreach ($id in $alive) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

Remove-Item $PidFile -ErrorAction SilentlyContinue

if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
  Write-Host "[WARN] Port $Port is still listening -- another process may own it." -ForegroundColor Yellow
  exit 1
}

Write-Host "[OK] career-ops web app stopped (port $Port free)." -ForegroundColor Green
