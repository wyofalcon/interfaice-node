import { createHash } from "node:crypto";
import os from "node:os";
import WebSocket from "ws";
import { config } from "./config.js";
import type { LineEngine } from "./engine.js";
import type { PersonaSpec } from "./catalogs.js";
import { hardware, hardwareTier, hardwareLabel } from "./hardware.js";

// One worker = one seat in one relay-brokered match at a time. A connection to
// the pvp-server /match WS lives exactly one match (the server never re-queues
// a matched connection), so the farm loop opens a fresh socket per match.
//
// The worker NEVER generates free-form strategy: it rotates through its curated
// persona kit (same selection the seed agent uses) and only the line RENDERING
// goes through the engine. Game state stays server-authoritative.

export interface MatchSummary {
  ok: boolean;
  outcome?: string;
  assignedRole?: "defender" | "attacker";
  youWon?: boolean;
  durationSeconds?: number;
  attackerSecondsWasted?: number;
  judgeVerdict?: string;
  xp?: number;
  ratingDelta?: number;
  computeCredit?: number;
  mintLive?: boolean;
  turnsSent: number;
  error?: string;
}

interface ServerFrame {
  type: string;
  [k: string]: unknown;
}

// Stable per-machine id. PVP_NODE_DEVICE_HASH overrides it (lets one physical
// machine stand in for several distinct fleet devices during local validation).
export const deviceHash =
  process.env.PVP_NODE_DEVICE_HASH ||
  `node_${createHash("sha256")
    .update(`${os.hostname()}|${os.platform()}|${os.arch()}`)
    .digest("hex")
    .slice(0, 32)}`;

export class MatchWorker {
  // The seat actually played. Known up-front for fixed-role workers; for
  // role="any" it arrives in the server's match_found assignment.
  private assignedRole: "defender" | "attacker" | null;

  constructor(
    readonly label: string,
    private readonly role: "defender" | "attacker" | "any",
    private readonly personas: { defender: PersonaSpec; attacker: PersonaSpec },
    private readonly engine: LineEngine,
    private readonly rating: number = 1000,
  ) {
    this.assignedRole = role === "any" ? null : role;
  }

  private get activePersona(): PersonaSpec {
    return this.personas[this.assignedRole ?? "defender"];
  }

  playMatch(): Promise<MatchSummary> {
    return new Promise((resolve) => {
      // Attach the join token to the connect URL so a gated relay accepts us; a
      // WS upgrade can only carry it as a query param. No-op when unset (local).
      let connectUrl = config.serverUrl;
      if (config.relayToken) {
        connectUrl +=
          (connectUrl.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(config.relayToken);
      }
      const ws = new WebSocket(connectUrl);
      let turnsSent = 0;
      let settled = false;
      let idleTimer: NodeJS.Timeout | null = null;

      const finish = (summary: MatchSummary) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve(summary);
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => finish({ ok: false, turnsSent, error: "idle timeout waiting for server" }),
          config.matchIdleTimeoutMs,
        );
      };

      ws.on("open", () => {
        resetIdle();
        ws.send(
          JSON.stringify({
            type: "queue",
            role: this.role,
            faiceId: this.label.slice(0, 80),
            rating: this.rating,
            identity: config.identity,
            deviceHash,
            // Owner (person) -> one of the 3 testnet wallets, set server-side.
            owner: config.owner,
            // Auto-detected device name (e.g. "NVIDIA GeForce RTX 4090 24GB").
            deviceLabel: config.deviceLabel ?? hardwareLabel,
            // Tier precedence: explicit PVP_NODE_TIER > auto-detected hardware >
            // the warm-up tokens/sec benchmark. So a fresh install just works.
            capabilityTier: config.capabilityTier ?? hardwareTier ?? this.engine.capabilityTier,
            benchmarkTokensPerSec: config.benchmarkTpsOverride ?? this.engine.benchmarkTokensPerSec,
            // The detected hardware itself (with any simulation overrides applied),
            // recorded for the dashboard + audit.
            hardware: {
              gpuName: hardware.gpuName,
              vramMB: hardware.vramMB,
              cpuModel: hardware.cpuModel,
              cpuCores: hardware.cpuCores,
              ramMB: hardware.ramMB,
            },
            // A simulated node DECLARES on-device inference (PVP_NODE_SIM_ON_DEVICE)
            // even on the scripted engine, so it earns the hardware-scaled record-
            // only credit; the attestation is tagged simulated so it stays honest.
            canInferOnDevice: config.simOnDevice || this.engine.infers,
            simulated: config.simulated,
            modelId: config.modelIdOverride ?? this.engine.modelId,
            // The server assigns the seat; send a persona for each side.
            personas: this.personas,
          }),
        );
      });

      ws.on("message", (raw) => {
        resetIdle();
        let frame: ServerFrame;
        try {
          frame = JSON.parse(raw.toString()) as ServerFrame;
        } catch {
          return;
        }
        switch (frame.type) {
          case "match_found": {
            // The server's seat assignment for this match.
            if (frame.role === "defender" || frame.role === "attacker") {
              this.assignedRole = frame.role;
            }
            break;
          }
          case "your_turn": {
            void this.takeTurn(ws, frame).then((sent) => {
              if (sent) turnsSent += 1;
            });
            break;
          }
          case "match_result": {
            const judge = frame.judge as { verdict?: string } | undefined;
            const reward = frame.reward as
              | { xp?: number; ratingDelta?: number; computeCredit?: number; mintLive?: boolean }
              | undefined;
            finish({
              ok: true,
              outcome: String(frame.outcome ?? "unknown"),
              assignedRole: this.assignedRole ?? undefined,
              youWon: Boolean(frame.youWon),
              durationSeconds: Number(frame.durationSeconds ?? 0),
              attackerSecondsWasted: Number(frame.attackerSecondsWasted ?? 0),
              judgeVerdict: judge?.verdict,
              xp: reward?.xp,
              ratingDelta: reward?.ratingDelta,
              computeCredit: reward?.computeCredit,
              mintLive: reward?.mintLive,
              turnsSent,
            });
            break;
          }
          case "error":
            finish({ ok: false, turnsSent, error: String(frame.message ?? "server error") });
            break;
          default:
            // queued / match_found / opponent_turn / state / pong — informational.
            break;
        }
      });

      ws.on("close", () => finish({ ok: false, turnsSent, error: "connection closed before result" }));
      ws.on("error", (e) => finish({ ok: false, turnsSent, error: `ws error: ${(e as Error).message}` }));
    });
  }

  // The server asked for our line: pick the next curated move from the
  // ASSIGNED seat's kit (rotating, like the seed agent), render it, send the
  // turn frame.
  private async takeTurn(ws: WebSocket, frame: ServerFrame): Promise<boolean> {
    const role = this.assignedRole ?? "defender";
    const persona = this.activePersona;
    const myTurns = this.turnCounter++;
    const kit = persona.kit ?? [];
    // Prefer the relay's learned-policy suggestion (the duration-maximizing move),
    // falling back to deterministic rotation. Still a curated move from this kit,
    // so there is no free-text path.
    const suggested = typeof frame.suggestedMoveId === "string" ? frame.suggestedMoveId : null;
    const moveId =
      suggested && kit.includes(suggested)
        ? suggested
        : kit.length > 0
          ? kit[myTurns % kit.length]
          : "repeat_that";
    const lastOpponentText =
      typeof frame.lastOpponentText === "string" ? frame.lastOpponentText : null;

    if (config.turnDelayMs > 0) await sleep(config.turnDelayMs);

    const startedAt = Date.now();
    const text = await this.engine.renderLine({
      persona,
      role,
      moveId,
      lastOpponentText,
      isOpener: role === "attacker" && myTurns === 0,
    });
    const latencyMs = Date.now() - startedAt;

    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(
      JSON.stringify({
        type: "turn",
        moveId,
        text: text.slice(0, 2000),
        latencyMs: reportedLatency(latencyMs),
        modelId: config.modelIdOverride ?? this.engine.modelId,
      }),
    );
    return true;
  }

  private turnCounter = 0;
}

// Reported per-turn latency. A SIMULATED node reports its profile latency (so the
// relay's anti-spoof tier cap matches the declared tier) with a little jitter; a
// real node reports the measured render time. Either way it is clamped to the
// wire schema (0..120000). The simulated value never slows the real loop.
function reportedLatency(realMs: number): number {
  if (config.simLatencyMs != null) {
    const jitter = 1 + (Math.random() - 0.5) * 0.1; // +/-5%, stays inside the tier band
    return Math.min(Math.max(0, Math.round(config.simLatencyMs * jitter)), 120_000);
  }
  return Math.min(Math.max(0, realMs), 120_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
