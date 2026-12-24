#requires -Version 5.1
<#
.SYNOPSIS
  Windows wrapper around fleet-local/scripts/windows/setup-env.sh.

.DESCRIPTION
  Verifies Docker Desktop (Linux containers) is running, installs repo npm
  dependencies, bootstraps deploy/flexprice/.env once (and stops the compose
  stack so port 18080 is free for the kind install), then runs the full
  fleet-local setup in Git Bash. Any arguments are forwarded to setup-env.sh
  (--list, --from N, --step N, --dry-run).

  Credentials stay in environment variables inherited by the bash process
  (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OPENROUTER_API_KEY, ...); nothing
  secret is written or printed here.
#>
[CmdletBinding()]
param(
  [switch]$SkipNpmInstall,
  [switch]$SkipBootstrap,
  [switch]$CheckOnly,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$SetupArgs
)

$ErrorActionPreference = 'Stop'
$FleetRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Warn([string]$Message) { Write-Host "!! $Message" -ForegroundColor Yellow }
function Die([string]$Message) { Write-Host "xx $Message" -ForegroundColor Red; exit 1 }

# PATH is snapshotted when the shell starts, so tools installed earlier in this
# session (Docker Desktop, Git) stay invisible until a new window opens.
function Refresh-Path {
  $env:Path = @(
    [Environment]::GetEnvironmentVariable('Path', 'Machine'),
    [Environment]::GetEnvironmentVariable('Path', 'User'),
    $env:Path) -join ';'
}

function Find-GitBash {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Git\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  $cmd = Get-Command bash -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Test-DockerReady {
  try {
    $null = & docker info --format '{{.OSType}}' 2>$null
    if ($LASTEXITCODE -ne 0) { return $false }
    $osType = (& docker info --format '{{.OSType}}' 2>$null | Out-String).Trim()
    return ($osType -eq 'linux')
  } catch {
    return $false
  }
}

Refresh-Path
$bash = Find-GitBash
if (-not $bash) {
  Die 'Git Bash not found - run prereqs.ps1 elevated first (installs Git for Windows).'
}

if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules'))) {
  $SkipNpmInstall = $false
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Die 'docker not found - run fleet-local\scripts\windows\prereqs.ps1 from an elevated PowerShell first.'
}

if (-not (Test-DockerReady)) {
  Write-Step 'Starting Docker Desktop and waiting for the Linux engine'
  # Machine-wide install vs the per-user installer's location.
  $dockerExe = @(
    (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\Docker Desktop.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($dockerExe) {
    Start-Process -FilePath $dockerExe | Out-Null
  } else {
    Write-Warn 'Docker Desktop executable not found in either install location - start Docker manually.'
    $dockerExe = ''
  }
  $ready = $false
  for ($i = 0; $i -lt 90; $i++) {
    if (Test-DockerReady) { $ready = $true; break }
    Start-Sleep -Seconds 2
  }
  if (-not $ready) {
    $osType = ''
    try { $osType = (& docker info --format '{{.OSType}}' 2>$null | Out-String).Trim() } catch {}
    if ($osType -and $osType -ne 'linux') {
      Die "Docker is in '$osType' container mode - switch Docker Desktop to Linux containers and re-run."
    }
    Die 'Docker Desktop Linux engine did not become ready in 180s. Make sure WSL2 is enabled (prereqs.ps1 + reboot) and Docker Desktop shows "Engine running".'
  }
}

# Hosts entries are added by prereqs.ps1 (the setup scripts also try, but a
# non-elevated shell cannot edit the Windows hosts file).
$hostsPath = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$hostsText = if (Test-Path -LiteralPath $hostsPath) { (Get-Content -LiteralPath $hostsPath -Raw) -replace '#.*', '' } else { '' }
$requiredHosts = @(
  'app.fleet.dev', 'kagent.fleet.dev',
  'flexprice.local', 'api.flexprice.local', 'temporal.flexprice.local',
  'platform.archagentix.com', 'www.archagentix.com', 'secrets.archagentix.com', 'admin.archagentix.com',
  'fleet.archagentix.com'
)
$missingHosts = @($requiredHosts | Where-Object { $hostsText -notmatch "(?m)(^|\s)$([regex]::Escape($_))(\s|$)" })
if ($missingHosts.Count -gt 0) {
  Write-Warn "Hosts file is missing: $($missingHosts -join ', ')"
  Write-Warn 'Run prereqs.ps1 from an elevated PowerShell (it only adds missing entries on re-run), then re-run this script.'
  if (-not $CheckOnly) { exit 1 }
}

if ($CheckOnly) {
  Write-Host 'Docker (Linux) + Git Bash + hosts look ready.'
  exit 0
}

if (-not $SkipNpmInstall) {
  Write-Step 'npm install (repo root)'
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $RepoRoot
  try {
    & npm install --no-audit --no-fund
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $oldEap
  }
  if ($code -ne 0) { Die "npm install failed (exit $code)" }
}

$envFile = Join-Path $RepoRoot 'deploy\flexprice\.env'
if (-not $SkipBootstrap -and -not (Test-Path -LiteralPath $envFile)) {
  Write-Step 'billing:flexprice:bootstrap (generates deploy\flexprice\.env, builds image)'
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $RepoRoot
  try {
    & npm run billing:flexprice:bootstrap
    $bootCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($bootCode -ne 0 -and -not (Test-Path -LiteralPath $envFile)) {
    $ErrorActionPreference = $oldEap
    Die 'Flexprice bootstrap failed before writing deploy\flexprice\.env - see output above.'
  }
  if ($bootCode -ne 0) {
    Write-Warn 'Bootstrap verification reported failures, but deploy\flexprice\.env exists - continuing with the kind install.'
  }
  Write-Step 'stopping the compose stack (keeps .env + image; frees port 18080 for the kind install)'
  Push-Location $RepoRoot
  try { & npm run billing:flexprice:down 2>$null | Out-Null } catch {} finally { Pop-Location }
  $ErrorActionPreference = $oldEap
}

$fleetUnix = ($FleetRoot -replace '\\', '/')
$argLine = ''
if ($SetupArgs) {
  $quoted = foreach ($a in $SetupArgs) {
    if ($a -match '^[A-Za-z0-9._/-]+$') { $a } else { "'" + ($a -replace "'", "'\''") + "'" }
  }
  $argLine = $quoted -join ' '
}

Write-Step 'fleet-local setup-env.sh'
$env:FLEET_LOCAL_DIR = $fleetUnix
$ErrorActionPreference = 'Continue'
& $bash -lc "cd `"`$FLEET_LOCAL_DIR`" && bash scripts/windows/setup-env.sh $argLine"
$code = $LASTEXITCODE
if ($code -ne 0) {
  Write-Host ''
  Write-Host "setup-env.sh exited with $code. Resume from the failed step:"
  Write-Host "  powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" --from <step>"
  exit $code
}

Write-Host ''
Write-Host 'fleet-local is up. Open https://app.fleet.dev (OAuth), https://kagent.fleet.dev,'
Write-Host 'https://platform.archagentix.com, and https://fleet.archagentix.com.'
