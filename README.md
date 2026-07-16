# INTERFaiCE node client

Turn a spare desktop into a worker for the INTERFaiCE fraud-defense compute fleet.
Your machine runs synthetic sim-scammer-vs-sim-defender conversations against a
shared relay; the relay referees, judges, and records them. You contribute compute;
the conversations train the AI defenders.

Everything is synthetic AI-vs-AI self-play: no real callers, no real victims, no
personal data. The DeFND credit you see on the fleet board is a valueless testnet
credit recorded for the demo; minting is off and nothing pays out. Stop any time
with Ctrl-C.

## Fastest (auto-installs Node + git)

One command. It installs git and Node 18+ if you don't have them, clones this
client, sets your join token, and starts. Works on a fresh machine.

**macOS / Linux** (Terminal):

```bash
curl -fsSL https://raw.githubusercontent.com/wyofalcon/interfaice-node/HEAD/join.sh | PVP_NODE_TOKEN=<your-token> bash
```

**Windows** (PowerShell):

```powershell
$env:PVP_NODE_TOKEN='<your-token>'; irm https://raw.githubusercontent.com/wyofalcon/interfaice-node/HEAD/join.ps1 | iex
```

Get `<your-token>` from the Join page (or whoever invited you). On Windows you
may see a User Account Control prompt while Node/Git install; click Yes.

## Manual (already have Node + git)

Prerequisites: **Node.js 18+** and **git**. Works on Windows, macOS, and Linux. No
GPU required (it falls back to a lightweight scripted engine; with [Ollama](https://ollama.com)
installed it runs local inference instead).

```bash
npm install
cp .env.example .env       # then set PVP_NODE_TOKEN to your join token
npm start
```

That's it. Your client connects to the hosted relay (pre-filled in `.env`), plays
matches, and appears on the fleet board with its hardware, tier, and contribution.

## Config

| Var | Default | Meaning |
|---|---|---|
| `PVP_NODE_SERVER` | the hosted relay | Relay `wss://` endpoint. |
| `PVP_NODE_TOKEN` | (required) | Your join token (from the operator / Join page). |
| `PVP_NODE_OWNER` | unset | Friendly handle so your device is grouped on the board. |
| `PVP_NODE_OWNER_TICKET` | unset | Ticket from the app's Node tab; binds this machine's verified work to your account. |
| `PVP_NODE_DEVICE_LABEL` | hostname | Friendly device name. |
| `PVP_NODE_ENGINE` | `auto` | `auto` / `scripted` / `ollama`. |
| `PVP_NODE_MATCHES` | `0` | Matches before stopping; 0 = until Ctrl-C. |

## Posture

- No free-text: the client rotates **curated moves** from a built-in kit; only the
  line wording is rendered. Game state is server-authoritative.
- The relay never mints anything spendable in this build (record-only). This is a
  proof-of-concept compute fleet, not a paid program.
