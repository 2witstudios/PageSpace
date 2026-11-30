/**
 * Sealing a saved login session in both directions (slice 4c; ADR 0005 §10h). Crypto adapter over the shared
 * `sealBox` core (`fill-seal.ts`); no I/O.
 *
 * CAPTURE (worker → plane). After an approved sign-in the browser worker reads its context's storage state, keeps
 * only the login account's sites (`filterStorageStateToSites`, over the sites the PLANE sealed into that login), and
 * seals it to the plane's CAPTURE key. Web relays the blob to the plane's `sessionPut`, which opens it, filters it to
 * the account's stored sites again, and stores it as the `session` kind. The capture key is derived from the plane's
 * existing write-digest secret (HKDF, its own label), so it needs no new secret and never leaves the plane; web is
 * handed its PUBLIC half. The account id is the associated data: a capture sealed for one account opens for no other.
 *
 * RESTORE (plane → worker). Exactly the fill path's shape: the worker's one-time fill key, a short expiry, the
 * plane's stored sites — and the person and agent the session belongs to, which the worker records as it does a login's.
 *
 * Stated residual (as for logins, §10f): web chooses the keys it forwards and provisions the worker.
 */
import { createPrivateKey, hkdfSync, type KeyObject } from 'node:crypto';
import { openBox, publicKeyOf, sealBox, type FillSealKey, type SealedFill } from './fill-seal';
import { isBrowserStorageState, MAX_SESSION_STATE_BYTES, type BrowserStorageState } from './session-state';
import { isSessionAgent, type SessionAgent } from './session-agent';

const RESTORE_INFO = 'pagespace-browser-session-v1';
const CAPTURE_INFO = 'pagespace-browser-capture-v1';
const CAPTURE_KEY_LABEL = 'pagespace-browser-capture-key-v1';
export const SESSION_SEAL_VERSION = 1;
/** A sealed session is at most the state cap, base64url-expanded, with room for its envelope. */
export const MAX_SESSION_SEALED_CHARS = Math.ceil((MAX_SESSION_STATE_BYTES * 4) / 3) + 8_192;
/** PKCS#8 DER prefix of a raw 32-byte X25519 private key (RFC 8410). */
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

/** What the plane seals for the worker to restore. */
export type SessionRestorePayload = {
  readonly v: typeof SESSION_SEAL_VERSION;
  readonly fillId: string;
  readonly kind: 'session';
  /** The site the session is restored for; one of `allowedOrigins`. */
  readonly origin: string;
  /** The session account's sites as the PLANE stores them. */
  readonly allowedOrigins: readonly string[];
  readonly state: BrowserStorageState;
  /** Plane clock: the worker refuses a payload past it. */
  readonly exp: number;
  /** The person it belongs to: only their turns restore it, only they may take over a browser holding it. */
  readonly forUserId: string;
  /** The agent it belongs to (the plane-held binding): recorded with the sign-in, so a capture of it stays this agent's. */
  readonly forAgent: SessionAgent;
  /** When the saved sign-in ends (the plane's `notAfter`): the worker starts a fresh browser rather than stay signed in past it. */
  readonly signedInUntil: number;
  /** The login it was saved from (delta N2): a sign-out, revoke or edit of that login ends the browser holding it. */
  readonly loginAccountId: string;
};

/** What the worker seals for the plane after a sign-in. */
export type SessionCapturePayload = {
  readonly v: typeof SESSION_SEAL_VERSION;
  readonly kind: 'session-capture';
  /** The session account the plane stores it under (the associated data too). */
  readonly accountId: string;
  /** The person whose login the worker typed (the login's sealed `forUserId`). */
  readonly forUserId: string;
  /** The agent whose run typed the login (the login's sealed `forAgent`): the saved sign-in is that agent's only. */
  readonly forAgent: SessionAgent;
  /** The sites the worker kept it to: the login's PLANE-sealed sites. */
  readonly allowedOrigins: readonly string[];
  readonly state: BrowserStorageState;
  readonly capturedAt: number;
};

/** The plane's capture key as web and the worker see it. `keyId` names it so a rotated key is told apart. */
export type CaptureSealKey = { readonly keyId: string; readonly publicKey: string };

/** The plane's capture key pair, derived from its write-digest secret (deterministic, so every replica agrees). */
export function deriveCaptureKey(secret: Uint8Array): { readonly key: CaptureSealKey; readonly privateKey: KeyObject } {
  const raw = Buffer.from(hkdfSync('sha256', Buffer.from(secret), Buffer.from('pagespace-credential-plane'), Buffer.from(CAPTURE_KEY_LABEL), 32));
  const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
  const publicKey = publicKeyOf(privateKey);
  return { key: { keyId: `ck_${publicKey.slice(0, 16)}`, publicKey }, privateKey };
}

const stringList = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

export function sealSessionRestore({ to, payload }: { readonly to: FillSealKey; readonly payload: Omit<SessionRestorePayload, 'v' | 'fillId' | 'kind'> }): SealedFill | null {
  const body: SessionRestorePayload = { v: SESSION_SEAL_VERSION, fillId: to.fillId, kind: 'session', ...payload };
  return sealBox({ recipientPublicKey: to.publicKey, id: to.fillId, info: RESTORE_INFO, plaintext: JSON.stringify(body) });
}

export function openSessionRestore({ sealed, fillId, publicKey, privateKey }: { readonly sealed: SealedFill; readonly fillId: string; readonly publicKey: string; readonly privateKey: KeyObject }): SessionRestorePayload | null {
  const plain = openBox({ sealed, id: fillId, info: RESTORE_INFO, publicKey, privateKey, maxChars: MAX_SESSION_SEALED_CHARS });
  if (plain === null) return null;
  try {
    const payload = JSON.parse(plain) as Partial<SessionRestorePayload> | null;
    const ok =
      typeof payload === 'object' &&
      payload !== null &&
      payload.v === SESSION_SEAL_VERSION &&
      payload.kind === 'session' &&
      payload.fillId === fillId &&
      typeof payload.origin === 'string' &&
      stringList(payload.allowedOrigins) &&
      isBrowserStorageState(payload.state) &&
      typeof payload.exp === 'number' &&
      typeof payload.forUserId === 'string' &&
      payload.forUserId.length > 0 &&
      isSessionAgent(payload.forAgent) &&
      typeof payload.signedInUntil === 'number' &&
      Number.isFinite(payload.signedInUntil) &&
      typeof payload.loginAccountId === 'string' &&
      payload.loginAccountId.length > 0;
    return ok ? (payload as SessionRestorePayload) : null;
  } catch {
    return null;
  }
}

export function sealSessionCapture({ to, payload }: { readonly to: CaptureSealKey; readonly payload: Omit<SessionCapturePayload, 'v' | 'kind'> }): SealedFill | null {
  const body: SessionCapturePayload = { v: SESSION_SEAL_VERSION, kind: 'session-capture', ...payload };
  return sealBox({ recipientPublicKey: to.publicKey, id: payload.accountId, info: CAPTURE_INFO, plaintext: JSON.stringify(body) });
}

export function openSessionCapture({ sealed, accountId, key }: { readonly sealed: SealedFill; readonly accountId: string; readonly key: { readonly key: CaptureSealKey; readonly privateKey: KeyObject } }): SessionCapturePayload | null {
  const plain = openBox({ sealed, id: accountId, info: CAPTURE_INFO, publicKey: key.key.publicKey, privateKey: key.privateKey, maxChars: MAX_SESSION_SEALED_CHARS });
  if (plain === null) return null;
  try {
    const payload = JSON.parse(plain) as Partial<SessionCapturePayload> | null;
    const ok =
      typeof payload === 'object' &&
      payload !== null &&
      payload.v === SESSION_SEAL_VERSION &&
      payload.kind === 'session-capture' &&
      payload.accountId === accountId &&
      typeof payload.forUserId === 'string' &&
      payload.forUserId.length > 0 &&
      isSessionAgent(payload.forAgent) &&
      stringList(payload.allowedOrigins) &&
      isBrowserStorageState(payload.state) &&
      typeof payload.capturedAt === 'number';
    return ok ? (payload as SessionCapturePayload) : null;
  } catch {
    return null;
  }
}
