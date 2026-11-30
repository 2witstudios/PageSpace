/**
 * Sealing a website login from the credential plane to ONE browser worker
 * (slice 4; ADR 0005 §10f). Crypto adapter over `node:crypto`; no I/O.
 *
 * The plane resolves a `password` account and the browser worker types it,
 * but the two cannot reach each other: the worker runs on a Sprite the web
 * process provisions and relays to; the plane sits on a private network. So
 * web carries the login between them — sealed, so web never holds it:
 *
 *   1. web asks the worker for a fill key (`fill-key`): the worker makes a
 *      fresh X25519 pair for this one fill, keeps the private half in memory
 *      (`fillId` → key, short-lived, single use) and answers the public half;
 *   2. web hands that public key to the plane with the signed grant; the plane
 *      resolves the password, and seals `FillPayload` to it (ephemeral-static
 *      X25519 → HKDF-SHA256 → AES-256-GCM, the `fillId` as associated data);
 *   3. web forwards the sealed blob in a signed `login` operation; the worker
 *      opens it with the one-time key, forgets the key, and fills.
 *
 * The payload carries the PLANE's stored origins, under AEAD: web cannot widen
 * where the worker will fill. It carries TOTP CODES for a short window, never
 * the seed. It expires (`exp`, plane clock) — a sealed login cannot be held
 * and used later even by the worker that could open it.
 *
 * Stated residual (ADR 0005 §10f): web chooses which public key it forwards,
 * and web provisions the worker. A compromised web process can therefore
 * substitute its own key and open the login — as it can already provision a
 * worker that runs code of its choosing. Sealing keeps the password off web's
 * code path, out of its memory, logs and transcripts; it is not a key
 * boundary against web itself.
 */
import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import type { TotpCode } from './totp';
import { isSessionAgent, type SessionAgent } from './session-agent';

export const FILL_SEAL_VERSION = 1;
const INFO_PREFIX = 'pagespace-browser-fill-v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
/** A full GCM tag only: a truncated tag is a weaker forgery bound. */
const TAG_BYTES = 16;
/** X25519 public keys are 32 bytes: 43 base64url characters. */
const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
export const FILL_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** A sealed login is far smaller; anything bigger is not one. */
export const MAX_SEALED_CIPHERTEXT_CHARS = 16_384;

/** What the plane seals: the login, where it may be typed, until when. */
export type FillPayload = {
  readonly v: typeof FILL_SEAL_VERSION;
  readonly fillId: string;
  /** The approved login origin; one of `allowedOrigins`. */
  readonly origin: string;
  /** The account's origins as the PLANE stores them. */
  readonly allowedOrigins: readonly string[];
  readonly username: string;
  readonly password: string;
  /** Codes for the current TOTP step and the next ones; `[]` when the account has no TOTP. */
  readonly totp: readonly TotpCode[];
  /** Plane clock; the worker refuses a payload past it. */
  readonly exp: number;
  /** The person this login was approved for (the grant's human): only they may take over a browser holding it. */
  readonly forUserId: string;
  /**
   * The agent this login was approved for (the grant's agent page, or the global assistant; slice 4c review M2): a
   * sign-in it leaves is saved for this agent only. Absent only from a plane that predates saved sign-ins — then the
   * worker saves nothing of it.
   */
  readonly forAgent?: SessionAgent;
  /**
   * The login account (the grant's `accountId`; delta N2): the browser remembers which logins it was signed in with, so
   * a sign-out, revoke or edit of THIS login ends it and nothing else. Absent only from an older plane — then any
   * sign-out ends the browser.
   */
  readonly accountId?: string;
};

/** The fill key a worker hands out: an id and the raw X25519 public key, base64url. */
export type FillSealKey = { readonly fillId: string; readonly publicKey: string };

export type SealedFill = {
  readonly v: typeof FILL_SEAL_VERSION;
  /** The plane's ephemeral X25519 public key, base64url. */
  readonly epk: string;
  readonly iv: string;
  readonly ct: string;
  readonly tag: string;
};

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const fromB64u = (text: string): Buffer => Buffer.from(text, 'base64url');

const rawPublicKey = (key: KeyObject): string => {
  const jwk = key.export({ format: 'jwk' });
  return typeof jwk.x === 'string' ? jwk.x : '';
};

const importPublicKey = (raw: string): KeyObject | null => {
  if (!PUBLIC_KEY_RE.test(raw)) return null;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });
  } catch {
    return null;
  }
};

const deriveKey = ({ shared, epk, recipient, id, info }: { readonly shared: Buffer; readonly epk: string; readonly recipient: string; readonly id: string; readonly info: string }): Buffer =>
  Buffer.from(hkdfSync('sha256', shared, Buffer.from(`${epk}.${recipient}`), Buffer.from(`${info}|${id}`), KEY_BYTES));

/**
 * The sealing core every purpose shares (a login to a worker, a saved session to a worker, a captured session to the
 * plane): ephemeral-static X25519 → HKDF-SHA256 → AES-256-GCM, `id` as associated data. `info` separates purposes, so a
 * blob sealed for one can never be opened as another.
 */
export function sealBox({ recipientPublicKey, id, info, plaintext }: { readonly recipientPublicKey: string; readonly id: string; readonly info: string; readonly plaintext: string }): SealedFill | null {
  const recipient = importPublicKey(recipientPublicKey);
  if (recipient === null || !FILL_ID_RE.test(id)) return null;
  const ephemeral = generateKeyPairSync('x25519');
  const epk = rawPublicKey(ephemeral.publicKey);
  const key = deriveKey({ shared: diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient }), epk, recipient: recipientPublicKey, id, info });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(id));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { v: FILL_SEAL_VERSION, epk, iv: b64u(iv), ct: b64u(ct), tag: b64u(cipher.getAuthTag()) };
}

/** Open what `sealBox` sealed for this purpose and id; null for anything that does not authenticate. */
export function openBox({ sealed, id, info, publicKey, privateKey, maxChars }: { readonly sealed: SealedFill; readonly id: string; readonly info: string; readonly publicKey: string; readonly privateKey: KeyObject; readonly maxChars: number }): string | null {
  const epk = importPublicKey(sealed.epk);
  if (epk === null || sealed.v !== FILL_SEAL_VERSION || sealed.ct.length > maxChars) return null;
  try {
    const key = deriveKey({ shared: diffieHellman({ privateKey, publicKey: epk }), epk: sealed.epk, recipient: publicKey, id, info });
    const decipher = createDecipheriv('aes-256-gcm', key, fromB64u(sealed.iv), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(fromB64u(sealed.tag));
    return Buffer.concat([decipher.update(fromB64u(sealed.ct)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** The raw X25519 public key of a private key, base64url (what a sealer is given). */
export function publicKeyOf(privateKey: KeyObject): string {
  return rawPublicKey(createPublicKey(privateKey));
}

export function isFillSealKey(value: unknown): value is FillSealKey {
  const key = value as Partial<FillSealKey> | null;
  return typeof key === 'object' && key !== null && typeof key.fillId === 'string' && FILL_ID_RE.test(key.fillId) && typeof key.publicKey === 'string' && PUBLIC_KEY_RE.test(key.publicKey);
}

/** A fresh one-time fill key: the worker keeps `privateKey`, hands out `key`. */
export function generateFillKey(): { readonly key: FillSealKey; readonly privateKey: KeyObject } {
  const pair = generateKeyPairSync('x25519');
  return { key: { fillId: randomBytes(18).toString('base64url'), publicKey: rawPublicKey(pair.publicKey) }, privateKey: pair.privateKey };
}

/** Seal one login to one fill key; null when the key is not an X25519 public key. */
export function sealFill({ to, payload }: { readonly to: FillSealKey; readonly payload: Omit<FillPayload, 'v' | 'fillId'> }): SealedFill | null {
  const body: FillPayload = { v: FILL_SEAL_VERSION, fillId: to.fillId, ...payload };
  return sealBox({ recipientPublicKey: to.publicKey, id: to.fillId, info: INFO_PREFIX, plaintext: JSON.stringify(body) });
}

const isPayload = (value: unknown, fillId: string): value is FillPayload => {
  const payload = value as Partial<FillPayload> | null;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    payload.v === FILL_SEAL_VERSION &&
    payload.fillId === fillId &&
    typeof payload.origin === 'string' &&
    Array.isArray(payload.allowedOrigins) &&
    payload.allowedOrigins.every((origin) => typeof origin === 'string') &&
    typeof payload.username === 'string' &&
    typeof payload.password === 'string' &&
    Array.isArray(payload.totp) &&
    payload.totp.every((code) => typeof code?.code === 'string' && typeof code.from === 'number' && typeof code.until === 'number') &&
    typeof payload.exp === 'number' &&
    typeof payload.forUserId === 'string' &&
    payload.forUserId.length > 0 &&
    (payload.forAgent === undefined || isSessionAgent(payload.forAgent)) &&
    (payload.accountId === undefined || (typeof payload.accountId === 'string' && payload.accountId.length > 0))
  );
};

/** Open a sealed login with the one-time key it was sealed to; null for anything that does not authenticate. */
export function openFill({ sealed, fillId, publicKey, privateKey }: { readonly sealed: SealedFill; readonly fillId: string; readonly publicKey: string; readonly privateKey: KeyObject }): FillPayload | null {
  const plain = openBox({ sealed, id: fillId, info: INFO_PREFIX, publicKey, privateKey, maxChars: MAX_SEALED_CIPHERTEXT_CHARS });
  if (plain === null) return null;
  try {
    const payload: unknown = JSON.parse(plain);
    return isPayload(payload, fillId) ? payload : null;
  } catch {
    return null;
  }
}
