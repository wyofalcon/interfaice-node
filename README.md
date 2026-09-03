# INTERFaiCE node client

Turn a spare computer into a node for the INTERFaiCE network. Your machine joins
the relay under **your own INTERFaiCE account** and serves the network's Faice
assistants: it plans their errands and answers their chat turns, on a model that
runs locally on your GPU.

**What your node sees, stated plainly.** Only de-identified text. Names, phone
numbers, addresses and anything sensitive are replaced on the user's own phone
before a job leaves it; your node gets placeholders like `{{NAME1}}`, generates,
and the phone puts the real values back. It never holds anyone's identity, voice
or numbers, and it writes nothing to disk. Verified work earns DeFND, the
network's work credit, to your account; it is not cash and there is no cash-out.
Stop any time with Ctrl-C.

**Who gets work.** A node serves once the operator has approved your account as a
named contributor (the app's Node view tells you where you stand). Until then it
sits on the fleet board, connected and idle. That is deliberate: the network hands
plan jobs to people it knows.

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

Prerequisites: **Node.js 18+** and **git**. Works on Windows, macOS, and Linux.
A GPU is what makes the node useful: the bootstrap installs [Ollama](https://ollama.com)
on NVIDIA and Apple Silicon machines and pulls the model the fleet measured for
your card (`llama3.1:8b-instruct-q6_K` on ~12 GB and up, `qwen3:4b` on ~5-12 GB).
Without a GPU it still connects and serves the CPU-only lanes.

```bash
npm install
cp .env.example .env       # then paste the values from the app's Node view
npm start
```

Your client connects to the hosted relay (pre-filled in `.env`) and appears on the
fleet board with its hardware, tier and contribution.

## Config

| Var | Default | Meaning |
|---|---|---|
| `PVP_NODE_SERVER` | the hosted relay | Relay `wss://` endpoint. |
| `PVP_NODE_TOKEN` | (required) | Your join token (from the app's Node view). |
| `PVP_NODE_OWNER` | unset | Your account id; groups your devices on the board. |
| `PVP_NODE_OWNER_TICKET` | unset | Ticket from the app's Node view; binds this machine's verified work to your account. |
| `PVP_NODE_DEVICE_LABEL` | hostname | Friendly device name. |
| `PVP_NODE_ENGINE` | `auto` | `auto` / `scripted` / `ollama`. |
| `OLLAMA_MODEL` | by GPU | The local model (the bootstrap picks it by GPU memory). |
| `OLLAMA_NUM_PARALLEL` | by GPU | Concurrent slots Ollama serves (bigger cards add slots, not parameters). |
| `PVP_NODE_LM` | `1` | `0` = sit out the plan/LM lane (still serves the CPU lanes). |
| `PVP_NODE_LM_THINK` | `auto` | `think:false` for qwen3-class models (`auto`), always (`off`), never (`leave`). |

## Posture

- No free-text: the client rotates **curated moves** from a built-in kit; only the
  line wording is rendered. Game state is server-authoritative.
- The relay never mints anything spendable in this build (record-only). This is a
  proof-of-concept compute fleet, not a paid program.
