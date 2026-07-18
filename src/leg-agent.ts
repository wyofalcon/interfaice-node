/**
 * Voice-leg agent (node autonomous FvS, Phase 1).
 *
 * Runs beside the brain's STT/TTS services on a contributor machine and keeps
 * their WS endpoints registered with the backend voice-leg registry
 * (/legs/register) on a heartbeat, so real calls can route legs here. Uses the
 * same owner + HMAC ticket credential the compute node already holds
 * (PVP_NODE_OWNER / PVP_NODE_OWNER_TICKET from join.sh), so no interactive
 * session is needed. Unregisters on SIGINT/SIGTERM.
 *
 * Env:
 *   PVP_NODE_OWNER         usr_... account that earns for served legs (required)
 *   PVP_NODE_OWNER_TICKET  HMAC ticket from /node/work-session (required when
 *                          the backend's NODE_WORK_TOKEN is set)
 *   LEG_BACKEND_URL        backend base URL (default http://localhost:8001)
 *   LEG_STT_URL            this machine's STT WS endpoint, e.g.
 *                          ws://<lan-ip>:8001/realtime/stt_stream
 *   LEG_TTS_URL            this machine's TTS WS endpoint
 *   LEG_DEVICE_LABEL       display label (default hostname)
 *
 * At least one of LEG_STT_URL / LEG_TTS_URL must be set. The URLs must be
 * reachable FROM the telephony bridge (LAN address or tunnel), never 0.0.0.0.
 */

import "dotenv/config";
import os from "node:os";

const BACKEND = (process.env.LEG_BACKEND_URL || "http://localhost:8001").replace(/\/+$/, "");
const OWNER = process.env.PVP_NODE_OWNER || "";
const TICKET = process.env.PVP_NODE_OWNER_TICKET || "";
const LABEL = process.env.LEG_DEVICE_LABEL || os.hostname();
const BEAT_MS = 45_000;

const legs: Array<{ leg: "stt" | "tts"; url: string }> = [];
if (process.env.LEG_STT_URL) legs.push({ leg: "stt", url: process.env.LEG_STT_URL });
if (process.env.LEG_TTS_URL) legs.push({ leg: "tts", url: process.env.LEG_TTS_URL });

if (!OWNER || legs.length === 0) {
  console.error("leg-agent: PVP_NODE_OWNER and at least one of LEG_STT_URL/LEG_TTS_URL are required");
  process.exit(1);
}

async function post(path: string, body: unknown): Promise<Response | null> {
  try {
    return await fetch(BACKEND + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    console.warn(`leg-agent: ${path} unreachable (${(e as Error).message})`);
    return null;
  }
}

async function beat(): Promise<void> {
  const res = await post("/legs/register", {
    user_id: OWNER, ticket: TICKET || null, device_label: LABEL, legs,
  });
  if (!res) return;
  if (!res.ok) {
    console.error(`leg-agent: register refused (HTTP ${res.status}) — check owner/ticket`);
    return;
  }
  const body = (await res.json()) as { accepted?: string[]; rejected?: Array<{ url: string; reason: string }> };
  for (const r of body.rejected ?? []) console.warn(`leg-agent: rejected ${r.url}: ${r.reason}`);
  console.log(`leg-agent: registered ${body.accepted?.length ?? 0} leg(s) as ${OWNER} (${LABEL})`);
}

async function shutdown(): Promise<void> {
  await post("/legs/unregister", { user_id: OWNER, ticket: TICKET || null });
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

console.log(`leg-agent: heartbeating ${legs.map((l) => `${l.leg}=${l.url}`).join(" ")} -> ${BACKEND}`);
void beat();
setInterval(() => void beat(), BEAT_MS);
