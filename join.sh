#!/usr/bin/env bash
# INTERFaiCE node — friends-demo one-shot bootstrap (macOS / Linux).
#
# This is the ONLY step that runs before git + Node exist, so it is fetched and
# run straight from a URL. It installs git and Node 18+ if they are missing, then
# clones the node client, installs it, sets your join token, and starts it.
#
#   curl -fsSL <raw>/join.sh | PVP_NODE_TOKEN=<your-token> bash
#
# Friends demo only: synthetic AI-vs-AI compute, minting OFF, the DeFND credit is
# a valueless testnet number. Nothing pays out. Ctrl-C stops your node any time.
set -euo pipefail

REPO_URL="https://github.com/wyofalcon/interfaice-node"
DIR="$(basename "${REPO_URL%.git}")"
TOKEN="${PVP_NODE_TOKEN:-}"

say()  { printf '\033[1;36m== %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m%s\033[0m\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

node_ok() {
  have node || return 1
  local maj
  maj="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${maj:-0}" -ge 18 ] 2>/dev/null
}

install_brew() {
  have brew && return 0
  say "Installing Homebrew (one-time, used to install git + Node)..."
  NONINTERACTIVE=1 /bin/bash -c \
    "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  if   [ -x /opt/homebrew/bin/brew ]; then eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [ -x /usr/local/bin/brew ];   then eval "$(/usr/local/bin/brew shellenv)"
  fi
}

ensure_node_fnm() {
  node_ok && return 0
  if ! have fnm; then
    say "Installing fnm (a Node version manager; no sudo needed)..."
    curl -fsSL https://fnm.vercel.app/install | bash -s -- --skip-shell
  fi
  export PATH="$HOME/.local/share/fnm:$HOME/.fnm:$PATH"
  have fnm || die "Could not install fnm. Install Node 18+ from https://nodejs.org and re-run."
  eval "$(fnm env)"
  say "Installing Node 22 (LTS) via fnm..."
  fnm install 22 && fnm use 22
}

case "$(uname -s)" in
  Darwin)
    if ! have git || ! node_ok; then
      install_brew
      have git || { say "Installing git...";  brew install git;  }
      node_ok  || { say "Installing Node..."; brew install node; }
    fi
    ;;
  Linux)
    if ! have git; then
      say "Installing git..."
      if   have apt-get; then sudo apt-get update -y && sudo apt-get install -y git
      elif have dnf;     then sudo dnf install -y git
      elif have pacman;  then sudo pacman -Sy --noconfirm git
      elif have zypper;  then sudo zypper install -y git
      else die "No supported package manager found. Install git from https://git-scm.com and re-run."
      fi
    fi
    ensure_node_fnm
    ;;
  *)
    die "Unsupported OS. Use the manual quickstart on the Join page."
    ;;
esac

node_ok  || die "Node 18+ is still unavailable. Install from https://nodejs.org and re-run."
have git || die "git is still unavailable. Install from https://git-scm.com and re-run."
say "git $(git --version | awk '{print $3}')  •  node $(node -v)"

if [ -d "$DIR/.git" ]; then
  say "Updating existing $DIR ..."
  git -C "$DIR" pull --ff-only || warn "pull failed; using the existing checkout"
else
  say "Cloning $REPO_URL ..."
  git clone --depth 1 "$REPO_URL" "$DIR"
fi
cd "$DIR"

say "Installing dependencies (npm install)..."
npm install --no-audit --no-fund

[ -f .env ] || cp .env.example .env

# Token: env var > existing .env value > interactive prompt from the terminal.
if [ -z "$TOKEN" ]; then
  TOKEN="$(grep -E '^PVP_NODE_TOKEN=' .env | head -1 | cut -d= -f2- || true)"
fi
if [ -z "$TOKEN" ] && [ -r /dev/tty ]; then
  printf 'Paste your join token: ' > /dev/tty
  read -r TOKEN < /dev/tty || true
fi
if [ -z "$TOKEN" ]; then
  warn "No join token set. Edit .env, set PVP_NODE_TOKEN, then run:  npm start"
  exit 0
fi

# Upsert a KEY=VALUE into .env (portable, no sed -i). Empty value = skip.
upsert_env() {
  local key="$1" val="$2" tmp
  [ -z "$val" ] && return 0
  if grep -q "^${key}=" .env; then
    tmp="$(mktemp)"
    sed "s|^${key}=.*|${key}=${val}|" .env > "$tmp" && mv "$tmp" .env
  else
    printf '\n%s=%s\n' "$key" "$val" >> .env
  fi
}

upsert_env PVP_NODE_TOKEN "$TOKEN"
# Owner identity (optional but recommended): binds this node's verified work to
# your INTERFaiCE account so credit accrues to you instead of staying record-only.
# The app's "run a native node" one-liner injects these; harmless when empty.
upsert_env PVP_NODE_OWNER "${PVP_NODE_OWNER:-}"
upsert_env PVP_NODE_OWNER_TICKET "${PVP_NODE_OWNER_TICKET:-}"
# Relay endpoint: the app injects the live public relay so a restart keeps
# pointing at it; empty falls back to the client's baked-in default.
upsert_env PVP_NODE_SERVER "${PVP_NODE_SERVER:-}"

# ---- optional GPU inference (Ollama) ----------------------------------------
# An NVIDIA GPU turns this node into a real inference worker (chat serving
# needs a live model; scripted mode still earns self-play). On GPU machines
# this installs Ollama and pulls a VRAM-sized model automatically; skip the
# whole block with PVP_NODE_NO_OLLAMA=1.
setup_ollama() {
  [ "${PVP_NODE_NO_OLLAMA:-0}" = "1" ] && return 0
  local url="${OLLAMA_URL:-http://localhost:11434}"
  if ! curl -fsS --max-time 2 "$url/api/tags" >/dev/null 2>&1; then
    have nvidia-smi || return 0   # no NVIDIA GPU: stay scripted
    if ! have ollama; then
      say "NVIDIA GPU found — installing Ollama (local inference)..."
      curl -fsSL https://ollama.com/install.sh | sh || { warn "Ollama install failed; running scripted."; return 0; }
    fi
    if ! curl -fsS --max-time 2 "$url/api/tags" >/dev/null 2>&1; then
      say "Starting the Ollama service..."
      (setsid nohup ollama serve >/dev/null 2>&1 &) || true
      for _ in $(seq 1 15); do
        curl -fsS --max-time 2 "$url/api/tags" >/dev/null 2>&1 && break
        sleep 1
      done
    fi
  fi
  curl -fsS --max-time 2 "$url/api/tags" >/dev/null 2>&1 || { warn "Ollama not reachable; running scripted."; return 0; }
  # Model by VRAM: >=16 GB runs the same 14B the founder anchor node serves.
  local model="gemma3:1b" vram=0
  if have nvidia-smi; then
    vram="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -1 | tr -d ' ' || echo 0)"
    [ "${vram:-0}" -ge 16000 ] 2>/dev/null && model="qwen2.5:14b-instruct-q4_K_M"
  fi
  model="${OLLAMA_MODEL:-$model}"
  if ! curl -fsS "$url/api/tags" 2>/dev/null | grep -q "$model"; then
    say "Pulling $model (one-time download; this can take a few minutes)..."
    ollama pull "$model" || { warn "Model pull failed; running scripted."; return 0; }
  fi
  upsert_env OLLAMA_MODEL "$model"
  say "Local inference ready: $model"
}
setup_ollama

say "Starting your node — Ctrl-C to stop. You'll appear on the fleet board shortly."
exec npm start
