// E2E envelope for the concierge node-LM lane (2026-08-06 phase 2, DECISIONS
// [concierge] [nodes] [orchestrator] [privacy]). The device seals a scrubbed
// pilot payload FOR ONE NODE; the relay routes the sealed bytes and can read
// none of them. That is what makes the orchestrator content-blind: it holds
// assignment, timing, and sizes, never text.
//
// Shape: ECDH P-256 -> HKDF-SHA256 -> AES-256-GCM.
//   * P-256 rather than X25519 because WebCrypto ships it EVERYWHERE the PWA
//     runs (older Android WebViews and Safari still lack X25519), and the
//     lane must never silently fall back to plaintext.
//   * The device keypair is EPHEMERAL per call and the node keypair is
//     per-process, so nothing on disk decrypts a captured call, and a node
//     restart simply re-keys (the relay hands the device the new key).
//   * Two derived keys per session, one per direction (info strings below),
//     so a request key never decrypts a reply.
//   * A device-chosen binding string (call + turn) rides as AES-GCM additional
//     data in BOTH directions, so the relay can neither re-target a request at
//     another turn nor replay an earlier turn's reply as the answer to this
//     one. The device picks it because the device seals first (the relay's own
//     job id does not exist yet at sealing time).
//
// Honest bound, kept in code because copy must respect it: this protects the
// payload from the RELAY. It does not make node inference private (the node
// decrypts to generate, by construction), and because the node's public key
// reaches the device THROUGH the relay today, a malicious orchestrator could
// substitute its own key. Beta operators are named friends and the relay is
// ours; the fix (registry-attested node keys + VRF assignment) is rung 2 of
// the self-management ladder, armed at the first stranger GPU.
//
// LOCKSTEP: byte-identical copy at demo/pvp-node/src/lm-envelope.js (the node
// side of the same wire). tests/unit-lm-envelope.mjs asserts the two files
// match; edit both or neither.
//
// Pure WebCrypto, no DOM, no imports: runs in the PWA, in the Capacitor
// WebView, and under node for the unit checks.

export const LM_ENVELOPE_VERSION = 1;

const ENC = new TextEncoder();
const DEC = new TextDecoder();

// Fixed 16-byte HKDF salt. Both sides must derive the same key from the same
// shared secret, so the salt is a protocol constant, not a per-session value
// (per-direction separation comes from the info strings).
const HKDF_SALT = ENC.encode("interfaice-lm-v1");
const INFO_REQUEST = "interfaice-lm/request/v1";
const INFO_REPLY = "interfaice-lm/reply/v1";

const ECDH_PARAMS = { name: "ECDH", namedCurve: "P-256" };

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw new Error("WebCrypto unavailable: the node lane cannot run unsealed");
  return s;
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

export function b64encode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s);
}

export function b64decode(text) {
  const s = atob(String(text || ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** A node's serving keypair. The public half is published in the node's queue
 *  frame; the private half never leaves the process (and dies with it). */
export async function generateKeypair() {
  const pair = await subtle().generateKey(ECDH_PARAMS, false, ["deriveBits"]);
  const raw = await subtle().exportKey("raw", pair.publicKey);
  return { privateKey: pair.privateKey, publicKeyB64: b64encode(raw) };
}

async function importPublicKey(publicKeyB64) {
  return await subtle().importKey("raw", b64decode(publicKeyB64), ECDH_PARAMS, false, []);
}

async function deriveDirectionKeys(privateKey, peerPublicKey) {
  const bits = await subtle().deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256);
  const hkdf = await subtle().importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const derive = async (info) =>
    await subtle().deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: ENC.encode(info) },
      hkdf,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  return { request: await derive(INFO_REQUEST), reply: await derive(INFO_REPLY) };
}

// The binding string is per TURN while the key session is per CALL, so it is
// an argument here, never captured at session build time.
function sealer(key) {
  return async (payload, aad) => {
    const iv = randomBytes(12);
    const ct = await subtle().encrypt(
      { name: "AES-GCM", iv, additionalData: ENC.encode(String(aad || "")) },
      key,
      ENC.encode(JSON.stringify(payload)),
    );
    return { v: LM_ENVELOPE_VERSION, iv: b64encode(iv), ct: b64encode(ct) };
  };
}

function opener(key) {
  return async (envelope, aad) => {
    if (!envelope || envelope.v !== LM_ENVELOPE_VERSION) throw new Error("envelope version mismatch");
    const plain = await subtle().decrypt(
      { name: "AES-GCM", iv: b64decode(envelope.iv), additionalData: ENC.encode(String(aad || "")) },
      key,
      b64decode(envelope.ct),
    );
    return JSON.parse(DEC.decode(plain));
  };
}

/** The per-turn binding both sides pass as additional data. */
export function turnBinding(callSid, turnId) {
  return `${String(callSid || "")}|${String(turnId || "")}`;
}

/**
 * Device side. Makes an ephemeral keypair for this call, derives both
 * direction keys against the assigned node's published public key, and hands
 * back seal/open plus the ephemeral public key (`epk`) the node needs to
 * derive the same secret. One session per (call, node): a reassignment makes
 * a new one, which is also a fresh ephemeral key.
 */
export async function createRequesterSession(nodePublicKeyB64) {
  const pair = await subtle().generateKey(ECDH_PARAMS, false, ["deriveBits"]);
  const raw = await subtle().exportKey("raw", pair.publicKey);
  const keys = await deriveDirectionKeys(pair.privateKey, await importPublicKey(nodePublicKeyB64));
  return {
    epk: b64encode(raw),
    seal: sealer(keys.request),
    open: opener(keys.reply),
  };
}

/**
 * Node side. Derives the same two keys from this node's private key and the
 * device's ephemeral public key, so it opens requests and seals replies.
 */
export async function createNodeSession(privateKey, requesterEpkB64) {
  const keys = await deriveDirectionKeys(privateKey, await importPublicKey(requesterEpkB64));
  return {
    open: opener(keys.request),
    seal: sealer(keys.reply),
  };
}
