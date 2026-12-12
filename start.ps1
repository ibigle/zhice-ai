# career-ops -- start the web app in the background
# Usage:
#   .\start.ps1                 start on port 3000 (from web/.env PORT if set)
#   .\start.ps1 -Port 4000      start on a custom port
#   .\start.ps1 -Status         show whether the app is running
#   .\start.ps1 -NoBrowser      do not open the browser after start

param(
  [int]$Port = 0,
  [switch]$Status,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $MyInvocation.MyCommand.Path
$WebDir  = Join-Path $Root 'web'
$RunDir  = Join-Path $Root '.run'
$LogDir  = Join-Path $Root 'logs'
$PidFile = Join-Path $RunDir 'web.pid'
$OutLog  = Join-Path $LogDir 'web.out.log'
$ErrLog  = Join-Path $LogDir 'web.err.log'
$EnvFile = Join-Path $WebDir '.env'

function Get-ConfiguredPort {
  if (Test-Path $EnvFile) {
    foreach ($line in Get-Content $EnvFile) {
      if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') { return [int]$Matches[1] }
    }
  }
  return 3000
}

function Test-Listening([int]$p) {
  $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
  if ($conn) { return $true }
  return $false
}

function Get-TrackedPid {
  if (-not (Test-Path $PidFile)) { return $null }
  $raw = (Get-Content $PidFile -Raw).Trim()
  if (-not ($raw -match '^\d+$')) { return $null }
  $p = Get-Process -Id ([int]$raw) -ErrorAction SilentlyContinue
  if (-not $p) { return $null }
  return [int]$raw
}

$explicitPort = $Port -gt 0
if (-not $explicitPort) { $Port = Get-ConfiguredPort }

if ($Status) {
  $tracked = Get-TrackedPid
  $listening = Test-Listening $Port
  if ($tracked) { Write-Host "PID : $tracked" } else { Write-Host "PID : (none)" }
  if ($listening) {
    Write-Host "HTTP: http://localhost:$Port  [RUNNING]"
  } else {
    Write-Host "HTTP: http://localhost:$Port  [STOPPED]"
  }
  if (Test-Path $ErrLog) {
    Write-Host "ERR : $ErrLog"
  }
  exit 0
}

# --- preflight ---------------------------------------------------------------

if (-not (Test-Path (Join-Path $WebDir 'server.mjs'))) {
  Write-Host "[ERROR] web/server.mjs not found under $Root" -ForegroundColor Red
  exit 1
}
if (-not (Test-Path (Join-Path $WebDir 'node_modules'))) {
  Write-Host "[INFO] Installing web dependencies (first run)..."
  Push-Location $WebDir
  try { npm install --no-audit --no-fund } finally { Pop-Location }
  if (-not (Test-Path (Join-Path $WebDir 'node_modules'))) {
    Write-Host "[ERROR] npm install failed in web/" -ForegroundColor Red
    exit 1
  }
}
if (-not (Test-Path $EnvFile)) {
  Write-Host "[INFO] web/.env missing -- creating from .env.example with a random SESSION_SECRET"
  Copy-Item (Join-Path $WebDir '.env.example') $EnvFile
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = [BitConverter]::ToString($bytes).Replace('-', '').ToLower()
  $content = Get-Content $EnvFile -Raw
  $content = $content.Replace('change-this-to-a-random-string-in-production', $secret)
  Set-Content -Path $EnvFile -Value $content -Encoding utf8
}

if (-not (Test-Path $RunDir)) { New-Item -ItemType Directory -Path $RunDir | Out-Null }
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }

# --- already running? --------------------------------------------------------

$tracked = Get-TrackedPid
if ($tracked) {
  Write-Host "[OK] Already running (PID $tracked) -> http://localhost:$Port"
  if (-not $NoBrowser) { Start-Process "http://localhost:$Port" }
  exit 0
}
if (Test-Listening $Port) {
  Write-Host "[ERROR] Port $Port is already in use by another process." -ForegroundColor Red
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object {
      $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($_.OwningProcess)" -ErrorAction SilentlyContinue
      if ($owner) { Write-Host ("   PID {0}: {1}" -f $owner.ProcessId, $owner.CommandLine) }
    }
  Write-Host "Stop it, or run: .\start.ps1 -Port 3001"
  exit 1
}

# --- start -------------------------------------------------------------------

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host "[ERROR] node not found in PATH. Install Node.js 20+ first." -ForegroundColor Red
  exit 1
}

if ($explicitPort) { $env:PORT = "$Port" }
$proc = Start-Process -FilePath $node `
  -ArgumentList '--env-file=.env', 'server.mjs' `
  -WorkingDirectory $WebDir `
  -RedirectStandardOutput $OutLog `
  -RedirectStandardError $ErrLog `
  -WindowStyle Hidden `
  -PassThru

Set-Content -Path $PidFile -Value $proc.Id -Encoding ascii

$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 400
  if ($proc.HasExited) { break }
  if (Test-Listening $Port) { break }
}

if ($proc.HasExited -or -not (Test-Listening $Port)) {
  Write-Host "[ERROR] Server did not come up on port $Port." -ForegroundColor Red
  if (Test-Path $ErrLog) { Write-Host "--- stderr ---"; Get-Content $ErrLog -Tail 40 }
  if (Test-Path $OutLog) { Write-Host "--- stdout ---"; Get-Content $OutLog -Tail 40 }
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  exit 1
}

Write-Host "[OK] career-ops web app started" -ForegroundColor Green
Write-Host "     PID : $($proc.Id)"
Write-Host "     URL : http://localhost:$Port"
Write-Host "     Log : $OutLog"
if (-not $NoBrowser) { Start-Process "http://localhost:$Port" }
