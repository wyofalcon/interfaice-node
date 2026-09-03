/**
 * Scene-audio renderer — the node side of the concierge/FvS SFX lane
 * (2026-08-10, DECISIONS [concierge] [beta] [fvs] [nodes]).
 *
 * The telephony bridge's own ChannelFX beds are deliberately trivial (brown
 * noise, no assets): they are the instant, fail-open FLOOR. This module is the
 * step up: a full scene mix — layered ambience floors, a syllabic "walla"
 * crowd-murmur synthesizer, and a stochastic event engine (car passes, cup
 * clinks, keyboard bursts, PA chimes, birds, thunder) — rendered as one
 * loopable bed the bridge crossfades in when a node delivers it.
 *
 * Two properties are load-bearing:
 *
 *   DETERMINISTIC. Everything derives from the recipe's seed (mulberry32; no
 *   Math.random, no clock). Same recipe -> byte-identical PCM on any machine,
 *   which makes renders cacheable by recipe key and is the re-run
 *   verification substrate for when a stranger GPU joins the fleet (the same
 *   pinning discipline the LM lane's catalog uses).
 *
 *   DESCRIPTORS ONLY. A recipe is an enumerated bed name + numbers. No free
 *   text, no call audio, no PII can reach this process — the placement gate
 *   holds by construction, not by scrubbing.
 *
 * Output: mono PCM16 @ 8kHz (the call's native rate), loop-seam smoothed,
 * RMS-normalized to sit where the bridge's procedural beds sit so the mixer's
 * existing bed gains keep meaning the same thing.
 */

export const SFX_SAMPLE_RATE = 8000;

export interface SceneRecipe {
  bed: string;      // one of RECIPE_BEDS
  density: number;  // 0.4..1.8 — "quiet" .. "packed"; scales voices + event rates
  seed: number;     // uint32; the whole render derives from it
  seconds: number;  // 8..40; the loop length
  /** Extra event layers from EXTRA_EVENTS, merged onto the bed. This is what
   *  makes the recipe COMPOSABLE: a scene compiler (keyword map today, an LM
   *  pass when armed) can say "crowd + seagulls + rain" instead of being stuck
   *  with one keyword's preset — while the payload stays enumerated tokens. */
  extras?: string[];
}

/* ------------------------------------------------------------ primitives */

/** mulberry32 — tiny seeded PRNG, plenty for noise/scheduling. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rnd = () => number;
const pick = (rnd: Rnd, lo: number, hi: number) => lo + rnd() * (hi - lo);

/** One-pole low-pass as a stateful per-sample fn. alpha in (0,1], higher = brighter. */
function lowpass(alpha: number): (s: number) => number {
  let y = 0;
  return (s: number) => (y = y + alpha * (s - y));
}

/** RBJ constant-skirt band-pass biquad as a stateful per-sample fn. */
function bandpass(fc: number, q: number): (s: number) => number {
  const w0 = (2 * Math.PI * Math.min(fc, SFX_SAMPLE_RATE * 0.45)) / SFX_SAMPLE_RATE;
  const alpha = Math.sin(w0) / (2 * Math.max(0.2, q));
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b2 = -alpha / a0;
  const a1 = (-2 * Math.cos(w0)) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x: number) => {
    const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x;
    y2 = y1; y1 = y;
    return y;
  };
}

/**
 * A slow random-walk gain: re-targets every ~stepS seconds, glides between
 * targets. This is what keeps floors breathing instead of sitting statically —
 * a static noise floor is the single biggest "that's fake" tell.
 */
function walkGain(rnd: Rnd, lo: number, hi: number, stepS: number): (i: number) => number {
  let current = pick(rnd, lo, hi);
  let target = pick(rnd, lo, hi);
  let at = 0;
  const stepN = Math.max(1, Math.floor(stepS * SFX_SAMPLE_RATE));
  const glide = 1 / (stepN * 0.6);
  return () => {
    if (++at >= stepN) {
      at = 0;
      target = pick(rnd, lo, hi);
    }
    current += (target - current) * glide;
    return current;
  };
}

/** Raised-cosine envelope over n samples, skewed: peak lands at `skew` (0..1). */
function humpEnv(n: number, i: number, skew = 0.5): number {
  const p = i / n;
  const x = p < skew ? p / (2 * skew) : 0.5 + (p - skew) / (2 * (1 - skew));
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * Math.min(1, Math.max(0, x)));
}

function addInto(buf: Float32Array, at: number, clip: Float32Array, gain: number): void {
  const start = Math.max(0, at | 0);
  const end = Math.min(buf.length, start + clip.length);
  for (let i = start; i < end; i++) buf[i] += clip[i - start] * gain;
}

/** Poisson-ish event start times (seconds), density-scaled, min-gap enforced.
 *  `firstWithinS` caps where the FIRST event may land: a bed's own rare
 *  events (a siren on a street) may legitimately miss a short loop, but an
 *  EXPLICITLY requested extra ("thunder") must actually occur in it. */
function schedule(rnd: Rnd, seconds: number, perMin: number, minGapS: number, firstWithinS?: number): number[] {
  const out: number[] = [];
  if (perMin <= 0) return out;
  let last = -minGapS;
  const firstCap = Math.min(60 / perMin, firstWithinS ?? 60 / perMin);
  for (let t = pick(rnd, 0, firstCap); t < seconds; t += (60 / perMin) * pick(rnd, 0.35, 1.65)) {
    if (t - last < minGapS) continue;
    out.push(t);
    last = t;
  }
  return out;
}

/* ------------------------------------------------------------ walla
 *
 * The crowd-murmur synthesizer. Each voice is an excitation (fundamental sine
 * + breath noise) pushed through two wandering formant band-passes, gated by a
 * two-level envelope: sentences (talk 1.2-4s, pause) and syllables (3-6Hz
 * bumps inside a sentence). A dozen of these summed and low-passed for
 * distance reads convincingly as "people talking somewhere" at phone quality —
 * the single highest-value layer for cafe/bar/crowd scenes.
 */

interface WallaOpts {
  voices: number;
  activity: number;   // 0..1 — how much of the time a voice is mid-sentence
  f0lo: number; f0hi: number;      // fundamental range (Hz)
  f2hi?: number;                   // upper formant ceiling (Hz)
  syllHzLo?: number; syllHzHi?: number;
  distanceAlpha?: number;          // final LP: lower = farther away
}

function renderWalla(rnd: Rnd, n: number, opts: WallaOpts): Float32Array {
  const out = new Float32Array(n);
  const voices = Math.max(1, Math.round(opts.voices));
  const f2hi = opts.f2hi ?? 2100;
  const syllLo = opts.syllHzLo ?? 3.2;
  const syllHi = opts.syllHzHi ?? 5.6;
  for (let v = 0; v < voices; v++) {
    const f0base = pick(rnd, opts.f0lo, opts.f0hi);
    const bp1 = bandpass(pick(rnd, 320, 780), 2.2);
    const bp2 = bandpass(pick(rnd, 900, f2hi), 2.6);
    const gain = pick(rnd, 0.5, 1) / Math.sqrt(voices);
    const syllHz = pick(rnd, syllLo, syllHi);
    // Sentence state machine, advanced sample-by-sample.
    let talking = rnd() < opts.activity;
    let stateLeft = pick(rnd, 0.4, talking ? 3.5 : 2.5) * SFX_SAMPLE_RATE;
    let phase = rnd() * 2 * Math.PI;
    let syllPhase = rnd() * 2 * Math.PI;
    let sentenceGain = pick(rnd, 0.6, 1);
    let f0 = f0base;
    let f0target = f0base;
    let drift = 0;
    for (let i = 0; i < n; i++) {
      if (--stateLeft <= 0) {
        talking = !talking ? rnd() < 0.75 * opts.activity + 0.2 : rnd() < 0.25;
        stateLeft = pick(rnd, talking ? 1.2 : 0.6, talking ? 4 : 3.5 / Math.max(0.2, opts.activity)) * SFX_SAMPLE_RATE;
        sentenceGain = pick(rnd, 0.5, 1);
        f0target = f0base * pick(rnd, 0.9, 1.12); // new phrase, new pitch
      }
      if (!talking) continue;
      if (++drift >= 400) { drift = 0; f0 += (f0target - f0) * 0.08; }
      phase += (2 * Math.PI * f0) / SFX_SAMPLE_RATE;
      syllPhase += (2 * Math.PI * syllHz) / SFX_SAMPLE_RATE;
      // Syllable gate: half-wave shaped so there are gaps between syllables.
      const syl = Math.max(0, Math.sin(syllPhase)) ** 1.6;
      const excitation = 0.62 * Math.sin(phase) + 0.38 * (rnd() * 2 - 1);
      out[i] += bp2(bp1(excitation)) * syl * sentenceGain * gain;
    }
  }
  const lp = lowpass(opts.distanceAlpha ?? 0.16);
  for (let i = 0; i < n; i++) out[i] = lp(out[i]);
  return out;
}

/* ------------------------------------------------------------ event synths
 * Each returns a Float32Array clip at unit-ish scale; the recipes place them
 * with per-event gain jitter. All take the shared rnd so placement AND timbre
 * stay deterministic.
 */

function evCarPass(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 2.4, 4.6) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const skew = pick(rnd, 0.35, 0.65);
  const fHi = pick(rnd, 600, 900);
  const fLo = pick(rnd, 260, 380);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0; // inline re-tuning biquad (freq sweeps)
  for (let i = 0; i < n; i++) {
    const env = humpEnv(n, i, skew);
    const fc = fHi - (fHi - fLo) * (i / n);
    const w0 = (2 * Math.PI * fc) / SFX_SAMPLE_RATE;
    const alpha = Math.sin(w0) / 5;
    const a0 = 1 + alpha;
    const x = rnd() * 2 - 1;
    const y = (alpha / a0) * x - (alpha / a0) * x2 - ((-2 * Math.cos(w0)) / a0) * y1 - ((1 - alpha) / a0) * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[i] = y * env;
  }
  return out;
}

function evHorn(rnd: Rnd): Float32Array {
  const double = rnd() < 0.45;
  const beep = () => {
    const n = Math.floor(pick(rnd, 0.25, 0.7) * SFX_SAMPLE_RATE);
    const c = new Float32Array(n);
    const f1 = pick(rnd, 320, 360), f2 = f1 * pick(rnd, 1.24, 1.27);
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / 80, (n - i) / 300);
      c[i] = (Math.sin((2 * Math.PI * f1 * i) / SFX_SAMPLE_RATE) + Math.sin((2 * Math.PI * f2 * i) / SFX_SAMPLE_RATE)) * 0.5 * env;
    }
    return c;
  };
  const a = beep();
  if (!double) return a;
  const b = beep();
  const gap = Math.floor(0.14 * SFX_SAMPLE_RATE);
  const out = new Float32Array(a.length + gap + b.length);
  out.set(a, 0);
  addInto(out, a.length + gap, b, 1);
  return out;
}

function evSiren(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 4, 7) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const rate = pick(rnd, 0.45, 0.8);
  let phase = 0;
  const lp = lowpass(0.12);
  for (let i = 0; i < n; i++) {
    const t = i / SFX_SAMPLE_RATE;
    const f = 760 + 170 * Math.sin(2 * Math.PI * rate * t);
    phase += (2 * Math.PI * f) / SFX_SAMPLE_RATE;
    out[i] = lp(Math.sin(phase)) * humpEnv(n, i, 0.5);
  }
  return out;
}

function evRumbleSwell(rnd: Rnd, loS: number, hiS: number, alpha: number): Float32Array {
  const n = Math.floor(pick(rnd, loS, hiS) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const lp = lowpass(alpha);
  for (let i = 0; i < n; i++) out[i] = lp(rnd() * 2 - 1) * humpEnv(n, i, 0.45) * 6;
  return out;
}

function evBirdPhrase(rnd: Rnd): Float32Array {
  const chirps = 2 + Math.floor(rnd() * 5);
  const parts: { at: number; clip: Float32Array }[] = [];
  let t = 0;
  for (let c = 0; c < chirps; c++) {
    const n = Math.floor(pick(rnd, 0.04, 0.13) * SFX_SAMPLE_RATE);
    const clip = new Float32Array(n);
    const up = rnd() < 0.6;
    const f0 = pick(rnd, 2100, 2900);
    const f1 = f0 + (up ? 1 : -1) * pick(rnd, 300, 700);
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const f = f0 + (f1 - f0) * (i / n);
      phase += (2 * Math.PI * f) / SFX_SAMPLE_RATE;
      clip[i] = Math.sin(phase) * humpEnv(n, i, 0.3);
    }
    parts.push({ at: Math.floor(t * SFX_SAMPLE_RATE), clip });
    t += n / SFX_SAMPLE_RATE + pick(rnd, 0.06, 0.38);
  }
  const total = Math.floor(t * SFX_SAMPLE_RATE) + 1;
  const out = new Float32Array(total);
  for (const p of parts) addInto(out, p.at, p.clip, 1);
  return out;
}

function evDogBarks(rnd: Rnd): Float32Array {
  const barks = 1 + Math.floor(rnd() * 3);
  const out = new Float32Array(Math.floor((barks * 0.35 + 0.2) * SFX_SAMPLE_RATE));
  for (let b = 0; b < barks; b++) {
    const n = Math.floor(0.09 * SFX_SAMPLE_RATE);
    const clip = new Float32Array(n);
    const f = pick(rnd, 160, 210);
    const bp = bandpass(pick(rnd, 620, 900), 1.8);
    for (let i = 0; i < n; i++) {
      const src = Math.sin((2 * Math.PI * f * i) / SFX_SAMPLE_RATE) + 0.5 * Math.sin((2 * Math.PI * 2 * f * i) / SFX_SAMPLE_RATE) + 0.4 * (rnd() * 2 - 1);
      clip[i] = bp(src) * Math.exp(-6 * (i / n));
    }
    addInto(out, Math.floor(b * pick(rnd, 0.28, 0.4) * SFX_SAMPLE_RATE), clip, 1);
  }
  return out;
}

function evClink(rnd: Rnd, fLo = 2300, fHi = 3600): Float32Array {
  const n = Math.floor(pick(rnd, 0.05, 0.14) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const f = pick(rnd, fLo, fHi);
  for (let i = 0; i < n; i++) {
    const d = Math.exp(-9 * (i / n));
    out[i] = (Math.sin((2 * Math.PI * f * i) / SFX_SAMPLE_RATE) + 0.4 * Math.sin((2 * Math.PI * f * 1.53 * i) / SFX_SAMPLE_RATE)) * d;
  }
  return out;
}

function evPlateClatter(rnd: Rnd): Float32Array {
  const out = new Float32Array(Math.floor(0.45 * SFX_SAMPLE_RATE));
  const hits = 2 + Math.floor(rnd() * 3);
  for (let h = 0; h < hits; h++) {
    addInto(out, Math.floor(rnd() * 0.28 * SFX_SAMPLE_RATE), evClink(rnd, 1100, 2300), pick(rnd, 0.5, 1));
  }
  return out;
}

function evChairScrape(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 0.3, 0.75) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const bp = bandpass(pick(rnd, 210, 420), 1.4);
  const am = pick(rnd, 15, 26);
  for (let i = 0; i < n; i++) {
    const rough = 0.6 + 0.4 * Math.sin((2 * Math.PI * am * i) / SFX_SAMPLE_RATE);
    out[i] = bp(rnd() * 2 - 1) * rough * humpEnv(n, i, 0.4) * 3;
  }
  return out;
}

function evHiss(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 0.8, 2.2) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd() * 2 - 1;
    out[i] = (w - prev) * humpEnv(n, i, 0.35); // first-difference = high-pass
    prev = w;
  }
  return out;
}

function evBeep(rnd: Rnd): Float32Array {
  const n = Math.floor(0.12 * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const f = pick(rnd, 1250, 1450);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * f * i) / SFX_SAMPLE_RATE) * Math.min(1, i / 40, (n - i) / 40);
  return out;
}

function evKeyCluster(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 0.8, 2.5) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  let t = 0;
  while (t < n) {
    const tick = Math.floor(pick(rnd, 0.003, 0.008) * SFX_SAMPLE_RATE);
    let prev = 0;
    for (let i = 0; i < tick && t + i < n; i++) {
      const w = rnd() * 2 - 1;
      out[t + i] = (w - prev) * Math.exp(-3 * (i / tick));
      prev = w;
    }
    t += Math.floor((SFX_SAMPLE_RATE / pick(rnd, 6, 13)) * (rnd() < 0.12 ? pick(rnd, 2, 5) : 1));
  }
  return out;
}

function evPhoneRing(rnd: Rnd): Float32Array {
  const ring = Math.floor(1.2 * SFX_SAMPLE_RATE);
  const gap = Math.floor(0.3 * SFX_SAMPLE_RATE);
  const out = new Float32Array(ring * 2 + gap);
  const lp = lowpass(0.08);
  for (let r = 0; r < 2; r++) {
    const at = r * (ring + gap);
    for (let i = 0; i < ring; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / SFX_SAMPLE_RATE) + Math.sin((2 * Math.PI * 480 * i) / SFX_SAMPLE_RATE);
      out[at + i] = lp(s * 0.5) * Math.min(1, i / 100, (ring - i) / 200);
    }
  }
  void rnd;
  return out;
}

function evPaChime(rnd: Rnd): Float32Array {
  const out = new Float32Array(Math.floor(1.6 * SFX_SAMPLE_RATE));
  const notes = [523.25, 659.25, 783.99];
  const lp = lowpass(0.14);
  for (let k = 0; k < notes.length; k++) {
    const n = Math.floor(0.6 * SFX_SAMPLE_RATE);
    const clip = new Float32Array(n);
    for (let i = 0; i < n; i++) clip[i] = Math.sin((2 * Math.PI * notes[k] * i) / SFX_SAMPLE_RATE) * Math.exp(-3.2 * (i / n));
    addInto(out, Math.floor(k * 0.2 * SFX_SAMPLE_RATE), clip, 0.8);
  }
  for (let i = 0; i < out.length; i++) out[i] = lp(out[i]);
  void rnd;
  return out;
}

function evPaVoice(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 3, 6) * SFX_SAMPLE_RATE);
  return renderWalla(rnd, n, {
    voices: 1, activity: 0.95, f0lo: 110, f0hi: 150, f2hi: 1500,
    syllHzLo: 2.2, syllHzHi: 3.2, distanceAlpha: 0.1,
  });
}

function evThunder(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 2.5, 5) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const lp = lowpass(0.03);
  const am = pick(rnd, 1.5, 3.5);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (0.25 * SFX_SAMPLE_RATE)) * Math.exp(-2.2 * (i / n));
    const grumble = 0.75 + 0.25 * Math.sin((2 * Math.PI * am * i) / SFX_SAMPLE_RATE + rnd() * 0.02);
    out[i] = lp(rnd() * 2 - 1) * env * grumble * 10;
  }
  return out;
}

function evLaugh(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 0.6, 1.5) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const f0 = pick(rnd, 200, 330);
  const bp = bandpass(pick(rnd, 750, 1350), 2);
  const ha = pick(rnd, 6.5, 10.5);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    phase += (2 * Math.PI * f0 * (1 - 0.15 * (i / n))) / SFX_SAMPLE_RATE;
    const gate = Math.max(0, Math.sin((2 * Math.PI * ha * i) / SFX_SAMPLE_RATE)) ** 1.4;
    const src = 0.6 * Math.sin(phase) + 0.4 * (rnd() * 2 - 1);
    out[i] = bp(src) * gate * Math.exp(-1.6 * (i / n));
  }
  return out;
}

function evBlinker(rnd: Rnd): Float32Array {
  const n = Math.floor(pick(rnd, 3, 6) * SFX_SAMPLE_RATE);
  const out = new Float32Array(n);
  const period = Math.floor(SFX_SAMPLE_RATE / 1.6);
  for (let t = 0, hi = true; t < n; t += period, hi = !hi) {
    const tick = Math.floor(0.012 * SFX_SAMPLE_RATE);
    const f = hi ? 900 : 640;
    for (let i = 0; i < tick && t + i < n; i++) {
      out[t + i] = Math.sin((2 * Math.PI * f * i) / SFX_SAMPLE_RATE) * Math.exp(-5 * (i / tick));
    }
  }
  void rnd;
  return out;
}

/* ------------------------------------------------------------ floors */

/** Brown-ish noise floor with a breathing walk-gain, low-passed to `alpha`. */
function addRumbleFloor(rnd: Rnd, buf: Float32Array, alpha: number, gLo: number, gHi: number): void {
  const lp = lowpass(alpha);
  const walk = walkGain(rnd, gLo, gHi, 3.5);
  for (let i = 0; i < buf.length; i++) buf[i] += lp(rnd() * 2 - 1) * walk(i) * 6;
}

/** Band-passed noise floor (roar / rain body / AC) with a breathing walk. */
function addBandFloor(rnd: Rnd, buf: Float32Array, fc: number, q: number, gLo: number, gHi: number): void {
  const bp = bandpass(fc, q);
  const walk = walkGain(rnd, gLo, gHi, 2.8);
  for (let i = 0; i < buf.length; i++) buf[i] += bp(rnd() * 2 - 1) * walk(i) * 3;
}

/** Mains hum stack (60/120/180) with a slow flutter. */
function addHumFloor(rnd: Rnd, buf: Float32Array, gain: number): void {
  const walk = walkGain(rnd, 0.75, 1, 1.8);
  for (let i = 0; i < buf.length; i++) {
    const t = (2 * Math.PI * i) / SFX_SAMPLE_RATE;
    buf[i] += (Math.sin(60 * t) + 0.4 * Math.sin(120 * t) + 0.18 * Math.sin(180 * t)) * gain * walk(i);
  }
}

/** Duty-cycled layer (fridge compressor, TV music): on for onS-ish, off, repeat. */
function addDutyLayer(
  rnd: Rnd, buf: Float32Array,
  onLoS: number, onHiS: number, offLoS: number, offHiS: number,
  render: (n: number) => Float32Array, gain: number,
): void {
  let t = Math.floor(pick(rnd, 0, offLoS) * SFX_SAMPLE_RATE);
  while (t < buf.length) {
    const onN = Math.floor(pick(rnd, onLoS, onHiS) * SFX_SAMPLE_RATE);
    const clip = render(onN);
    const fade = Math.min(Math.floor(0.4 * SFX_SAMPLE_RATE), Math.floor(onN / 4));
    for (let i = 0; i < fade; i++) {
      clip[i] *= i / fade;
      clip[onN - 1 - i] *= i / fade;
    }
    addInto(buf, t, clip, gain);
    t += onN + Math.floor(pick(rnd, offLoS, offHiS) * SFX_SAMPLE_RATE);
  }
}

/* ------------------------------------------------------------ recipes */

interface EventSpec {
  perMin: number;
  minGapS: number;
  synth: (rnd: Rnd) => Float32Array;
  gLo: number;
  gHi: number;
  /** Follow-up event chained after this one (PA chime -> PA voice). */
  follow?: { delayS: number; p: number; synth: (rnd: Rnd) => Float32Array; g: number };
}

function runEvents(rnd: Rnd, buf: Float32Array, seconds: number, density: number, specs: EventSpec[], firstWithinS?: number): void {
  for (const spec of specs) {
    for (const at of schedule(rnd, seconds, spec.perMin * density, spec.minGapS, firstWithinS)) {
      addInto(buf, Math.floor(at * SFX_SAMPLE_RATE), spec.synth(rnd), pick(rnd, spec.gLo, spec.gHi));
      if (spec.follow && rnd() < spec.follow.p) {
        addInto(buf, Math.floor((at + spec.follow.delayS) * SFX_SAMPLE_RATE), spec.follow.synth(rnd), spec.follow.g);
      }
    }
  }
}

type BedFn = (rnd: Rnd, buf: Float32Array, seconds: number, d: number) => void;

const BEDS: Record<string, BedFn> = {
  street: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.055, 0.16, 0.34);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(3 * d), activity: 0.5, f0lo: 105, f0hi: 240, distanceAlpha: 0.1 }), 0.3);
    runEvents(rnd, buf, s, d, [
      { perMin: 7, minGapS: 3, synth: evCarPass, gLo: 0.25, gHi: 0.6 },
      { perMin: 0.6, minGapS: 12, synth: evHorn, gLo: 0.08, gHi: 0.16 },
      { perMin: 0.14, minGapS: 20, synth: evSiren, gLo: 0.05, gHi: 0.1 },
      { perMin: 0.8, minGapS: 8, synth: (r) => evRumbleSwell(r, 3, 6, 0.04), gLo: 0.2, gHi: 0.4 },
      { perMin: 1.5, minGapS: 4, synth: (r) => evRumbleSwell(r, 2, 5, 0.09), gLo: 0.12, gHi: 0.25 },
    ]);
  },
  park: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.09, 0.08, 0.22);
    addRumbleFloor(rnd, buf, 0.045, 0.05, 0.12);
    runEvents(rnd, buf, s, d, [
      { perMin: 9, minGapS: 1.5, synth: evBirdPhrase, gLo: 0.1, gHi: 0.28 },
      { perMin: 0.35, minGapS: 15, synth: evDogBarks, gLo: 0.06, gHi: 0.14 },
      { perMin: 2, minGapS: 5, synth: (r) => evRumbleSwell(r, 2, 5, 0.1), gLo: 0.15, gHi: 0.3 },
    ]);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.max(1, Math.round(1.5 * d)), activity: 0.4, f0lo: 110, f0hi: 250, distanceAlpha: 0.07 }), 0.16);
  },
  cafe: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.07, 0.06, 0.14);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(7 * d), activity: 0.72, f0lo: 105, f0hi: 260 }), 0.55);
    runEvents(rnd, buf, s, d, [
      { perMin: 6, minGapS: 2, synth: evClink, gLo: 0.1, gHi: 0.25 },
      { perMin: 1.6, minGapS: 8, synth: evHiss, gLo: 0.12, gHi: 0.22 },
      { perMin: 1.1, minGapS: 9, synth: evPlateClatter, gLo: 0.12, gHi: 0.24 },
      { perMin: 0.8, minGapS: 10, synth: evChairScrape, gLo: 0.08, gHi: 0.16 },
      { perMin: 0.35, minGapS: 20, synth: evBeep, gLo: 0.05, gHi: 0.1 },
    ]);
  },
  restaurant: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.07, 0.06, 0.13);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(11 * d), activity: 0.78, f0lo: 100, f0hi: 250, f2hi: 1900 }), 0.55);
    runEvents(rnd, buf, s, d, [
      { perMin: 6, minGapS: 2, synth: evClink, gLo: 0.09, gHi: 0.2 },
      { perMin: 2, minGapS: 7, synth: evPlateClatter, gLo: 0.1, gHi: 0.22 },
      { perMin: 1.1, minGapS: 10, synth: evLaugh, gLo: 0.1, gHi: 0.2 },
      { perMin: 1, minGapS: 9, synth: evChairScrape, gLo: 0.07, gHi: 0.14 },
    ]);
  },
  bar: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.06, 0.08, 0.16);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(14 * d), activity: 0.88, f0lo: 95, f0hi: 240, f2hi: 1800, distanceAlpha: 0.14 }), 0.6);
    runEvents(rnd, buf, s, d, [
      { perMin: 4.5, minGapS: 2.5, synth: (r) => evClink(r, 1600, 3000), gLo: 0.09, gHi: 0.2 },
      { perMin: 2.2, minGapS: 6, synth: evLaugh, gLo: 0.12, gHi: 0.26 },
      { perMin: 0.5, minGapS: 15, synth: (r) => evRumbleSwell(r, 3, 5, 0.16), gLo: 0.2, gHi: 0.35 },
      { perMin: 0.3, minGapS: 20, synth: evBeep, gLo: 0.04, gHi: 0.08 },
    ]);
  },
  crowd: (rnd, buf, s, d) => {
    addBandFloor(rnd, buf, 700, 0.7, 0.1, 0.24);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(18 * d), activity: 0.95, f0lo: 95, f0hi: 260, distanceAlpha: 0.13 }), 0.62);
    runEvents(rnd, buf, s, d, [
      { perMin: 1.2, minGapS: 6, synth: evLaugh, gLo: 0.1, gHi: 0.22 },
      { perMin: 1.2, minGapS: 8, synth: (r) => evRumbleSwell(r, 3, 6, 0.18), gLo: 0.25, gHi: 0.45 },
    ]);
  },
  office: (rnd, buf, s, d) => {
    addBandFloor(rnd, buf, 320, 0.8, 0.1, 0.18);
    addHumFloor(rnd, buf, 0.02);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.max(1, Math.round(1.5 * d)), activity: 0.45, f0lo: 105, f0hi: 240, distanceAlpha: 0.08 }), 0.18);
    runEvents(rnd, buf, s, d, [
      { perMin: 6.5, minGapS: 3, synth: evKeyCluster, gLo: 0.12, gHi: 0.26 },
      { perMin: 0.45, minGapS: 25, synth: evPhoneRing, gLo: 0.05, gHi: 0.1 },
      { perMin: 1, minGapS: 8, synth: (r) => evHiss(r), gLo: 0.03, gHi: 0.06 },
      { perMin: 0.4, minGapS: 12, synth: evChairScrape, gLo: 0.05, gHi: 0.1 },
    ]);
  },
  station: (rnd, buf, s, d) => {
    addBandFloor(rnd, buf, 500, 0.6, 0.12, 0.26);
    addInto(buf, 0, renderWalla(rnd, buf.length, { voices: Math.round(10 * d), activity: 0.8, f0lo: 95, f0hi: 250, syllHzLo: 2.6, syllHzHi: 4.4, distanceAlpha: 0.09 }), 0.5);
    runEvents(rnd, buf, s, d, [
      {
        perMin: 0.55, minGapS: 25, synth: evPaChime, gLo: 0.12, gHi: 0.2,
        follow: { delayS: 1.4, p: 0.8, synth: evPaVoice, g: 0.5 },
      },
      { perMin: 1, minGapS: 8, synth: (r) => evRumbleSwell(r, 3, 6, 0.05), gLo: 0.25, gHi: 0.45 },
    ]);
  },
  rain: (rnd, buf, s, d) => {
    addBandFloor(rnd, buf, 1400, 0.5, 0.16, 0.3);
    addBandFloor(rnd, buf, 500, 0.8, 0.06, 0.12);
    runEvents(rnd, buf, s, d, [
      { perMin: 0.18, minGapS: 25, synth: evThunder, gLo: 0.25, gHi: 0.5 },
      { perMin: 2, minGapS: 5, synth: (r) => evRumbleSwell(r, 2, 4, 0.09), gLo: 0.1, gHi: 0.2 },
    ]);
  },
  driving: (rnd, buf, s, d) => {
    // Engine: harmonic stack on a wandering fundamental (RPM drift).
    const walk = walkGain(rnd, 0.94, 1.06, 2.2);
    let phase = 0;
    for (let i = 0; i < buf.length; i++) {
      const f0 = 78 * walk(i);
      phase += (2 * Math.PI * f0) / SFX_SAMPLE_RATE;
      buf[i] += (Math.sin(phase) * 0.5 + Math.sin(2 * phase) * 0.3 + Math.sin(3 * phase) * 0.16 + Math.sin(4.4 * phase) * 0.07) * 0.32;
    }
    addRumbleFloor(rnd, buf, 0.05, 0.14, 0.24);
    addBandFloor(rnd, buf, 1100, 0.7, 0.03, 0.07);
    runEvents(rnd, buf, s, d, [
      { perMin: 2.2, minGapS: 6, synth: evCarPass, gLo: 0.2, gHi: 0.45 },
      { perMin: 0.2, minGapS: 20, synth: evBlinker, gLo: 0.06, gHi: 0.1 },
    ]);
  },
  home: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.06, 0.05, 0.11);
    addDutyLayer(rnd, buf, 8, 18, 6, 14, (n) => {
      const c = new Float32Array(n);
      const lp = lowpass(0.05);
      for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / SFX_SAMPLE_RATE;
        c[i] = Math.sin(118 * t) * 0.5 + Math.sin(236 * t) * 0.2 + lp(rnd() * 2 - 1) * 0.8;
      }
      return c;
    }, 0.1);
    runEvents(rnd, buf, s, d, [
      { perMin: 0.4, minGapS: 15, synth: (r) => evRumbleSwell(r, 0.3, 0.7, 0.05), gLo: 0.15, gHi: 0.3 },
      { perMin: 0.5, minGapS: 12, synth: (r) => evRumbleSwell(r, 2, 4, 0.08), gLo: 0.08, gHi: 0.16 },
      { perMin: 0.25, minGapS: 25, synth: evBirdPhrase, gLo: 0.03, gHi: 0.06 },
    ]);
  },
  tv: (rnd, buf, s, d) => {
    addRumbleFloor(rnd, buf, 0.06, 0.05, 0.1);
    // TV speech: two muffled voices whose level jumps at "cuts".
    const speech = renderWalla(rnd, buf.length, { voices: 2, activity: 0.85, f0lo: 100, f0hi: 220, f2hi: 1700, syllHzLo: 2.8, syllHzHi: 4.6, distanceAlpha: 0.09 });
    const cutWalk = walkGain(rnd, 0.4, 1, 6);
    for (let i = 0; i < buf.length; i++) buf[i] += speech[i] * 0.5 * cutWalk(i);
    addDutyLayer(rnd, buf, 6, 12, 8, 16, (n) => {
      const c = new Float32Array(n);
      const lp = lowpass(0.07);
      for (let i = 0; i < n; i++) {
        const t = (2 * Math.PI * i) / SFX_SAMPLE_RATE;
        c[i] = lp(Math.sin(220 * t) + Math.sin(261.6 * t) * 0.8 + Math.sin(329.6 * t) * 0.7) * 0.35;
      }
      return c;
    }, 0.12);
    runEvents(rnd, buf, s, d, [
      { perMin: 0.8, minGapS: 10, synth: evLaugh, gLo: 0.06, gHi: 0.12 },
    ]);
  },
  hum: (rnd, buf, s, d) => {
    addHumFloor(rnd, buf, 0.12);
    addBandFloor(rnd, buf, 900, 0.6, 0.02, 0.05);
    runEvents(rnd, buf, s, d, [
      { perMin: 0.5, minGapS: 12, synth: (r) => evRumbleSwell(r, 2, 4, 0.2), gLo: 0.08, gHi: 0.15 },
    ]);
  },
};
BEDS.room = BEDS.home; // legacy name

export const RECIPE_BEDS = Object.keys(BEDS);

/** The composable extra layers a scene compiler may add on top of any bed. */
const EXTRAS: Record<string, EventSpec> = {
  birds: { perMin: 7, minGapS: 2, synth: evBirdPhrase, gLo: 0.08, gHi: 0.22 },
  dog: { perMin: 0.5, minGapS: 12, synth: evDogBarks, gLo: 0.06, gHi: 0.14 },
  thunder: { perMin: 0.25, minGapS: 20, synth: evThunder, gLo: 0.25, gHi: 0.5 },
  sirens: { perMin: 0.4, minGapS: 15, synth: evSiren, gLo: 0.05, gHi: 0.12 },
  horns: { perMin: 1, minGapS: 8, synth: evHorn, gLo: 0.08, gHi: 0.16 },
  traffic: { perMin: 5, minGapS: 3, synth: evCarPass, gLo: 0.2, gHi: 0.5 },
  keyboard: { perMin: 5, minGapS: 3, synth: evKeyCluster, gLo: 0.12, gHi: 0.26 },
  phone_ring: { perMin: 0.6, minGapS: 20, synth: evPhoneRing, gLo: 0.05, gHi: 0.1 },
  clinks: { perMin: 6, minGapS: 2, synth: evClink, gLo: 0.09, gHi: 0.22 },
  plates: { perMin: 2, minGapS: 6, synth: evPlateClatter, gLo: 0.1, gHi: 0.22 },
  laughter: { perMin: 2, minGapS: 5, synth: evLaugh, gLo: 0.1, gHi: 0.24 },
  chatter: { perMin: 0, minGapS: 0, synth: evLaugh, gLo: 0, gHi: 0 }, // handled as walla below
  pa: {
    perMin: 0.6, minGapS: 22, synth: evPaChime, gLo: 0.12, gHi: 0.2,
    follow: { delayS: 1.4, p: 0.8, synth: evPaVoice, g: 0.5 },
  },
  wind: { perMin: 2, minGapS: 5, synth: (r) => evRumbleSwell(r, 2, 5, 0.1), gLo: 0.12, gHi: 0.28 },
  hiss: { perMin: 1.5, minGapS: 8, synth: evHiss, gLo: 0.1, gHi: 0.2 },
};

export const EXTRA_EVENTS = Object.keys(EXTRAS);

/* ------------------------------------------------------------ render */

export function clampRecipe(raw: Partial<SceneRecipe>): SceneRecipe | null {
  const bed = String(raw.bed ?? "").toLowerCase();
  if (!BEDS[bed]) return null;
  const extras = Array.isArray(raw.extras)
    ? [...new Set(raw.extras.map((e) => String(e).toLowerCase()))].filter((e) => EXTRAS[e]).slice(0, 4)
    : [];
  return {
    bed,
    density: Math.max(0.4, Math.min(1.8, Number(raw.density) || 1)),
    seed: Number(raw.seed) >>> 0,
    seconds: Math.max(8, Math.min(40, Math.round(Number(raw.seconds) || 32))),
    extras,
  };
}

/** Render one loopable scene bed. Deterministic in the recipe. */
export function renderScene(recipe: SceneRecipe): Int16Array {
  const rnd = prng(recipe.seed ^ 0x5fca11ed);
  const n = recipe.seconds * SFX_SAMPLE_RATE;
  const buf = new Float32Array(n);
  BEDS[recipe.bed](rnd, buf, recipe.seconds, recipe.density);
  for (const extra of recipe.extras ?? []) {
    if (extra === "chatter") {
      addInto(buf, 0, renderWalla(rnd, n, { voices: Math.round(6 * recipe.density), activity: 0.7, f0lo: 100, f0hi: 250 }), 0.4);
      continue;
    }
    const spec = EXTRAS[extra];
    // An asked-for extra is guaranteed to land inside the loop (see schedule).
    if (spec) runEvents(rnd, buf, recipe.seconds, recipe.density, [spec], recipe.seconds * 0.7);
  }

  // Loop seam: equal-power crossfade of the tail into the head so the bed
  // loops without a click or a level dip.
  const fade = Math.min(Math.floor(0.25 * SFX_SAMPLE_RATE), Math.floor(n / 8));
  for (let i = 0; i < fade; i++) {
    const g = i / fade;
    buf[i] = buf[i] * Math.sqrt(g) + buf[n - fade + i] * Math.sqrt(1 - g);
  }
  const looped = buf.subarray(0, n - fade);

  // Normalize to the loudness neighborhood of the bridge's own procedural
  // beds (they peak ~9000), so the mixer's bedLevel gains keep their meaning,
  // then soft-clip the stragglers instead of wrapping.
  let sumSq = 0;
  for (let i = 0; i < looped.length; i++) sumSq += looped[i] * looped[i];
  const rms = Math.sqrt(sumSq / looped.length) || 1e-6;
  const scale = 2600 / rms;
  const out = new Int16Array(looped.length);
  for (let i = 0; i < looped.length; i++) {
    const s = looped[i] * scale;
    out[i] = Math.round(28000 * Math.tanh(s / 28000));
  }
  return out;
}
