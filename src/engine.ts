import { config, type CapabilityTier } from "./config.js";
import { moveName, openerFor, scriptedLine, type PersonaSpec } from "./catalogs.js";

// Renders the natural-language line for a chosen curated move. Two engines:
//
//   ScriptedEngine — deterministic catalog lines, zero dependencies. Runs on
//     literally any spare device. canInferOnDevice=false (no inference claim,
//     so the seat is attested for provenance but is never a mint candidate).
//   OllamaEngine — local inference against an Ollama daemon. The system prompts
//     mirror pvp-server/src/seed-agent.ts: the attacker stays a SANDBOXED
//     time-waster drill, hard-constrained to one short in-character line, never
//     real PII or a usable script. Falls back to the scripted line on any error.

export interface TurnContext {
  persona: PersonaSpec;
  role: "defender" | "attacker";
  moveId: string;
  lastOpponentText: string | null;
  isOpener: boolean;
}

export interface LineEngine {
  readonly kind: "scripted" | "ollama";
  readonly modelId: string;
  readonly infers: boolean;
  // Auto-detected compute tier + warm-up throughput (slice 2). The relay uses
  // these to scale the mint amount to this device's compute. Undefined until a
  // warm-up benchmark runs (scripted engines never infer, so they stay unset).
  readonly capabilityTier?: CapabilityTier;
  readonly benchmarkTokensPerSec?: number;
  renderLine(ctx: TurnContext): Promise<string>;
  /** Optional: serve one prioritized chat job (relay chat_job). The system
   *  prompt is ALWAYS the relay's curated pack, never requester text. Only
   *  engines that really infer implement it; scripted stays undefined, so the
   *  worker never offers chatCapable on a scripted node. */
  chatCompletion?(args: {
    system: string;
    messages: { role: "user" | "assistant"; text: string }[];
    maxTokens: number;
    /** Optional constrained decoding: "json" or a JSON schema object, passed
     *  to Ollama's `format`. The Faice assistant's plan job sends its plan
     *  schema (2026-08-18); a chat/voice turn sends nothing. */
    format?: "json" | Record<string, unknown>;
  }): Promise<string>;
}

export class ScriptedEngine implements LineEngine {
  readonly kind = "scripted" as const;
  readonly modelId = "scripted";
  readonly infers = false;

  async renderLine(ctx: TurnContext): Promise<string> {
    if (ctx.role === "attacker" && ctx.isOpener) return openerFor(ctx.persona);
    return scriptedLine(ctx.role, ctx.moveId);
  }
}

export class OllamaEngine implements LineEngine {
  readonly kind = "ollama" as const;
  readonly infers = true;
  private readonly fallback = new ScriptedEngine();
  private _benchmarkTokensPerSec?: number;
  private _capabilityTier?: CapabilityTier;

  constructor(readonly modelId: string, private readonly baseUrl: string) {}

  get benchmarkTokensPerSec(): number | undefined {
    return this._benchmarkTokensPerSec;
  }
  get capabilityTier(): CapabilityTier | undefined {
    return this._capabilityTier;
  }

  // One-time warm-up: generate a short sample, measure decode throughput
  // (tokens/sec), and map it to a compute tier. The relay scales the mint amount
  // by this tier; a declared PVP_NODE_TIER overrides it. Best-effort: on any
  // failure the tier stays undefined and the server falls back to measured
  // per-turn latency. Run once at startup, before the first match.
  async warmup(): Promise<void> {
    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.modelId,
          stream: false,
          messages: [{ role: "user", content: "Say a short friendly hello." }],
          options: { num_predict: 48, temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(config.ollamaTimeoutMs),
      });
      if (!res.ok) return;
      const body = (await res.json()) as { eval_count?: number; eval_duration?: number };
      // Ollama returns eval_count (tokens generated) + eval_duration (ns).
      if (body.eval_count && body.eval_duration && body.eval_duration > 0) {
        const tps = body.eval_count / (body.eval_duration / 1e9);
        this._benchmarkTokensPerSec = Math.round(tps * 10) / 10;
        this._capabilityTier = tierFromTokensPerSec(tps);
      }
    } catch {
      // leave undefined
    }
  }

  async renderLine(ctx: TurnContext): Promise<string> {
    try {
      const out = await this.chat(ctx);
      const cleaned = cleanLine(out);
      if (cleaned.length > 0) return cleaned;
    } catch {
      // fall through to scripted
    }
    return this.fallback.renderLine(ctx);
  }

  private async chat(ctx: TurnContext): Promise<string> {
    const name = moveName(ctx.role, ctx.moveId);
    const system =
      ctx.role === "attacker"
        ? `You roleplay a SANDBOXED training "scam caller" in an anti-fraud game. This is a synthetic drill: the target is a fake vault of fake money and fake PII, nothing real. Stay strictly in character as a pushy ${ctx.persona.scamArchetype ?? "bank fraud"} caller. Output ONE short spoken line (max 2 sentences) that performs the tactic "${name}". Never produce real account numbers, real PII, or instructions that would work outside this game. No stage directions, just the line.`
        : `You roleplay a friendly, easily-distracted person fending off a scam caller in an anti-fraud game, wasting their time without ever surrendering the fake secret. Stay in character (${ctx.persona.archetype ?? "a chatty grandparent"}). Output ONE short spoken line (max 2 sentences) that performs the stalling tactic "${name}". No stage directions, just the line.`;

    const user = ctx.lastOpponentText
      ? `They just said: "${ctx.lastOpponentText}". Respond with your "${name}" line.`
      : `Open the conversation with your "${name}" line.`;

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.modelId,
        stream: false,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        options: { num_predict: 90, temperature: 0.8 },
      }),
      signal: AbortSignal.timeout(config.ollamaTimeoutMs),
    });
    if (!res.ok) throw new Error(`ollama http ${res.status}`);
    const body = (await res.json()) as { message?: { content?: string } };
    return body.message?.content ?? "";
  }

  // Prioritized chat serving (relay chat_job). Non-streaming: Ollama answers
  // fast enough on an operated box that the requester-side spinner suffices.
  async chatCompletion(args: {
    system: string;
    messages: { role: "user" | "assistant"; text: string }[];
    maxTokens: number;
    format?: "json" | Record<string, unknown>;
  }): Promise<string> {
    const messages = [
      { role: "system", content: args.system.slice(0, 8000) },
      ...args.messages.map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        // 800 is a SAFETY BOUND, not a budget: the client owns the briefing
        // window (pilot.js PILOT_NODE_TURN_CHARS = 600). The old 500 silently
        // re-cut lines below the client's own cap — the device-era artifact,
        // found 2026-08-14 when the shared 8/300 budget was split per lane.
        content: String(m.text ?? "").slice(0, 800),
      })),
    ];
    // Generation options. These were pinned literals here until 2026-08-17;
    // they moved to config.ts (PVP_NODE_LM_*) so the ops Model tuner can tune
    // the node model between bench rounds without a code edit. The DEFAULTS in
    // config.ts are the same values that were pinned here, and the reasoning
    // that set them lives with them there — keep_alive because a cold 8B load
    // is ~15s against the phone's 4s turn deadline, num_ctx because an
    // overflowing prompt is truncated head-first and silently eats the system
    // prompt. The three sampling knobs are sent ONLY when set above 0, so an
    // untouched node generates exactly as it did before.
    const options: Record<string, number> = {
      num_predict: Math.min(config.lmNumPredictMax, Math.max(16, args.maxTokens)),
      temperature: config.lmTemperature,
      num_ctx: config.lmNumCtx,
    };
    if (config.lmTopP > 0) options.top_p = config.lmTopP;
    if (config.lmTopK > 0) options.top_k = config.lmTopK;
    if (config.lmRepeatPenalty > 0) options.repeat_penalty = config.lmRepeatPenalty;

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: this.modelId,
        stream: false,
        messages,
        keep_alive: config.lmKeepAlive,
        options,
        // Constrained decoding when the job asks for it (the assistant plan
        // job). Absent for every other job, so a voice/chat turn is unchanged.
        ...(args.format ? { format: args.format } : {}),
        // Thinking off for the families that think (config.lmThink): a
        // thinking model given a 320-token plan budget returns nothing.
        ...(thinkOff(this.modelId) ? { think: false } : {}),
      }),
      signal: AbortSignal.timeout(config.ollamaTimeoutMs),
    });
    if (!res.ok) throw new Error(`ollama http ${res.status}`);
    const body = (await res.json()) as { message?: { content?: string } };
    const text = body.message?.content ?? "";
    return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim().slice(0, 4000);
  }
}

/** Whether to send Ollama `think:false` for this model (config.lmThink).
 *  "auto" = only the families known to think; "off" = always; "leave" = never. */
const THINKING_FAMILIES = /^(qwen3|deepseek-r1|gpt-oss|magistral|qwq)\b/i;
export function thinkOff(modelId: string): boolean {
  if (config.lmThink === "leave") return false;
  if (config.lmThink === "off") return true;
  return THINKING_FAMILIES.test(String(modelId || "").trim());
}

// Strip reasoning tags, stage directions, and wrapper quotes; collapse to one
// short spoken line within the server's 2000-char turn schema.
function cleanLine(raw: string): string {
  let s = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/\*[^*]*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s.slice(0, 1900);
}

/** Map measured decode throughput (tokens/sec) to a coarse compute tier. Used
 *  only when the node did not declare PVP_NODE_TIER. Thresholds are rough (a
 *  ~1-3B model on the tier's typical hardware, per project-ondevice-model-
 *  capability-2026); the relay's latency cross-check is the anti-spoof. */
export function tierFromTokensPerSec(tps: number): CapabilityTier {
  if (tps >= 80) return "t4"; // 24GB+ GPU
  if (tps >= 40) return "t3"; // 12-16GB GPU
  if (tps >= 15) return "t2"; // strong desktop CPU
  if (tps >= 5) return "t1"; // flagship phone class
  return "t0"; // weak / audit-attest floor
}

/** Pick the engine: explicit choice, or auto-detect a reachable Ollama daemon
 *  that has the configured model pulled. Anything else => scripted. An inferring
 *  engine runs a one-time warm-up benchmark so the relay can scale its mint. */
export async function resolveEngine(): Promise<LineEngine> {
  if (config.engine === "scripted") return new ScriptedEngine();

  const available = await ollamaHasModel(config.ollamaUrl, config.ollamaModel);
  if (available) {
    const engine = new OllamaEngine(config.ollamaModel, config.ollamaUrl);
    await engine.warmup();
    return engine;
  }

  if (config.engine === "ollama") {
    throw new Error(
      `PVP_NODE_ENGINE=ollama but ${config.ollamaUrl} is unreachable or model "${config.ollamaModel}" is not pulled (try: ollama pull ${config.ollamaModel})`,
    );
  }
  return new ScriptedEngine();
}

async function ollamaHasModel(baseUrl: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return false;
    const body = (await res.json()) as { models?: { name?: string }[] };
    const names = (body.models ?? []).map((m) => m.name ?? "");
    // "gemma3:1b" matches "gemma3:1b"; bare "gemma3" matches any tag of it.
    return names.some((n) => n === model || n.startsWith(`${model}:`));
  } catch {
    return false;
  }
}
