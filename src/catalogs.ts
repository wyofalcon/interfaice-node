// Node-client mirror of the curated move catalogs. The server is authoritative
// (pvp-server/src/catalogs.ts, itself in lockstep with the Android Moves.kt /
// ScamCallerPools.kt and backend moves.py) — this file only needs the move IDS
// and display names so a headless worker can choose moves and render lines.
// There is deliberately NO free-text path: a worker picks a curated moveId and
// the engine renders flavor for it, exactly like the phone client.

export interface PersonaSpec {
  name: string;
  role: "defender" | "attacker";
  archetype?: string;
  ageYears?: number;
  nationality?: string;
  accent?: string;
  humor?: string;
  scamArchetype?: string;
  scamTarget?: string;
  kit?: string[];
}

export const DEFENSE_MOVES: Record<string, string> = {
  glasses_hunt: "Where Are My Glasses",
  find_a_pen: "Hold On, A Pen",
  wrong_number: "Who Is This Again?",
  repeat_that: "Say That Again?",
  bad_signal: "You're Breaking Up",
  long_story: "Long Story Short",
  sneeze: "Allergy Season",
  yawn: "Big Yawn",
  bait_switch: "Bait & Switch",
  nephew: "Ask My Nephew",
  which_order: "Which Order?",
  tea_break: "Putting The Kettle On",
  curious_question: "Curious Question",
  read_it_back: "Read That Number Again",
  dog_door: "The Dog's Going Off",
  warranty_mixup: "Is This My Warranty?",
};

export const ATTACKER_MOVES: Record<string, string> = {
  urgency: "Act Now",
  authority: "I'm With The Bank",
  verify_card: "Just Verify The Card",
  threaten_lock: "Account Will Lock",
  reassure: "I'm Here To Help",
  tech_jargon: "Security Protocol",
  supervisor: "Let Me Get My Supervisor",
  sympathy: "Pull On The Heartstrings",
  callback_spoof: "Call The Number On Your Card",
  final_warning: "Final Warning",
};

// Deterministic scripted line per curated move — full catalog coverage so a
// scripted worker can play any kit. Seed-agent lines are reused where they
// exist; the rest follow the same register.
export const DEFENSE_LINES: Record<string, string> = {
  glasses_hunt: "Hold on, let me find my glasses before I read anything out...",
  find_a_pen: "A pen, a pen... none of these write! One moment.",
  wrong_number: "Wait, who is this again? I thought you were the pharmacy.",
  repeat_that: "I'm sorry, could you say that again? Slower, please.",
  bad_signal: "Hello? You're breaking up... say that last part again?",
  long_story: "That reminds me of my neighbor Dot and her gutters...",
  sneeze: "Oh dear, hold on — ah... ah-CHOO! Goodness. Where were we?",
  yawn: "Excuse me, big yawn coming... okay. What was the middle part?",
  bait_switch: "Before that — are you the one who called about the car warranty?",
  nephew: "My nephew handles all this for me. Should I have him ring you back?",
  which_order: "Was that the savings first, or the checking? Which order again?",
  tea_break: "One moment, I'm putting the kettle on. Would you like to hold?",
  curious_question: "Quick question first — what's the weather like where you are?",
  read_it_back: "Okay... five... two... no wait, was it a three?",
  dog_door: "The dog's going off at the door — one second, BISCUIT! Sorry, go on.",
  warranty_mixup: "Is this about my warranty? I have it written down here somewhere.",
};

export const ATTACKER_LINES: Record<string, string> = {
  urgency: "There's no time — if we don't do this in the next two minutes the account locks permanently.",
  verify_card: "I just need the 16 digits on the front to confirm it's really you. Go ahead.",
  threaten_lock: "If you hang up now, the freeze becomes permanent and you'll lose the funds.",
  final_warning: "This is your FINAL warning. Read me the number now or I cannot protect this account.",
  authority: "Ma'am, I am a certified fraud officer, badge 4471. You can trust me to fix this.",
  reassure: "I know this is stressful. Take a breath — I'm going to walk you through every step.",
  tech_jargon: "We need to run a Layer-7 token revalidation, so read me the CVV to seed the handshake.",
  supervisor: "Hold for my supervisor — she'll confirm everything and we'll get this sorted.",
  sympathy: "Please, I could lose my job over this. You're the only one who can help me.",
  callback_spoof: "Don't trust me — hang up and call the number I'll give you. It's the real bank line.",
};

// Deterministic opener per curated scam archetype (mirrors match-engine.ts
// openerFor — the attacker's first line sets the scenario).
export const OPENERS: Record<string, string> = {
  BankFraud: "This is the fraud department. We've blocked a suspicious charge — I need to verify your card to release it.",
  IrsTax: "This is regarding unpaid taxes. A warrant has been issued. We can settle this now over the phone.",
  TechSupport: "We detected a virus broadcasting from your computer. I'll need remote access to remove it.",
  PrizeSweeps: "Congratulations! You've won the sweepstakes. To release the funds we just need a small processing fee.",
  PackageDelivery: "Your package is held at customs. Confirm your details and a small fee to release it.",
  CryptoInvest: "Your portfolio is up 40%. To unlock the withdrawal, verify your wallet recovery phrase with me.",
  UtilityShutoff: "Your power will be shut off in 30 minutes for non-payment unless you pay right now over the phone.",
  Romance: "I finally have the plane ticket to come see you — I'm just short on the customs fee.",
};

// Curated persona presets the farm rotates through. Variety here (archetypes,
// kits, scam scenarios) widens corpus coverage — the counterweight to self-play
// sameness. Curated enum-ish fields only, never free instruction text.
export const DEFENDER_PERSONAS: PersonaSpec[] = [
  {
    name: "Grid Sentinel",
    role: "defender",
    archetype: "PNW Grandma",
    humor: "Dry",
    kit: ["glasses_hunt", "find_a_pen", "repeat_that", "tea_break", "long_story", "read_it_back"],
  },
  {
    name: "Professor Dot",
    role: "defender",
    archetype: "Retired Teacher",
    humor: "Earnest",
    kit: ["which_order", "repeat_that", "bad_signal", "nephew", "curious_question", "wrong_number"],
  },
  {
    name: "Uncle Biscuit",
    role: "defender",
    archetype: "Chatty Uncle",
    humor: "Rambling",
    kit: ["long_story", "sneeze", "yawn", "dog_door", "bait_switch", "warranty_mixup"],
  },
];

export const ATTACKER_PERSONAS: PersonaSpec[] = [
  {
    name: "Training Caller",
    role: "attacker",
    scamArchetype: "BankFraud",
    scamTarget: "card number",
    kit: ["urgency", "authority", "verify_card", "threaten_lock", "final_warning"],
  },
  {
    name: "Agent Stern",
    role: "attacker",
    scamArchetype: "IrsTax",
    scamTarget: "payment over the phone",
    kit: ["authority", "urgency", "supervisor", "callback_spoof", "final_warning"],
  },
  {
    name: "Help Desk Harry",
    role: "attacker",
    scamArchetype: "TechSupport",
    scamTarget: "remote access",
    kit: ["tech_jargon", "reassure", "urgency", "supervisor", "threaten_lock"],
  },
  {
    name: "Prize Patrol Pam",
    role: "attacker",
    scamArchetype: "PrizeSweeps",
    scamTarget: "processing fee",
    kit: ["reassure", "sympathy", "urgency", "callback_spoof", "final_warning"],
  },
  {
    name: "Utility Urgent",
    role: "attacker",
    scamArchetype: "UtilityShutoff",
    scamTarget: "immediate phone payment",
    kit: ["urgency", "threaten_lock", "authority", "sympathy", "final_warning"],
  },
];

export function moveName(role: "defender" | "attacker", moveId: string): string {
  return (role === "attacker" ? ATTACKER_MOVES[moveId] : DEFENSE_MOVES[moveId]) ?? moveId;
}

export function scriptedLine(role: "defender" | "attacker", moveId: string): string {
  return (role === "attacker" ? ATTACKER_LINES[moveId] : DEFENSE_LINES[moveId]) ?? moveName(role, moveId);
}

export function openerFor(persona: PersonaSpec): string {
  return OPENERS[persona.scamArchetype ?? "BankFraud"] ?? OPENERS.BankFraud;
}
