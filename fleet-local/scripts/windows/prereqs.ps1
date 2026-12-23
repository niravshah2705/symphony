#requires -Version 5.1
<#
.SYNOPSIS
  One-time elevated host setup for the fleet-local stack on Windows.

.DESCRIPTION
  Enables WSL2 + VirtualMachinePlatform, installs Docker Desktop and the CLI
  toolchain (Git, Node, kubectl, helm, kind, mkcert, jq, Go, Python) through
  winget, adds the local hostnames to the Windows hosts file, and runs
  `mkcert -install`. Idempotent; safe to re-run. Run from an elevated PowerShell:

    powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\prereqs.ps1

  No credentials are read, generated, or printed here.
#>
[CmdletBinding()]
param(
  [switch]$SkipFeatures,
  [switch]$SkipDocker,
  [switch]$SkipTools,
  [switch]$SkipHosts,
  [switch]$SkipMkcert
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Warn([string]$Message) { Write-Host "!! $Message" -ForegroundColor Yellow }

function Test-IsAdmin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdmin)) {
  Write-Host "This script needs Administrator rights (WSL features, hosts file, mkcert CA)." -ForegroundColor Red
  Write-Host "Open an elevated PowerShell and run:"
  Write-Host "  powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  exit 1
}

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

function Ensure-WingetPackage {
  param(
    [Parameter(Mandatory)][string]$Id,
    [Parameter(Mandatory)][string]$Command,
    [string]$DisplayName = $Id
  )
  if (Get-Command $Command -ErrorAction SilentlyContinue) {
    Write-Host "  $DisplayName already on PATH"
    return
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "winget is required to install $DisplayName (install 'App Installer' from Microsoft Store, or install $DisplayName manually)"
  }
  # Native tools write progress to stderr; with ErrorActionPreference=Stop that
  # would abort the script in Windows PowerShell 5.1.
  $oldEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $listed = (& winget list --id $Id --exact --accept-source-agreements 2>&1 | Out-String)
  } finally {
    $ErrorActionPreference = $oldEap
  }
  if ($listed -match [regex]::Escape($Id)) {
    Write-Host "  $DisplayName already installed (winget)"
    return
  }
  Write-Host "  installing $DisplayName ($Id)"
  $ErrorActionPreference = 'Continue'
  try {
    & winget install --id $Id --exact --source winget `
      --accept-package-agreements --accept-source-agreements --disable-interactivity
    $wingetCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $oldEap
  }
  if ($wingetCode -ne 0) {
    Write-Warn "$DisplayName install returned exit code $wingetCode - verify it manually if setup fails later"
  }
  Refresh-Path
}

# --- 1. WSL2 + Virtual Machine Platform --------------------------------------
$needReboot = $false
if (-not $SkipFeatures) {
  Write-Step '1/5 WSL2 + VirtualMachinePlatform features'
  foreach ($feature in @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')) {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State
    if ($state -eq 'Enabled') {
      Write-Host "  $feature already enabled"
      continue
    }
    Write-Host "  enabling $feature"
    $result = Enable-WindowsOptionalFeature -Online -FeatureName $feature -All -NoRestart
    if ($result.RestartNeeded) { $needReboot = $true }
  }
} else {
  Write-Host '  skipped (SkipFeatures)'
}

# --- 2. toolchain ------------------------------------------------------------
if (-not $SkipTools) {
  Write-Step '2/5 CLI toolchain (winget)'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Warn 'winget not found - install App Installer from the Microsoft Store, then re-run this script'
  } else {
    Ensure-WingetPackage -Id 'Git.Git' -Command 'git' -DisplayName 'Git for Windows'
    Ensure-WingetPackage -Id 'OpenJS.NodeJS.LTS' -Command 'node' -DisplayName 'Node.js LTS'
    Ensure-WingetPackage -Id 'Kubernetes.kubectl' -Command 'kubectl' -DisplayName 'kubectl'
    Ensure-WingetPackage -Id 'Helm.Helm' -Command 'helm' -DisplayName 'helm'
    Ensure-WingetPackage -Id 'Kubernetes.kind' -Command 'kind' -DisplayName 'kind'
    Ensure-WingetPackage -Id 'FiloSottile.mkcert' -Command 'mkcert' -DisplayName 'mkcert'
    Ensure-WingetPackage -Id 'jqlang.jq' -Command 'jq' -DisplayName 'jq'
    Ensure-WingetPackage -Id 'GoLang.Go' -Command 'go' -DisplayName 'Go'
    Ensure-WingetPackage -Id 'Python.Python.3.12' -Command 'python' -DisplayName 'Python 3.12'
  }
} else {
  Write-Host '  skipped (SkipTools)'
}

# --- 3. Docker Desktop -------------------------------------------------------
if (-not $SkipDocker) {
  Write-Step '3/5 Docker Desktop (Linux container engine)'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Warn 'winget not found - install Docker Desktop manually from https://www.docker.com/products/docker-desktop/'
  } else {
    Ensure-WingetPackage -Id 'Docker.DockerDesktop' -Command 'docker' -DisplayName 'Docker Desktop'
  }
  Refresh-Path
  # Docker Desktop creates docker-users; adding the interactive user avoids
  # "access denied" against the named pipe for non-admin sessions.
  try {
    if (Get-LocalGroup -Name 'docker-users' -ErrorAction SilentlyContinue) {
      $me = "$env:USERDOMAIN\$env:USERNAME"
      if (-not (Get-LocalGroupMember -Group 'docker-users' -ErrorAction SilentlyContinue | Where-Object { $_.Name -ieq $me })) {
        Add-LocalGroupMember -Group 'docker-users' -Member $me -ErrorAction Stop
        Write-Host "  added $me to docker-users (sign out/in for it to apply to non-elevated shells)"
      }
    }
  } catch {
    Write-Warn "could not update docker-users group: $($_.Exception.Message)"
  }
} else {
  Write-Host '  skipped (SkipDocker)'
}

# --- 4. hosts file -----------------------------------------------------------
if (-not $SkipHosts) {
  Write-Step '4/5 Windows hosts entries'
  $hostsPath = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
  $groups = @(
    @{ Ip = '127.0.0.1'; Hosts = @('app.fleet.dev', 'kagent.fleet.dev') },
    @{ Ip = '127.0.0.1'; Hosts = @('flexprice.local', 'api.flexprice.local', 'temporal.flexprice.local') },
    @{ Ip = '127.0.0.1'; Hosts = @('platform.archagentix.com', 'www.archagentix.com', 'secrets.archagentix.com', 'admin.archagentix.com') },
    @{ Ip = '127.0.0.1'; Hosts = @('fleet.archagentix.com') }
  )
  $raw = ''
  if (Test-Path -LiteralPath $hostsPath) {
    $raw = Get-Content -LiteralPath $hostsPath -Raw
    if ($null -eq $raw) { $raw = '' }
  }
  $clean = (($raw -split '?
') | ForEach-Object { ($_ -replace '#.*', '') }) -join "`n"
  foreach ($group in $groups) {
    $missing = @($group.Hosts | Where-Object { $clean -notmatch "(^|\s)$([regex]::Escape($_))(\s|$)" })
    if ($missing.Count -eq 0) {
      Write-Host "  already mapped: $($group.Hosts -join ' ')"
      continue
    }
    $line = "$($group.Ip) $($missing -join ' ')"
    # The hosts file is intermittently held by the DNS Client service (and by
    # whatever scans each write), which makes Add-Content throw IOException under
    # $ErrorActionPreference = 'Stop' and abort the whole script: the later groups
    # and the mkcert CA step never run. Open with FileShare.Read, retry briefly,
    # then report and continue so one busy line cannot strand the rest.
    $written = $false
    for ($attempt = 1; $attempt -le 6 -and -not $written; $attempt++) {
      try {
        $fs = [System.IO.File]::Open($hostsPath, 'Append', 'Write', 'Read')
        try {
          $sw = New-Object System.IO.StreamWriter($fs, [System.Text.Encoding]::ASCII)
          $sw.WriteLine($line)
          $sw.Flush()
          $sw.Dispose()
        } finally { $fs.Dispose() }
        $written = $true
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }
    if ($written) {
      $clean = $clean + "`n$line"
      Write-Host "  added: $line"
    } else {
      Write-Warn "hosts file stayed locked; add this line manually as Administrator:"
      Write-Warn "  $line"
    }
  }
} else {
  Write-Host '  skipped (SkipHosts)'
}

# --- 5. mkcert local CA ------------------------------------------------------
Refresh-Path
if (-not $SkipMkcert) {
  Write-Step '5/5 mkcert local CA'
  if (Get-Command mkcert -ErrorAction SilentlyContinue) {
    & mkcert -install
    if ($LASTEXITCODE -eq 0) {
      Write-Host '  mkcert local CA trusted'
    } else {
      Write-Warn "mkcert -install returned $LASTEXITCODE - open a new elevated terminal and run 'mkcert -install'"
    }
  } else {
    Write-Warn "mkcert is not on PATH yet - open a new elevated terminal and run 'mkcert -install'"
  }
} else {
  Write-Host '  skipped (SkipMkcert)'
}

if (-not $needReboot) {
  if (Get-Command wsl -ErrorAction SilentlyContinue) {
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & wsl.exe --status *> $null
      $wslCode = $LASTEXITCODE
      if ($wslCode -ne 0) {
        Write-Host '  WSL is not installed yet - registering the WSL runtime'
        & wsl.exe --install --no-distribution
      }
    } catch {
      Write-Warn "WSL runtime setup skipped: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $oldEap
    }
  }
}

Write-Host ''
if ($needReboot) {
  Write-Host 'Windows features were enabled - REBOOT is required before Docker Desktop / WSL2 will work.' -ForegroundColor Yellow
  Write-Host 'After rebooting: start Docker Desktop, wait for the engine to turn green, then run:'
  Write-Host '  powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\setup-env.ps1'
} else {
  Write-Host 'Host prerequisites are in place. Start Docker Desktop, wait for it to report "Engine running", then run:'
  Write-Host '  powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\setup-env.ps1'
}
