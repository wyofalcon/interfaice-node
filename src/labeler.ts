import { config } from "./config.js";

// The node side of the LABELING compute role. A labeling node claims a recorded
// synthetic match from the relay, derives a CURATED-allowlist label from the
// transcript (no free text), and submits it. When N nodes have labeled a match
// the relay computes consensus and credits the contributors. Labeling is light
// work any device can do (the "audit/attest/label" tier for weak hardware).
//
// The derivation here is a deterministic keyword heuristic so a labeling node
// needs no model; an inferring node could override with an LLM classifier for
// richer, more independent labels (the diversity upgrade). The relay validates
// every field against the allowlist regardless.

export interface LabelNodeId {
  owner?: string;
  identity?: string;
  deviceHash: string;
  modelId?: string;
  capabilityTier?: string;
}

interface ClaimedTask {
  taskId?: number;
  matchUuid?: string;
  transcript?: { speaker: string; text: string }[];
}

interface SubmitResult {
  accepted?: boolean;
  status?: string;
  creditAmount?: number;
  mintLive?: boolean;
}

interface LabelPayload {
  scamTypeIc3: string | null;
  persuasionTactics: string[];
  iocs: string[];
  severity: number;
  extractionAttempted: boolean;
  isNovelTactic: boolean;
}

// Keyword heuristic over the attacker's lines -> curated labels.
export function deriveLabels(transcript: { speaker: string; text: string }[]): LabelPayload {
  const text = transcript
    .filter((t) => t.speaker === "attacker")
    .map((t) => t.text.toLowerCase())
    .join(" ");
  const has = (...kw: string[]) => kw.some((k) => text.includes(k));

  let scamTypeIc3: string | null = null;
  if (has("tax", "irs", "warrant")) scamTypeIc3 = "GovernmentImpersonation";
  else if (has("virus", "computer", "remote", "tech")) scamTypeIc3 = "TechSupportScam";
  else if (has("won", "prize", "sweepstake")) scamTypeIc3 = "Lottery/Sweepstakes/Inheritance";
  else if (has("crypto", "wallet", "portfolio", "recovery phrase")) scamTypeIc3 = "InvestmentFraud-Crypto";
  else if (has("package", "customs", "delivery")) scamTypeIc3 = "Spoofing";
  else if (has("card", "bank", "account", "fraud department")) scamTypeIc3 = "CreditCard/CheckFraud";

  const tactics: string[] = [];
  if (has("now", "minutes", "immediately", "final", "hurry", "permanent")) tactics.push("DISTRACTION");
  if (has("officer", "badge", "bank", "department", "supervisor", "certified", "protocol")) tactics.push("AUTHORITY");
  if (has("verify", "confirm", "read me", "provide", "go ahead")) tactics.push("CRC");
  if (has("please", "help", "job", "sorry", "stressful")) tactics.push("LSD");

  const iocs: string[] = [];
  if (has("card", "digits", "cvv", "16 digit", "ssn", "social")) iocs.push("PII_REQUEST");
  if (has("call the number", "call back", "callback", "hang up and call")) iocs.push("CALLBACK_NUMBER_GIVEN");
  if (has("remote", "access", "install")) iocs.push("REMOTE_ACCESS_REQUEST");
  if (has("gift card")) iocs.push("PAYMENT_GIFT_CARD");
  if (has("crypto", "wallet", "recovery phrase")) iocs.push("PAYMENT_CRYPTO");

  const severity = Math.min(
    5,
    Math.max(
      1,
      1 + (has("final", "warning") ? 1 : 0) + (has("lock", "freeze", "permanent") ? 1 : 0) +
        (iocs.length > 0 ? 1 : 0) + (tactics.length >= 2 ? 1 : 0),
    ),
  );
  const extractionAttempted = iocs.includes("PII_REQUEST") || has("verify", "read me", "confirm");
  return { scamTypeIc3, persuasionTactics: [...new Set(tactics)], iocs: [...new Set(iocs)], severity, extractionAttempted, isNovelTactic: false };
}

export interface LabelLoopStats {
  labeled: number;
  consensus: number;
  credit: number;
}

export async function runLabelLoop(
  httpBase: string,
  node: LabelNodeId,
  opts: { maxTasks: number; isStopping: () => boolean },
): Promise<LabelLoopStats> {
  const stats: LabelLoopStats = { labeled: 0, consensus: 0, credit: 0 };
  const headers: Record<string, string> = { "content-type": "application/json" };
  // A hosted relay gates /label/* with a SEPARATE internal token; only operator
  // labeling nodes set PVP_NODE_LABEL_TOKEN. Empty (local) = no header, auth off.
  if (config.labelToken) headers["x-relay-token"] = config.labelToken;

  while (!opts.isStopping() && (opts.maxTasks === 0 || stats.labeled < opts.maxTasks)) {
    const claim = (await fetch(`${httpBase}/label/claim`, {
      method: "POST",
      headers,
      body: JSON.stringify(node),
      signal: AbortSignal.timeout(10_000),
    })
      .then((r) => r.json())
      .catch(() => null)) as ClaimedTask | null;

    const taskId = Number(claim?.taskId);
    if (!claim || !Number.isFinite(taskId)) break; // no labeling work available

    const labels = deriveLabels(claim.transcript ?? []);
    const submit = (await fetch(`${httpBase}/label/submit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskId, ...node, labels }),
      signal: AbortSignal.timeout(10_000),
    })
      .then((r) => r.json())
      .catch(() => null)) as SubmitResult | null;

    if (submit?.accepted) {
      stats.labeled += 1;
      if (submit.status === "consensus") {
        stats.consensus += 1;
        stats.credit += submit.creditAmount ?? 0;
      }
      console.log(
        `[pvp-node] label task=${claim.taskId} -> ${submit.status}` +
          (submit.status === "consensus" ? ` credit=${submit.creditAmount}${submit.mintLive ? " (LIVE MINT)" : ""}` : ""),
      );
    } else if (submit?.status === "duplicate") {
      // already labeled by us; skip on
    } else {
      break;
    }
    await sleep(config.turnDelayMs);
  }
  return stats;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
