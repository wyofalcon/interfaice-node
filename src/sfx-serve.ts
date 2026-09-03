/**
 * Node side of the SFX render lane (2026-08-10): serve one sfx_job frame.
 *
 * Unlike lm_job there is nothing to seal here — the payload is an enumerated
 * scene recipe (bed name + numbers, no free text, no call audio; see
 * sfx-render.ts), and the reply is synthetic noise. The render is CPU DSP, so
 * ANY node can serve this lane; no engine, no keypair, no GPU required.
 *
 * The bed ships as G.711 mu-law base64: half the bytes of PCM16, and the call
 * path re-encodes to mu-law anyway, so the transcode costs nothing audible.
 */
import { clampRecipe, renderScene, SFX_SAMPLE_RATE } from "./sfx-render.js";

const MULAW_BIAS = 0x84;

// Mirrors demo/telephony/src/audio-codec.ts exactly — the bridge decodes with
// its own half of this pair, so the algorithm must match byte-for-byte.
function pcm16ToMulawByte(sample: number): number {
  let sign = 0;
  if (sample < 0) {
    sample = -sample;
    sign = 0x80;
  }
  if (sample > 32635) sample = 32635;
  sample += MULAW_BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function serveSfxJob(frame: Record<string, unknown>): Record<string, unknown> | null {
  const jobId = String(frame.jobId ?? "");
  if (!jobId) return null;
  const recipe = clampRecipe((frame.recipe ?? {}) as Record<string, never>);
  if (!recipe) return { type: "sfx_error", jobId, message: "unknown or missing bed" };
  const startedAt = Date.now();
  let pcm: Int16Array;
  try {
    pcm = renderScene(recipe);
  } catch {
    return { type: "sfx_error", jobId, message: "render failed" };
  }
  const mulaw = Buffer.alloc(pcm.length);
  for (let i = 0; i < pcm.length; i++) mulaw[i] = pcm16ToMulawByte(pcm[i]);
  return {
    type: "sfx_done",
    jobId,
    bed: recipe.bed,
    sampleRate: SFX_SAMPLE_RATE,
    seconds: Math.round((pcm.length / SFX_SAMPLE_RATE) * 10) / 10,
    mulawB64: mulaw.toString("base64"),
    latencyMs: Math.min(600_000, Date.now() - startedAt),
  };
}
