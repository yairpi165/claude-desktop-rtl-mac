'use strict';
// Phone-signed answers to Code-tab permission prompts (Vela OSS permission relay, vela-oss
// `tooling/scripts/permissionRelay.ts`). The relay lists open prompts and, after Yair signs a card in
// Vela, asks the tap to answer ONE prompt. The tap does not trust the relay: an answer is refused unless
//   - the caller is the dispatcher (its 0600 secret), AND
//   - the prompt's session is in the company CEO's registry lineage (`COMPANY_CEO_ID`, compiled; tap.js), AND
//   - Yair's signature (owner approval contract v1, ECDSA P-256 / SHA-256, DER) verifies with the pinned
//     key compiled into this build (`approval-pin.js`, fingerprint recomputed; no config key or outside
//     file can replace it), AND
//   - the signed payload names this session and prompt and carries the SHA-256 of the LIVE prompt
//     (session, prompt id, tool, exact input), so a signature never answers another prompt or a changed one.
// "allow" answers once (never Desktop's "always"); a standing rule goes through a signed policy pull request.

const crypto = require('node:crypto');

const MESSAGE_VERSION = 'vela-owner-approval/v1';
const PROMPT_PAYLOAD = 'vela-permission-prompt/v1';
const CLOCK_SLACK_MS = 120000;
/** Longest card window the tap accepts (the relay asks for 15 minutes). */
const MAX_WINDOW_MS = 3600000;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** JSON with object keys sorted at every level (same bytes as `canonicalJson` in permissionRelay.ts). */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** The prompt's identity: session, prompt id, tool and exact input. */
function promptDigest(prompt) {
  return sha256Hex(canonicalJson({ session: prompt.sessionId, request: prompt.requestId, tool: prompt.toolName, input: prompt.input === undefined ? null : prompt.input }));
}

function canonicalMessage(f) {
  return Buffer.from(
    [
      MESSAGE_VERSION,
      `request:${String(f.requestId).toLowerCase()}`,
      `key:${f.keyFingerprint}`,
      `decision:${f.decision}`,
      `payload-sha256:${f.payloadSha256}`,
      `text-sha256:${f.textSha256}`,
      `created:${String(f.createdAt)}`,
      `expires:${String(f.expiresAt)}`,
      `ts:${String(f.ts)}`,
    ].join('\n'),
    'utf8',
  );
}

function verifySignature(spkiBase64, message, signatureBase64) {
  const signature = Buffer.from(signatureBase64, 'base64');
  if (signature.length < 8 || signature[0] !== 0x30 || signature[1] !== signature.length - 2) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spkiBase64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || !key.asymmetricKeyDetails || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') return false;
    return crypto.verify('sha256', message, { key, dsaEncoding: 'der' }, signature);
  } catch {
    return false;
  }
}

/** The registry root whose lineage may have its prompts listed and answered (vela-oss `permissionRelay.ts` COMPANY_CEO_ID). */
const COMPANY_CEO_ID = 'hermes:oss-ceo';

/** A pin `{ spki, fingerprint }` when it is consistent (fingerprint = SHA-256 of the SPKI), else null (every answer is refused). */
function checkPin(raw) {
  try {
    if (!raw || typeof raw.spki !== 'string' || typeof raw.fingerprint !== 'string') return null; // null = no key pinned
    if (sha256Hex(Buffer.from(raw.spki, 'base64')) !== raw.fingerprint) return null;
    return { spki: raw.spki, fingerprint: raw.fingerprint };
  } catch {
    return null;
  }
}

/** The key compiled into this build (`approval-pin.js`), checked. */
function compiledPin() {
  try {
    return checkPin(require('./approval-pin.js'));
  } catch {
    return null;
  }
}

const isInt = (value) => typeof value === 'number' && Number.isSafeInteger(value);

/**
 * Checks one signed answer against the live prompt. Returns null when it may be applied, else the reason.
 * `approval`: { requestId, title, text, payload, createdAt, expiresAt, decision: { decision, ts, keyFingerprint, signature } }.
 */
function refusal({ approval, decision, prompt, pin, now, used }) {
  if (!pin) return 'no pinned approval key';
  if (decision !== 'allow' && decision !== 'deny') return 'decision must be allow or deny';
  if (!approval || typeof approval !== 'object') return 'no signed approval';
  const { requestId, title, text, payload, createdAt, expiresAt } = approval;
  const signed = approval.decision || {};
  if (typeof requestId !== 'string' || !/^[0-9a-f-]{8,64}$/i.test(requestId)) return 'bad request id';
  if (typeof title !== 'string' || typeof text !== 'string' || typeof payload !== 'string') return 'title, text and payload are required';
  if (!isInt(createdAt) || !isInt(expiresAt) || !isInt(signed.ts)) return 'bad timestamps';
  if (expiresAt <= createdAt || expiresAt - createdAt > MAX_WINDOW_MS) return 'window too long';
  if (signed.ts < createdAt - CLOCK_SLACK_MS || signed.ts > expiresAt) return 'ts outside the window';
  if (now > expiresAt) return 'expired';
  if (signed.keyFingerprint !== pin.fingerprint) return 'signed by a key that is not the pinned one';
  if (typeof signed.signature !== 'string') return 'no signature';
  const lines = payload.split('\n');
  if (lines[0] !== PROMPT_PAYLOAD) return 'not a permission-prompt payload';
  if (lines[1] !== `session:${prompt.sessionId}` || lines[2] !== `request:${prompt.requestId}`) return 'payload names another prompt';
  if (lines[3] !== `tool:${prompt.toolName}`) return 'payload names another tool';
  if (lines[4] !== `prompt-sha256:${promptDigest(prompt)}`) return 'prompt changed since it was signed';
  const want = decision === 'allow' ? 'approve' : 'deny';
  if (signed.decision !== want) return `signed decision is ${String(signed.decision)}, not ${want}`;
  const message = canonicalMessage({
    requestId,
    keyFingerprint: pin.fingerprint,
    decision: want,
    payloadSha256: sha256Hex(payload),
    textSha256: sha256Hex(`${title}\n${text}`),
    createdAt,
    expiresAt,
    ts: signed.ts,
  });
  if (!verifySignature(pin.spki, message, signed.signature)) return 'signature does not verify with the pinned key';
  if (used.has(requestId.toLowerCase())) return 'approval already used';
  return null;
}

module.exports = { canonicalJson, promptDigest, canonicalMessage, verifySignature, checkPin, compiledPin, refusal, COMPANY_CEO_ID, sha256Hex, PROMPT_PAYLOAD, MAX_WINDOW_MS };
