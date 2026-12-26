/**
 * Earn an `env:bridge` socket token by proving possession of the machine key
 * (invariant 2: challenge / proof-of-possession, never a stored secret). The
 * token is short-lived (`getEnvBridgeTokenPolicy`, ten minutes) and is minted
 * FRESH for every socket connect — `ws-client.ts` calls this on each
 * (re)connect and never caches the result. `pagespace env token` is the
 * standalone form of the same round trip.
 */
import type { MachineHostCredential } from '../credentials/serialize.js';
import { encodeChallenge, type SignWithMachineKey } from './keypair.js';
import { assertSecureHost } from './secure-host.js';

type Fetch = typeof globalThis.fetch;

/** The longest one mint (both requests) may take: after sleep or a deploy a request can otherwise hang on a dead connection for minutes. */
export const MINT_TIMEOUT_MS = 20_000;

export interface MintBridgeTokenInput {
  readonly host: string;
  readonly credential: MachineHostCredential;
  readonly fetch: Fetch;
  readonly sign: SignWithMachineKey;
}

export interface MintedBridgeToken {
  readonly token: string;
  readonly expiresInMs: number;
  readonly envId: string;
}

export class BridgeTokenError extends Error {
  constructor(
    readonly stage: 'challenge' | 'redeem',
    message: string,
    readonly status?: number,
    /** The server's machine-readable `reason` (e.g. `not_found`), when it sent one. */
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'BridgeTokenError';
  }
}

/** The server's refusal: its machine-readable `reason` when it sent one, and a one-line text the user can act on (never the raw body). */
async function readRefusal(response: Response): Promise<{ reason: string | undefined; text: string }> {
  const body = (await response.json().catch(() => null)) as { reason?: unknown; error?: unknown } | null;
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  const shown = reason ?? (typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
  return { reason, text: `${shown} (HTTP ${response.status})` };
}

export async function refusalOf(response: Response): Promise<string> {
  return (await readRefusal(response)).text;
}

async function refused(stage: 'challenge' | 'redeem', prefix: string, response: Response): Promise<BridgeTokenError> {
  const { reason, text } = await readRefusal(response);
  return new BridgeTokenError(stage, `${prefix}: ${text}`, response.status, reason);
}

export async function postJson(fetch: Fetch, url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  // redirect: 'error' — a cross-origin 307/308 would forward the enrollmentId, nonce and machine signature to another origin, which could replay them (CWE-200).
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal });
}

export async function mintBridgeToken({ host, credential, fetch, sign }: MintBridgeTokenInput): Promise<MintedBridgeToken> {
  assertSecureHost(host);
  const { enrollmentId } = credential;
  const signal = AbortSignal.timeout(MINT_TIMEOUT_MS);
  const challengeResponse = await fetch(`${host}/api/env-bridge/token?enrollmentId=${encodeURIComponent(enrollmentId)}`, { headers: { accept: 'application/json' }, redirect: 'error', signal });
  if (!challengeResponse.ok) throw await refused('challenge', 'Challenge refused', challengeResponse);
  const challenge = (await challengeResponse.json()) as { nonce: string; expiresAt: string };

  const signature = sign(credential.privateKey, encodeChallenge({ nonce: challenge.nonce, enrollmentId, exp: Date.parse(challenge.expiresAt) }));
  const redeemResponse = await postJson(fetch, `${host}/api/env-bridge/token`, { enrollmentId, nonce: challenge.nonce, signature }, signal);
  if (!redeemResponse.ok) throw await refused('redeem', 'Token refused', redeemResponse);
  return (await redeemResponse.json()) as MintedBridgeToken;
}
