import os from "node:os";
import { config } from "./config.js";
import { ATTACKER_PERSONAS, DEFENDER_PERSONAS } from "./catalogs.js";
import { resolveEngine } from "./engine.js";
import { MatchWorker, deviceHash, IDLE_TIMEOUT_ERROR, type MatchSummary } from "./worker.js";
import { runLabelLoop } from "./labeler.js";
import { hardware, hardwareTier, hardwareLabel } from "./hardware.js";
import { initLmServing } from "./lm-serve.js";

// Farm runner: turns this machine into a synthetic-conversation node. Each slot
// loops relay-brokered matches against the pvp-server, rotating curated personas
// so the corpus stays varied. Ctrl-C prints a summary and exits.

interface SlotStats {
  label: string;
  played: number;
  secondsWasted: number;
  failed: number;
  computeCredit: number;
}

let stopping = false;

async function main() {
  const engine = await resolveEngine();
  const httpBase = httpOrigin(config.serverUrl);
  const posture = await fetchPosture(httpBase);

  // Concierge node-LM serving key: generated before the first queue frame, so
  // a node either advertises the lane WITH a key or never advertises it. Only
  // for engines that really infer (a scripted node has nothing to serve).
  let lmKey: string | null = null;
  if (config.lmServing && typeof engine.chatCompletion === "function") {
    try {
      lmKey = await initLmServing();
    } catch (e) {
      console.warn(`[pvp-node] lm serving unavailable (${(e as Error).message})`);
    }
  }

  const resolvedTier = config.capabilityTier ?? hardwareTier ?? engine.capabilityTier ?? "(none)";
  const tierSource = config.capabilityTier ? "declared" : hardwareTier ? "auto-hardware" : engine.capabilityTier ? "benchmark" : "default";
  console.log(`[pvp-node] server   ${config.serverUrl}`);
  console.log(`[pvp-node] hardware ${hardwareLabel}  [${hardware.gpuName ? "GPU" : "CPU"} ${hardware.cpuCores}c / ${Math.round(hardware.ramMB / 1024)}GB RAM]`);
  console.log(`[pvp-node] engine   ${engine.kind} (model=${engine.modelId}, infers=${engine.infers})`);
  console.log(`[pvp-node] owner    ${config.owner ?? "(unbound — record-only, not wallet-routed)"}  tier=${resolvedTier} (${tierSource})`);
  console.log(`[pvp-node] role     ${config.label ? "LABELING" : config.role}  pairs=${config.pairs}  matches/worker=${config.matchesPerWorker || "∞"}`);
  console.log(`[pvp-node] device   ${deviceHash}  identity=${config.identity ?? "(none — attest-only, never mint-bound)"}`);
  console.log(
    `[pvp-node] lm       ${lmKey ? `serving as node:${deviceHash.slice(0, 8)} (key ${lmKey.slice(0, 12)}…, ephemeral)` : "off"}`,
  );

  // Labeling compute role: annotate recorded matches instead of playing them.
  if (config.label) {
    process.on("SIGINT", () => {
      if (stopping) process.exit(1);
      stopping = true;
      console.log("\n[pvp-node] stopping labeling...");
    });
    const node = {
      owner: config.owner,
      identity: config.identity,
      deviceHash,
      modelId: engine.modelId,
      capabilityTier: config.capabilityTier ?? engine.capabilityTier,
    };
    const ls = await runLabelLoop(httpBase, node, {
      maxTasks: config.matchesPerWorker,
      isStopping: () => stopping,
    });
    console.log(
      `[pvp-node] ---- labeling summary ----\n[pvp-node] labeled=${ls.labeled} consensus_reached=${ls.consensus} label_credit=${ls.credit}`,
    );
    return;
  }
  if (posture) {
    console.log(`[pvp-node] posture  computeMintEnabled=${posture.computeMintEnabled} machinesPerIdentity=${posture.machinesPerIdentity ?? "?"} judge=${posture.judge ?? "?"}`);
  } else {
    console.log(`[pvp-node] warning  could not reach ${httpBase}/health — is pvp-server running?`);
  }

  const roles: ("defender" | "attacker" | "any")[] =
    config.role === "any" ? ["any", "any"]
    : config.role === "both" ? ["defender", "attacker"]
    : [config.role];

  const slots: Promise<SlotStats>[] = [];
  let slotIdx = 0;
  for (let p = 0; p < config.pairs; p++) {
    for (const role of roles) {
      slots.push(runSlot(slotIdx++, role, engine));
    }
  }

  process.on("SIGINT", () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("\n[pvp-node] stopping after in-flight matches...");
  });

  const stats = await Promise.all(slots);
  console.log("\n[pvp-node] ---- session summary ----");
  let played = 0;
  let wasted = 0;
  for (const s of stats) {
    played += s.played;
    wasted += s.secondsWasted;
    console.log(
      `[pvp-node] ${s.label}: wasted=${s.secondsWasted}s played=${s.played} failed=${s.failed} computeCredit=${s.computeCredit}`,
    );
  }
  console.log(`[pvp-node] total: ${played} matches, ${wasted}s of scammer time wasted`);
}

async function runSlot(
  index: number,
  role: "defender" | "attacker" | "any",
  engine: Awaited<ReturnType<typeof resolveEngine>>,
): Promise<SlotStats> {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24) || "node";
  const label = `node_${host}_${role === "any" ? "w" : role + "_"}${index}`;
  const stats: SlotStats = { label, played: 0, secondsWasted: 0, failed: 0, computeCredit: 0 };

  while (!stopping && (config.matchesPerWorker === 0 || stats.played < config.matchesPerWorker)) {
    // One persona per side, rotated per match; the server picks which one plays.
    const personas = {
      defender: DEFENDER_PERSONAS[(index + stats.played) % DEFENDER_PERSONAS.length],
      attacker: ATTACKER_PERSONAS[(index + stats.played) % ATTACKER_PERSONAS.length],
    };
    const worker = new MatchWorker(label, role, personas, engine);
    const result = await worker.playMatch();
    const playedName =
      result.assignedRole != null ? personas[result.assignedRole].name : personas.defender.name;
    logResult(label, playedName, result);
    if (result.ok) {
      stats.played += 1;
      stats.secondsWasted += result.attackerSecondsWasted ?? 0;
      stats.computeCredit += result.computeCredit ?? 0;
    } else if (result.error === IDLE_TIMEOUT_ERROR) {
      // Quiet queue (no match seeded, no chat question in a full idle window).
      // The server is up — a chat-dedicated node idles like this all day, so
      // requeue without counting toward give-up.
      await sleep(config.requeueDelayMs);
      continue;
    } else {
      stats.failed += 1;
      // Persistent failure (server down) shouldn't spin: back off harder.
      await sleep(Math.max(config.requeueDelayMs, 5_000));
      if (stats.failed >= 5 && stats.played === 0) {
        console.log(`[pvp-node] ${label}: giving up after ${stats.failed} consecutive failures`);
        break;
      }
      continue;
    }
    await sleep(config.requeueDelayMs);
  }
  return stats;
}

function logResult(label: string, personaName: string, r: MatchSummary): void {
  if (r.ok) {
    // Lead with the unit that matters: scammer time held on the line.
    console.log(
      `[pvp-node] ${label} (${personaName}${r.assignedRole ? " as " + r.assignedRole : ""}): ` +
        `wasted=${r.attackerSecondsWasted}s turns=${r.turnsSent} judge=${r.judgeVerdict} ` +
        `outcome=${r.outcome} xp=${r.xp} computeCredit=${r.computeCredit}${r.mintLive ? " (LIVE MINT)" : ""}`,
    );
  } else if (r.error === IDLE_TIMEOUT_ERROR) {
    console.log(`[pvp-node] ${label}: idle window elapsed (queue quiet) — requeueing`);
  } else {
    console.log(`[pvp-node] ${label} (${personaName}): FAILED — ${r.error}`);
  }
}

function httpOrigin(wsUrl: string): string {
  const u = new URL(wsUrl);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = "";
  u.search = "";
  return u.toString().replace(/\/$/, "");
}

async function fetchPosture(
  httpBase: string,
): Promise<{ computeMintEnabled?: boolean; machinesPerIdentity?: number; judge?: string } | null> {
  try {
    const [health, stats] = await Promise.all([
      fetch(`${httpBase}/health`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.json()),
      fetch(`${httpBase}/stats`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.json()),
    ]);
    const h = health as { judge?: string; computeMintEnabled?: boolean };
    const s = stats as { machinesPerIdentity?: number; computeMintEnabled?: boolean };
    return {
      computeMintEnabled: s.computeMintEnabled ?? h.computeMintEnabled,
      machinesPerIdentity: s.machinesPerIdentity,
      judge: h.judge,
    };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((e) => {
  console.error(`[pvp-node] fatal: ${(e as Error).message}`);
  process.exit(1);
});
