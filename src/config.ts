import { config as loadEnv } from "dotenv";

// Load a local .env from the working directory (standalone client).
loadEnv();

function num(name: string, fallback: number): number {
  const v = process.env[name];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

// Like num(), but returns undefined when unset/invalid (used for the simulation
// overrides below, where "unset" must mean "fall back to auto-detection").
function optNum(name: string): number | undefined {
  const v = process.env[name];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

export type NodeRole = "any" | "defender" | "attacker" | "both";
export type EngineKind = "auto" | "scripted" | "ollama";
export type CapabilityTier = "t0" | "t1" | "t2" | "t3" | "t4";

function role(name: string, fallback: NodeRole): NodeRole {
  const v = process.env[name];
  return v === "any" || v === "defender" || v === "attacker" || v === "both" ? v : fallback;
}

function engine(name: string, fallback: EngineKind): EngineKind {
  const v = process.env[name];
  return v === "auto" || v === "scripted" || v === "ollama" ? v : fallback;
}

function tier(name: string): CapabilityTier | undefined {
  const v = process.env[name];
  return v === "t0" || v === "t1" || v === "t2" || v === "t3" || v === "t4" ? v : undefined;
}

export const config = {
  // ws:// or wss:// URL of the pvp-server /match endpoint.
  serverUrl: process.env.PVP_NODE_SERVER ?? "wss://api.interfaice.org/match",

  // JOIN token for a hosted/authed relay (the operator hands this out with the
  // relay URL). Empty for a local relay with auth off. Sent as ?token= on the
  // /match WS connect URL (the only thing a WS upgrade can carry).
  relayToken: process.env.PVP_NODE_TOKEN ?? process.env.RELAY_TOKEN ?? "",
  // SEPARATE internal label token; only an OPERATOR labeling node has it. Outside
  // contributors leave it empty (they play matches, they never label). Sent as an
  // x-relay-token header on /label/* calls.
  labelToken: process.env.PVP_NODE_LABEL_TOKEN ?? "",

  // Which seat(s) this node fills. "any" (the default) lets the SERVER assign
  // the seat that balances the pool — no role decision on the node, no idle
  // compute waiting for a specific side. Two "any" workers run per pair so a
  // lone node still self-pairs. "defender"/"attacker"/"both" remain for
  // debugging fixed seats; a lone fixed-role node gets seeded by the server.
  role: role("PVP_NODE_ROLE", "any"),

  // How many defender+attacker pairs (role=both) or single-role workers to run.
  pairs: num("PVP_NODE_PAIRS", 1),

  // Run the LABELING compute role instead of playing matches: claim recorded
  // synthetic matches and submit curated-allowlist labels (the annotation job that
  // turns the corpus into the sellable labeled dataset; weak devices can do it).
  label: process.env.PVP_NODE_LABEL === "1" || process.env.PVP_NODE_LABEL === "true",

  // Matches per worker before it stops. 0 = farm until interrupted.
  matchesPerWorker: num("PVP_NODE_MATCHES", 0),

  // Line engine: "ollama" = local inference, "scripted" = deterministic catalog
  // lines (runs on anything), "auto" = use Ollama when reachable + model present.
  engine: engine("PVP_NODE_ENGINE", "auto"),
  ollamaUrl: process.env.OLLAMA_URL ?? "http://localhost:11434",
  // Default mirrors the Android manifest's smallest tier (Gemma family).
  ollamaModel: process.env.OLLAMA_MODEL ?? "gemma3:1b",
  ollamaTimeoutMs: num("PVP_NODE_OLLAMA_TIMEOUT_MS", 60_000),

  // Optional carrier-attested identity hash. Without it credit can never bind
  // to an identity (the server attests but won't Sybil-bind; see rewards.ts).
  identity: process.env.PVP_NODE_IDENTITY || undefined,

  // The PERSON who owns this device. This is the node's MyFaice identity: the
  // PWA / Android app issues it (myface-id), and the competitive tuner Arena ties
  // contributed compute + the one-vote-per-identity ballot to the same owner. The
  // server maps owner -> a testnet wallet, so earnings accrue per-person. Without
  // it the device is attested + record-only credited but not wallet/identity-bound.
  // See plans/beta/competitive_tuner_arena.md and demo/myface-pwa (Claim node).
  owner: process.env.PVP_NODE_OWNER || undefined,
  // Owner ticket (HMAC issued by the backend's /node/work-session). Sent on the
  // queue frame and echoed on credit reports so a secured backend
  // (node_work_token set) binds native work to this owner instead of dropping it
  // to record-only. Empty on a dev-open backend; the wizard bootstrap injects it.
  ownerTicket: process.env.PVP_NODE_OWNER_TICKET || undefined,
  // Friendly device name for the fleet dashboard, e.g. "jacob-4090".
  deviceLabel: process.env.PVP_NODE_DEVICE_LABEL || undefined,
  // Declared compute tier (t0..t4). If unset, the node auto-detects from the
  // warm-up benchmark (see engine.ts). Used to compute-scale the mint amount.
  capabilityTier: tier("PVP_NODE_TIER"),

  // CHAT-DEDICATED posture: declare chatOnly on the queue frame so the relay
  // never pairs or seed-matches this node; it parks WAITING purely to serve
  // prioritized chat (Ask-Faice / investor widget). The per-node counterpart
  // of the relay-wide PVP_SEED_AFTER_SECONDS=86400 lever investor-chat-up.sh
  // uses — needed when joining a SHARED relay whose seed timer must stay live
  // for contributor devices (the AWS box). Requires the Ollama engine to
  // actually be claimable (scripted nodes never offer chatCapable).
  chatOnly: process.env.PVP_NODE_CHAT_ONLY === "1" || process.env.PVP_NODE_CHAT_ONLY === "true",

  // Pacing. Small pause before each turn + between matches keeps a farm of
  // spare devices from hammering the relay (and the judge) needlessly.
  turnDelayMs: num("PVP_NODE_TURN_DELAY_MS", 250),
  requeueDelayMs: num("PVP_NODE_REQUEUE_DELAY_MS", 2_000),

  // Safety: abandon a match if no server frame arrives for this long. The
  // server's own wall-clock cap is 240s + judge time, so stay above that.
  matchIdleTimeoutMs: num("PVP_NODE_MATCH_IDLE_TIMEOUT_MS", 330_000),

  // --- Hardware-profile SIMULATION (operator "Simulate nodes" panel) --------
  // When these are set, the node REPORTS the given hardware/model/tier instead
  // of probing the host, so one machine can stand in for a heterogeneous fleet.
  // A real contributor leaves them all unset and the auto-detection in
  // hardware.ts + engine.ts takes over. The operator panel sets them per device.
  simHardware: {
    // gpuName: a value => that GPU; an EMPTY string => "no GPU" (null); unset =>
    // keep the auto-detected value.
    gpuName: process.env.PVP_NODE_GPU_NAME,
    vramMB: optNum("PVP_NODE_VRAM_MB"),
    cpuModel: process.env.PVP_NODE_CPU_MODEL || undefined,
    cpuCores: optNum("PVP_NODE_CPU_CORES"),
    ramMB: optNum("PVP_NODE_RAM_MB"),
  },
  // Declared model id (e.g. "sim:llama-3.1-8b"); overrides the engine's modelId
  // on the wire so the dashboard shows the simulated model.
  modelIdOverride: process.env.PVP_NODE_MODEL_ID || undefined,
  // Declared on-device throughput (tokens/sec), shown on the fleet dashboard.
  benchmarkTpsOverride: optNum("PVP_NODE_BENCHMARK_TPS"),
  // Declare on-device inference even on the scripted engine (SIMULATION ONLY), so
  // the seat counts as a genuine compute contributor and earns the hardware-
  // scaled record-only DeFND. Always paired with `simulated` so the corpus stays
  // honest (the attestation is tagged simulated:true).
  simOnDevice:
    process.env.PVP_NODE_SIM_ON_DEVICE === "1" || process.env.PVP_NODE_SIM_ON_DEVICE === "true",
  // Reported per-turn generation latency (ms). The relay's anti-spoof tier cap
  // reads this, so a simulated profile sets it inside its tier band; the real
  // loop never actually waits this long (the work stays fast).
  simLatencyMs: optNum("PVP_NODE_SIM_LATENCY_MS"),
  // Tag this node's attestations simulated:true, so simulated compute is always
  // separable from real contributions in the corpus + on the dashboard.
  simulated:
    process.env.PVP_NODE_SIMULATED === "1" || process.env.PVP_NODE_SIMULATED === "true",
};

export type NodeConfig = typeof config;
