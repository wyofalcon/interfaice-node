# INTERFaiCE node — one-shot bootstrap (Windows / PowerShell).
#
# This is the ONLY step that runs before git + Node exist, so it is fetched and
# run straight from a URL. It installs Git and Node LTS via winget if they are
# missing, clones the node client, installs it, writes your join details, sets
# up local inference when this PC has an NVIDIA GPU, and starts the node.
#
#   $env:PVP_NODE_TOKEN='<your-token>'; irm <raw>/join.ps1 | iex
#
# The INTERFaiCE app's Node view hands you this command with your own details
# filled in (join token, owner id, owner ticket, relay), so the node's work
# credits YOUR account. What the node does: it serves the network's Faice
# assistants their scrubbed plan jobs and chat turns. It only ever sees
# de-identified text (names, numbers and addresses were replaced on the user's
# phone before anything left it). Work earns DeFND, the network's work credit;
# it is not cash and there is no cash-out. Ctrl-C stops your node any time.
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

# Owner identity: binds this node's verified work to your INTERFaiCE account so
# credit accrues to you instead of staying record-only. The app's Node view
# one-liner injects these; harmless when empty.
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
Set-EnvVar 'PVP_NODE_DEVICE_LABEL' $env:PVP_NODE_DEVICE_LABEL

# ---- local inference (Ollama) ----------------------------------------------
# An NVIDIA GPU makes this a node that serves the network's PLAN jobs and chat
# turns. The model ladder is the one the fleet measured (2026-08-11 pilot
# bench, 2026-08-19 plan bench): llama3.1 8B q6_K on any card with ~12 GB or
# more (a bigger card adds concurrent slots, not parameters); qwen3 4B on the
# small cards (roughly 5-12 GB); below that the node stays on the CPU-only
# lanes, because a slow planner is worse for the network than no planner. Skip
# with $env:PVP_NODE_NO_OLLAMA='1'; force a model with $env:OLLAMA_MODEL.
function OllamaUp($url) {
  try { Invoke-RestMethod "$url/api/tags" -TimeoutSec 2 | Out-Null; return $true } catch { return $false }
}
function Setup-Ollama {
  if ($env:PVP_NODE_NO_OLLAMA -eq '1') { return }
  $url = if ($env:OLLAMA_URL) { $env:OLLAMA_URL } else { 'http://localhost:11434' }
  $vram = 0
  if (Have 'nvidia-smi') {
    try { $vram = [int]((nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | Select-Object -First 1).Trim()) } catch { $vram = 0 }
  }
  if ($vram -le 0) {
    if (OllamaUp $url) { Say 'Ollama is already running here; using it as-is (set OLLAMA_MODEL to pick the model).'; return }
    Say 'No NVIDIA GPU found: this node runs the CPU-only lanes (no local planner).'
    return
  }
  $model = ''; $parallel = 1
  if     ($vram -ge 22000) { $model = 'llama3.1:8b-instruct-q6_K'; $parallel = 4 }
  elseif ($vram -ge 12000) { $model = 'llama3.1:8b-instruct-q6_K'; $parallel = 2 }
  elseif ($vram -ge 7000)  { $model = 'qwen3:4b'; $parallel = 2 }
  elseif ($vram -ge 4500)  { $model = 'qwen3:4b' }
  if (-not [string]::IsNullOrWhiteSpace($env:OLLAMA_MODEL)) { $model = $env:OLLAMA_MODEL }
  if ([string]::IsNullOrWhiteSpace($model)) {
    Say "GPU memory ($vram MB) is below the planner floor; this node runs the CPU-only lanes."
    return
  }
  if (-not (OllamaUp $url)) {
    if (-not (Have 'ollama')) {
      Say "NVIDIA GPU found ($vram MB) - installing Ollama (local inference)..."
      try {
        winget install -e --id Ollama.Ollama --silent --accept-source-agreements --accept-package-agreements
        Refresh-Path
      } catch { Write-Warning 'Ollama install failed; running the CPU-only lanes.'; return }
    }
    if (-not (OllamaUp $url)) {
      Say "Starting the Ollama service (OLLAMA_NUM_PARALLEL=$parallel)..."
      try {
        [Environment]::SetEnvironmentVariable('OLLAMA_NUM_PARALLEL', "$parallel", 'User')
        $env:OLLAMA_NUM_PARALLEL = "$parallel"
        Start-Process ollama -ArgumentList 'serve' -WindowStyle Hidden
      } catch { }
      foreach ($i in 1..15) { if (OllamaUp $url) { break }; Start-Sleep 1 }
    }
  }
  if (-not (OllamaUp $url)) { Write-Warning 'Ollama not reachable; running the CPU-only lanes.'; return }
  $names = @()
  try { $names = @((Invoke-RestMethod "$url/api/tags").models | ForEach-Object { $_.name }) } catch { }
  if ($names -notcontains $model) {
    Say "Pulling $model (one-time download; this can take a few minutes)..."
    ollama pull $model
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Model pull failed; running the CPU-only lanes.'; return }
  }
  Set-EnvVar 'OLLAMA_MODEL' $model
  Set-EnvVar 'OLLAMA_NUM_PARALLEL' "$parallel"
  Say "Local inference ready: $model ($vram MB GPU, $parallel parallel slot(s))"
  if ($parallel -gt 1) { Write-Host "If Ollama was already running from the tray, restart it once so OLLAMA_NUM_PARALLEL=$parallel takes effect. One slot works fine meanwhile." -ForegroundColor Yellow }
}
Setup-Ollama

Say 'Starting your node - Ctrl-C to stop. It appears on the fleet board within a minute; the network starts handing it work once the operator has approved your account (the app''s Node view says where you stand).'
npm start
