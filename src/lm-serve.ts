import { createNodeSession, generateKeypair } from "./lm-envelope.js";
import type { LineEngine } from "./engine.js";

// Node side of the concierge node-LM lane (2026-08-06 leg-split phase 2).
//
// This is the half of the leg-split that runs on a contributor's GPU. The
// user's phone did the audio (STT/TTS) and the de-identification; what arrives
// here is a SEALED envelope holding an already-scrubbed prompt. We open it,
// generate one short spoken line, seal the line back to the same device, and
// forget it. Nothing is written to disk, nothing is logged but sizes and
// timings, and the process keypair dies with the process.
//
// What this node genuinely sees, stated plainly because the product copy has
// to match it: the scrubbed TEXT of the call it is serving. Names, numbers,
// addresses, and card/SSN/credential lines were replaced or dropped on the
// device (shared/scrub.js), so the semantics of a stranger's errand are
// visible while their identity is not. "No stranger's machine ever holds your
// voice, identity, or numbers" is the claim; "the conversation is private" is
// not, and never will be while inference needs plaintext.

/** The payload the device sealed: exactly what shared/pilot.js built. */
interface LmJobPayload {
  system?: unknown;
  messages?: unknown;
  maxTokens?: unknown;
  format?: unknown;
}

/** Bytes of a `format` document we will forward to the engine. A plan schema
 *  is ~600 chars; anything larger is not a schema we know and is dropped
 *  (the job still runs, unconstrained). */
const FORMAT_MAX_CHARS = 4000;

/**
 * The requester's optional constrained-decoding request (2026-08-18, the
 * assistant plan job): "json", or a plain-object JSON schema. Anything else,
 * or an oversized document, is ignored rather than failing the job, so an
 * older or odd client still gets a reply.
 */
function jobFormat(v: unknown): "json" | Record<string, unknown> | undefined {
  if (v === "json") return "json";
  if (v && typeof v === "object" && !Array.isArray(v)) {
    try {
      if (JSON.stringify(v).length <= FORMAT_MAX_CHARS) return v as Record<string, unknown>;
    } catch { /* not serialisable: ignore */ }
  }
  return undefined;
}

/** Sizes-and-timings trace for the loop tail (2026-08-20). The phone's own
 *  `[loop]` lines stop at "I asked a node"; without this the node's half of a
 *  request is a silent 3-second gap in the terminal. It prints exactly what the
 *  file header already promised is loggable — a job id, byte counts and a
 *  duration — and never the prompt, the reply, or anything from either. Off
 *  unless PVP_NODE_LM_TRACE=1, so a contributor's node stays quiet. */
const LM_TRACE = process.env.PVP_NODE_LM_TRACE === "1";
function lmTrace(jobId: string, detail: string): void {
  // The line carries its OWN timestamp because node writes stdout to a file
  // asynchronously: a reader that stamps lines when it reads them puts this
  // job's "opened" beat up to a second late, which in a merged column reads as
  // the node answering before it was asked. Stamped here, the position is true
  // no matter when the write lands.
  if (LM_TRACE) console.log(`[lm] ${new Date().toISOString()} ${jobId.slice(0, 12)} ${detail}`);
}

let keypair: { privateKey: CryptoKey; publicKeyB64: string } | null = null;

/** Generate this process's serving keypair. Call once before queueing; the
 *  public half rides in every queue frame, the private half never leaves. */
export async function initLmServing(): Promise<string> {
  if (!keypair) keypair = await generateKeypair();
  return keypair.publicKeyB64;
}

/** The published key, or null when LM serving was never initialised. */
export function lmPublicKey(): string | null {
  return keypair?.publicKeyB64 ?? null;
}

function asMessages(raw: unknown): { role: "user" | "assistant"; text: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const m of raw) {
    const role = (m as { role?: unknown })?.role;
    const content = (m as { content?: unknown })?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    // Backstop only — the client owns the budget (pilot.js caps a node-lane
    // turn at PILOT_NODE_TURN_CHARS = 600 since the 2026-08-14 briefing-window
    // split; the old 500 here dated from the device's 300-char era and would
    // have silently re-cut lines below the client's own cap).
    out.push({ role, text: content.slice(0, 800) });
  }
  return out;
}

/**
 * Serve one lm_job frame. Returns the frame to send back: `lm_done` with a
 * sealed reply, or `lm_error` with a reason that NEVER quotes call text (an
 * error string must not become a side channel for the plaintext this process
 * is trusted with).
 */
export async function serveLmJob(
  engine: LineEngine,
  frame: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const jobId = String(frame.jobId ?? "");
  if (!jobId) return null;
  const fail = (message: string) => ({ type: "lm_error", jobId, message });
  if (!keypair) return fail("node not initialised for lm serving");
  if (typeof engine.chatCompletion !== "function") return fail("engine cannot infer");
  const epk = String(frame.epk ?? "");
  if (!epk) return fail("missing requester key");
  // The device's per-turn binding, forwarded by the relay. Used as AES-GCM
  // additional data in BOTH directions: a relay that re-targets an envelope
  // at another turn, or replays an old reply, produces a decryption failure
  // instead of a wrong line spoken on a live call.
  const aad = String(frame.aad ?? "");

  const startedAt = Date.now();
  let session: Awaited<ReturnType<typeof createNodeSession>>;
  let payload: LmJobPayload;
  try {
    session = await createNodeSession(keypair.privateKey, epk);
    payload = (await session.open(frame.envelope, aad)) as LmJobPayload;
  } catch {
    // Undecryptable: a stale assignment, a tampered envelope, or a relay that
    // routed to the wrong node. Never retried here; the device re-seals.
    return fail("envelope could not be opened");
  }

  const system = typeof payload.system === "string" ? payload.system : "";
  const messages = asMessages(payload.messages);
  if (!system || !messages.length) return fail("empty job payload");

  let text = "";
  try {
    const format = jobFormat(payload.format);
    lmTrace(jobId, `opened: system ${system.length}c, ${messages.length} message(s), ${format ? "schema-constrained" : "free-form"}`);
    text = await engine.chatCompletion({
      system,
      messages,
      maxTokens: Math.max(1, Math.min(512, Number(frame.maxTokens ?? payload.maxTokens ?? 96))),
      ...(format ? { format } : {}),
    });
  } catch {
    lmTrace(jobId, `generation FAILED after ${Date.now() - startedAt}ms`);
    return fail("generation failed");
  }
  if (!text) {
    lmTrace(jobId, `generation returned nothing after ${Date.now() - startedAt}ms`);
    return fail("generation returned nothing");
  }
  lmTrace(jobId, `generated ${text.length}c in ${Date.now() - startedAt}ms`);

  try {
    const envelope = await session.seal({ text }, aad);
    return {
      type: "lm_done",
      jobId,
      envelope,
      tokensOut: Math.ceil(text.length / 4),
      latencyMs: Math.min(600_000, Date.now() - startedAt),
    };
  } catch {
    return fail("reply could not be sealed");
  }
}
