# INTERFaiCE node — friends-demo one-shot bootstrap (Windows / PowerShell).
#
# This is the ONLY step that runs before git + Node exist, so it is fetched and
# run straight from a URL. It installs Git and Node LTS via winget if they are
# missing, then clones the node client, installs it, sets your join token, and
# starts it.
#
#   $env:PVP_NODE_TOKEN='<your-token>'; irm <raw>/join.ps1 | iex
#
# Friends demo only: synthetic AI-vs-AI compute, minting OFF, the DeFND credit is
# a valueless testnet number. Nothing pays out. Ctrl-C stops your node any time.
$ErrorActionPreference = 'Stop'

$RepoUrl = 'https://github.com/wyofalcon/interfaice-node'
$Dir = [IO.Path]::GetFileNameWithoutExtension(($RepoUrl -replace '\.git$', ''))

function Have($cmd) { [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }

function NodeOk {
  if (-not (Have 'node')) { return $false }
  try { [int](node -p 'process.versions.node.split(".")[0]') -ge 18 } catch { return $false }
}

function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
              [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Say($msg) { Write-Host "== $msg" -ForegroundColor Cyan }

if ((-not (Have 'git')) -or (-not (NodeOk))) {
  if (-not (Have 'winget')) {
    throw "winget was not found. Update 'App Installer' from the Microsoft Store, or install Node 18+ (https://nodejs.org) and Git (https://git-scm.com) manually, then re-run."
  }
}

if (-not (Have 'git')) {
  Say 'Installing Git...'
  winget install -e --id Git.Git --silent --accept-source-agreements --accept-package-agreements
  Refresh-Path
}
if (-not (NodeOk)) {
  Say 'Installing Node.js LTS...'
  winget install -e --id OpenJS.NodeJS.LTS --silent --accept-source-agreements --accept-package-agreements
  Refresh-Path
}

if (-not (Have 'git')) { throw "git is still unavailable. Open a NEW PowerShell window and re-run, or install from https://git-scm.com." }
if (-not (NodeOk))     { throw "Node 18+ is still unavailable. Open a NEW PowerShell window and re-run, or install from https://nodejs.org." }
Say ("git " + ((git --version) -replace 'git version ', '') + "  -  node " + (node -v))

if (Test-Path "$Dir/.git") {
  Say "Updating existing $Dir ..."
  git -C $Dir pull --ff-only
} else {
  Say "Cloning $RepoUrl ..."
  git clone --depth 1 $RepoUrl $Dir
}
Set-Location $Dir

Say 'Installing dependencies (npm install)...'
npm install --no-audit --no-fund

if (-not (Test-Path '.env')) { Copy-Item '.env.example' '.env' }

# Token: env var > existing .env value > interactive prompt.
$token = $env:PVP_NODE_TOKEN
$lines = Get-Content '.env'
if ([string]::IsNullOrWhiteSpace($token)) {
  $existing = ($lines | Where-Object { $_ -match '^PVP_NODE_TOKEN=' } | Select-Object -First 1) -replace '^PVP_NODE_TOKEN=', ''
  if (-not [string]::IsNullOrWhiteSpace($existing)) { $token = $existing }
}
if ([string]::IsNullOrWhiteSpace($token)) { $token = Read-Host 'Paste your join token' }
if ([string]::IsNullOrWhiteSpace($token)) {
  Write-Warning 'No join token set. Edit .env, set PVP_NODE_TOKEN, then run:  npm start'
  return
}

if ($lines -match '^PVP_NODE_TOKEN=') {
  $lines = $lines -replace '^PVP_NODE_TOKEN=.*', "PVP_NODE_TOKEN=$token"
} else {
  $lines += "PVP_NODE_TOKEN=$token"
}
Set-Content '.env' $lines

# Owner identity (optional but recommended): binds this node's verified work to
# your INTERFaiCE account so credit accrues to you instead of staying record-only.
# The app's "run a native node" one-liner injects these; harmless when empty.
function Set-EnvVar($key, $val) {
  if ([string]::IsNullOrWhiteSpace($val)) { return }
  $ls = Get-Content '.env'
  if ($ls -match "^$key=") { $ls = $ls -replace "^$key=.*", "$key=$val" } else { $ls += "$key=$val" }
  Set-Content '.env' $ls
}
Set-EnvVar 'PVP_NODE_OWNER' $env:PVP_NODE_OWNER
Set-EnvVar 'PVP_NODE_OWNER_TICKET' $env:PVP_NODE_OWNER_TICKET
# Relay endpoint: the app injects the live public relay so a restart keeps
# pointing at it; empty falls back to the client's baked-in default.
Set-EnvVar 'PVP_NODE_SERVER' $env:PVP_NODE_SERVER

Say "Starting your node - Ctrl-C to stop. You'll appear on the fleet board shortly."
npm start
