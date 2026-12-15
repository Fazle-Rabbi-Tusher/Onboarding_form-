# IC Technology client portal: Windows quick start.
#
# Run from the repository folder in PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts\quickstart.ps1
#
# Checks Node.js 22 or later and Docker Desktop, installs the locked dependencies, starts the
# local Supabase stack, rebuilds the local database with synthetic data and starts the portal.
# Everything stays on this machine. It stops at the first step that fails.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Telemetry stays off for every tool this script starts.
$env:DO_NOT_TRACK = '1'
$env:SUPABASE_TELEMETRY_DISABLED = '1'

$PortalUrl = 'https://localhost:8443'
$MailUrl = 'http://127.0.0.1:54324'

function Stop-WithMessage([string] $Message) {
    Write-Host ''
    Write-Host $Message -ForegroundColor Red
    Write-Host ''
    exit 1
}

function Invoke-Step([string] $Title, [string[]] $NpmArgs) {
    Write-Host ''
    Write-Host "==> $Title" -ForegroundColor Cyan
    & npm @NpmArgs
    if ($LASTEXITCODE -ne 0) {
        Stop-WithMessage "Step failed: npm $($NpmArgs -join ' ') (exit code $LASTEXITCODE). Fix the problem above and run this script again."
    }
}

# Run from the repository root whatever folder the script was started from.
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $RepoRoot
if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'package.json'))) {
    Stop-WithMessage 'package.json was not found. Run this script from the portal repository.'
}

# --- Node.js 22 or later -----------------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $node) {
    Stop-WithMessage 'Node.js was not found. Install Node.js 22 LTS or later from https://nodejs.org and open a new PowerShell window.'
}
$nodeVersion = (& node --version).Trim()
if ($nodeVersion -notmatch '^v(\d+)\.') {
    Stop-WithMessage "Could not read the Node.js version ($nodeVersion)."
}
if ([int] $Matches[1] -lt 22) {
    Stop-WithMessage "Node.js $nodeVersion is too old. Install Node.js 22 LTS or later."
}
Write-Host "Node.js $nodeVersion found."

if ($null -eq (Get-Command npm -ErrorAction SilentlyContinue)) {
    Stop-WithMessage 'npm was not found. Reinstall Node.js with npm included.'
}

# --- Docker Desktop running --------------------------------------------------------------
if ($null -eq (Get-Command docker -ErrorAction SilentlyContinue)) {
    Stop-WithMessage 'Docker was not found. Install Docker Desktop and start it before running this script.'
}
# Windows PowerShell turns redirected native error output into an exception under 'Stop'.
$dockerRunning = $false
try {
    & docker info --format '{{.ServerVersion}}' *> $null
    $dockerRunning = ($LASTEXITCODE -eq 0)
} catch {
    $dockerRunning = $false
}
if (-not $dockerRunning) {
    Stop-WithMessage 'Docker Desktop is not running. Start Docker Desktop, wait until it says it is running, then try again.'
}
Write-Host 'Docker Desktop is running.'

# --- Install, start, reset ---------------------------------------------------------------
Invoke-Step 'Installing the locked dependencies (npm ci)' @('ci')
Invoke-Step 'Starting the local Supabase stack' @('run', 'local:start')
Invoke-Step 'Rebuilding the local database with synthetic data' @('run', 'db:reset:local')

Write-Host ''
Write-Host 'Local portal is ready to start.' -ForegroundColor Green
Write-Host "  Portal:        $PortalUrl   (self-signed certificate: accept the browser warning once)"
Write-Host "  Mail catcher:  $MailUrl   (sign-in codes and helpdesk emails arrive here)"
Write-Host '  Sign in as:    anyone@acacia.example, or anyone@ictechnology.com.au for the admin screens'
Write-Host ''
Write-Host 'Starting the portal. Press Ctrl+C to stop it.'

# The development server runs until stopped; its exit code is passed back to the caller.
& npm run dev
if ($LASTEXITCODE -ne 0) {
    Stop-WithMessage "The portal stopped with exit code $LASTEXITCODE."
}
