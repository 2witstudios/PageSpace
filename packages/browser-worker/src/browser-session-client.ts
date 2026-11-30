/**
 * The web server's side of a browser session: find or provision it on the
 * substrate, sign one instruction per request, send it, meter the session's
 * life, and destroy idle sessions. Adapter only — the substrate, the signer
 * and the meter are injected; the decisions (instruction shape, who may
 * issue what) live in the worker's pure modules, which refuse anything this
 * client gets wrong.
 *
 * Metering (S3 R14): a session is a billable machine like a sandbox. The
 * meter places a hold for the paying principal BEFORE the substrate is asked
 * for anything. While the session lives it is settled every
 * `settleIntervalMs` at its real shape and a fresh hold is taken; a refused
 * fresh hold ends the session. The rest is settled when it ends. A refused
 * hold is a refused session, never an unmetered one.
 *
 * Lifetime (S3 R15): a session idle past `idleTimeoutMs` is destroyed, not
 * paused — no browser profile outlives the work that needed it. (A substrate
 * may keep the emptied machine for the agent's next session.) The idle
 * clock lives in this process; a session another web instance provisioned
 * is ended by that instance or by the substrate's own reaping.
 */
import { randomBytes } from 'node:crypto';
import type { BrowserControlResponse, BrowserOperation } from './browser-operation.ts';
import { isBrowserSubstrateBusy, type BrowserSessionKey, type BrowserSessionShape, type BrowserSubstrate, type ProvisionedBrowserSession, type WorkerResponse } from './browser-substrate.ts';
import {
  CONTROL_INSTRUCTION_AUDIENCE,
  CONTROL_INSTRUCTION_VERSION,
  type ControlActor,
  type ControlCommand,
  type Ed25519Sign,
} from './control-instruction.ts';
import { encodeControlInstruction } from './encode-control-instruction.ts';
import type { ComputeCharge } from '@pagespace/lib/billing/compute-charge';
import { isFillSealKey, type FillSealKey, type SealedFill } from '@pagespace/lib/agent-accounts/password/fill-seal';

/**
 * What `open` placed. `charge` is the payer this INTERVAL was held on, and it settles there: the
 * renewal settles the elapsed interval with this hold and then calls `open` again, which resolves
 * the payer afresh, so a drive that moves into or out of an org changes who pays from the next
 * interval on (WAL-9).
 */
export type BrowserMeterHold = { readonly holdId: string | null; readonly charge: ComputeCharge };

export type BrowserMeter<B> = {
  /** Places the hold for whoever pays for this session; refuses when they cannot. */
  readonly open: (billing: B) => Promise<{ readonly ok: true; readonly hold: BrowserMeterHold } | { readonly ok: false; readonly reason: string }>;
  /** Settles the session's lifetime at its real shape. */
  readonly close: (input: { readonly billing: B; readonly hold: BrowserMeterHold; readonly activeSeconds: number; readonly shape: BrowserSessionShape; readonly substrate: string }) => Promise<void>;
};

export type BrowserSessionRef<B> = {
  readonly sessionId: string;
  readonly machineId: string;
  readonly allowedOrigins: readonly string[] | null;
  readonly billing: B;
};

export type BrowserSessionClientOptions<B> = {
  readonly substrate: BrowserSubstrate;
  /** Base64 SPKI DER of the key `sign` signs with; every worker is pinned to it. */
  readonly controlPublicKey: string;
  readonly sign: Ed25519Sign;
  readonly meter: BrowserMeter<B>;
  readonly clock?: () => number;
  readonly idleTimeoutMs?: number;
  readonly instructionTtlMs?: number;
  readonly settleIntervalMs?: number;
  /** The person a session's browser is for (its billing actor): a sign-out reaches only that person's browsers. */
  readonly personOf?: (billing: B) => string;
};

export type BrowserSessionClient<B> = {
  readonly operate: (input: { readonly session: BrowserSessionRef<B>; readonly agentId: string; readonly operation: BrowserOperation }) => Promise<BrowserControlResponse>;
  /**
   * A one-time fill key from the session's worker, for ONE website login the credential plane will seal to it
   * (slice 4). Starts the session like `operate` (it is the agent's browser either way); `null` when the worker
   * cannot take a login now (not running, not the agent's turn). The key is public; the login sealed to it
   * then travels in a `login` operation this process cannot read.
   */
  readonly prepareFill: (input: { readonly session: BrowserSessionRef<B>; readonly agentId: string }) => Promise<FillSealKey | null>;
  /**
   * Ask the browser to seal its signed-in state for the site's login to the plane's capture key (slice 4c). The answer
   * is a blob only the plane opens; null when this browser is not signed in there or could not read it. Never starts a
   * browser: there is nothing to capture in a fresh one.
   */
  readonly captureSession: (input: {
    readonly session: BrowserSessionKey;
    readonly agentId: string;
    readonly accountId: string;
    readonly origin: string;
    /** The login (or restore) result's `signInId`: only that sign-in is saved. */
    readonly signInId: string;
    readonly captureKey: { readonly keyId: string; readonly publicKey: string };
    /** When the saved sign-in ends: the browser starts fresh rather than stay signed in past it. */
    readonly until?: number;
  }) => Promise<SealedFill | null>;
  /**
   * End the sign-in with one login in every live browser this process runs for one person (or, null, for anyone): the
   * person signed out, or the login was revoked, edited or detached (review #3054). Each browser starts fresh only if it
   * held a sign-in from that login. A browser that cannot confirm it is ended outright. Browsers another web process
   * runs are not reached (ADR 0005 §10h residual).
   */
  readonly signOut: (input: { readonly loginAccountId: string; readonly userId: string | null }) => Promise<{ readonly reached: readonly string[]; readonly ended: readonly string[] }>;
  /** A human's command through the live pane. Never provisions: there is nothing to watch until the agent starts a session. */
  readonly human: (input: { readonly session: BrowserSessionKey; readonly userId: string; readonly command: Exclude<ControlCommand, { type: 'operation' | 'fill-key' | 'capture' | 'sign-out' }> }) => Promise<WorkerResponse>;
  readonly end: (session: BrowserSessionKey) => Promise<void>;
  readonly sweepIdle: () => Promise<readonly string[]>;
};

type LiveSession<B> = {
  readonly key: BrowserSessionKey;
  readonly session: ProvisionedBrowserSession;
  readonly billing: B;
  hold: BrowserMeterHold;
  settledAt: number;
  lastUsedAt: number;
  /** An in-progress renewal, so two concurrent operations never settle the same interval twice. */
  renewal: Promise<string | null> | null;
};

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_INSTRUCTION_TTL_MS = 30_000;
const DEFAULT_SETTLE_INTERVAL_MS = 5 * 60 * 1000;

const unavailable = (detail: string): BrowserControlResponse => ({ ok: false, refusal: { reason: 'unavailable', detail } });

export const createBrowserSessionClient = <B>({
  substrate,
  controlPublicKey,
  sign,
  meter,
  clock = Date.now,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  instructionTtlMs = DEFAULT_INSTRUCTION_TTL_MS,
  settleIntervalMs = DEFAULT_SETTLE_INTERVAL_MS,
  personOf,
}: BrowserSessionClientOptions<B>): BrowserSessionClient<B> => {
  const live = new Map<string, Promise<LiveSession<B> | { readonly refused: string }>>();

  const instruct = (sessionId: string, actor: ControlActor, command: ControlCommand): string => {
    const now = clock();
    return encodeControlInstruction({
      claims: {
        v: CONTROL_INSTRUCTION_VERSION,
        aud: CONTROL_INSTRUCTION_AUDIENCE,
        sid: sessionId,
        iat: now,
        exp: now + instructionTtlMs,
        nonce: randomBytes(18).toString('base64url'),
        actor,
        command,
      },
      sign,
    });
  };

  const send = (session: ProvisionedBrowserSession, actor: ControlActor, command: ControlCommand): Promise<WorkerResponse> =>
    session.send({ method: 'POST', path: '/control', headers: { 'content-type': 'text/plain' }, body: instruct(session.sessionId, actor, command) });

  const open = (ref: BrowserSessionRef<B>): Promise<LiveSession<B> | { readonly refused: string }> => {
    const existing = live.get(ref.sessionId);
    if (existing !== undefined) return existing;
    const opening = (async (): Promise<LiveSession<B> | { readonly refused: string }> => {
      const held = await meter.open(ref.billing);
      if (!held.ok) return { refused: held.reason };
      // The billing clock starts BEFORE provisioning: creating the machine and
      // booting the browser run on the paid substrate too.
      const startedAt = clock();
      try {
        const session = await substrate.provision({ sessionId: ref.sessionId, machineId: ref.machineId, controlPublicKey, allowedOrigins: ref.allowedOrigins });
        return { key: { sessionId: ref.sessionId, machineId: ref.machineId }, session, billing: ref.billing, hold: held.hold, settledAt: startedAt, lastUsedAt: clock(), renewal: null };
      } catch (error) {
        await meter.close({ billing: ref.billing, hold: held.hold, activeSeconds: 0, shape: substrate.shape, substrate: substrate.substrate });
        throw error;
      }
    })();
    live.set(ref.sessionId, opening);
    opening.then(
      (result) => {
        if ('refused' in result) live.delete(ref.sessionId);
      },
      () => live.delete(ref.sessionId),
    );
    return opening;
  };

  /** The live, paid-for session for an agent call, or the refusal to hand back. */
  const ready = async (ref: BrowserSessionRef<B>): Promise<LiveSession<B> | BrowserControlResponse> => {
    let opened: LiveSession<B> | { readonly refused: string };
    try {
      opened = await open(ref);
    } catch (error) {
      return unavailable(isBrowserSubstrateBusy(error) ? error.message : 'The browser could not be started. Try again shortly.');
    }
    if ('refused' in opened) return { ok: false, refusal: { reason: 'billing-denied', detail: opened.refused } };
    const renewed = await renewIfDue(ref.sessionId, opened);
    if (renewed !== null) return { ok: false, refusal: { reason: 'billing-denied', detail: renewed } };
    opened.lastUsedAt = clock();
    return opened;
  };

  const prepareFill: BrowserSessionClient<B>['prepareFill'] = async ({ session: ref, agentId }) => {
    const opened = await ready(ref);
    if ('ok' in opened) return null;
    const response = await send(opened.session, { kind: 'agent', agentId }, { type: 'fill-key' }).catch(() => null);
    // A worker that is gone (no answer, or not one that obeys our key) is ended as `operate` ends it; a live worker's
    // refusal (409: a person has the browser) leaves the session alone.
    if (response === null || (response.status !== 200 && response.status !== 409)) {
      await end(ref).catch(() => undefined);
      return null;
    }
    try {
      const key: unknown = JSON.parse(response.body);
      return isFillSealKey(key) ? { fillId: key.fillId, publicKey: key.publicKey } : null;
    } catch {
      return null;
    }
  };

  const captureSession: BrowserSessionClient<B>['captureSession'] = async ({ session: key, agentId, accountId, origin, signInId, captureKey, until }) => {
    const entry = live.get(key.sessionId);
    const opened = entry === undefined ? null : await entry.catch(() => null);
    if (opened === null || 'refused' in opened) return null;
    opened.lastUsedAt = clock();
    const response = await send(opened.session, { kind: 'agent', agentId }, { type: 'capture', accountId, origin, signInId, captureKey, ...(until === undefined ? {} : { until }) }).catch(() => null);
    if (response === null || response.status !== 200) return null;
    try {
      const body = JSON.parse(response.body) as { readonly sealed?: unknown };
      const sealed = body.sealed as Partial<SealedFill> | undefined;
      return sealed !== undefined && sealed !== null && sealed.v === 1 && typeof sealed.epk === 'string' && typeof sealed.iv === 'string' && typeof sealed.ct === 'string' && typeof sealed.tag === 'string'
        ? { v: 1, epk: sealed.epk, iv: sealed.iv, ct: sealed.ct, tag: sealed.tag }
        : null;
    } catch {
      return null;
    }
  };

  const operate: BrowserSessionClient<B>['operate'] = async ({ session: ref, agentId, operation }) => {
    const opened = await ready(ref);
    if ('ok' in opened) return opened;
    const response = await send(opened.session, { kind: 'agent', agentId }, { type: 'operation', operation }).catch(() => null);
    if (response === null || response.status !== 200) {
      // A worker that cannot answer (exited, expired, unreachable, or no longer
      // pinned to our key) is not a session: settle and remove it, so the next
      // call provisions a fresh one instead of retrying a dead end forever.
      await end(ref).catch(() => undefined);
      return unavailable(`The browser did not answer (${response?.status ?? 'no response'}); a fresh one will be started on the next call.`);
    }
    return JSON.parse(response.body) as BrowserControlResponse;
  };

  const human: BrowserSessionClient<B>['human'] = async ({ session: key, userId, command }) => {
    const entry = live.get(key.sessionId);
    const opened = entry === undefined ? null : await entry.catch(() => null);
    const session = opened !== null && !('refused' in opened) ? opened.session : await substrate.find(key);
    if (session === null) return { status: 404, body: '{"error":"no-session"}' };
    if (opened !== null && !('refused' in opened)) opened.lastUsedAt = clock();
    return send(session, { kind: 'human', userId }, command);
  };

  const settle = (opened: LiveSession<B>, until: number): Promise<void> =>
    meter.close({
      billing: opened.billing,
      hold: opened.hold,
      activeSeconds: Math.max(0, (until - opened.settledAt) / 1000),
      shape: opened.session.shape,
      substrate: opened.session.substrate,
    });

  /** Settles the elapsed interval and re-holds; returns the refusal when the payer can no longer be held (the session is then ended). */
  const renewIfDue = (sessionId: string, opened: LiveSession<B>): Promise<string | null> => {
    if (opened.renewal !== null) return opened.renewal;
    if (clock() - opened.settledAt < settleIntervalMs) return Promise.resolve(null);
    opened.renewal = renew(sessionId, opened).finally(() => {
      opened.renewal = null;
    });
    return opened.renewal;
  };

  const renew = async (sessionId: string, opened: LiveSession<B>): Promise<string | null> => {
    const now = clock();
    await settle(opened, now);
    opened.settledAt = now;
    const held = await meter.open(opened.billing);
    if (!held.ok) {
      opened.hold = { holdId: null, charge: opened.hold.charge };
      live.delete(sessionId);
      await substrate.destroy(opened.key);
      return held.reason;
    }
    opened.hold = held.hold;
    return null;
  };

  const end = async (key: BrowserSessionKey): Promise<void> => {
    const entry = live.get(key.sessionId);
    live.delete(key.sessionId);
    const opened = entry === undefined ? null : await entry.catch(() => null);
    await substrate.destroy(key);
    if (opened !== null && !('refused' in opened)) await settle(opened, clock());
  };

  const sweepIdle = async (): Promise<readonly string[]> => {
    const now = clock();
    const idle: BrowserSessionKey[] = [];
    for (const entry of live.values()) {
      const opened = await entry.catch(() => null);
      if (opened !== null && !('refused' in opened) && now - opened.lastUsedAt >= idleTimeoutMs) idle.push(opened.key);
    }
    await Promise.all(idle.map(end));
    return idle.map((key) => key.sessionId);
  };

  const signOut: BrowserSessionClient<B>['signOut'] = async ({ loginAccountId, userId }) => {
    const reached: string[] = [];
    const ended: string[] = [];
    for (const entry of [...live.values()]) {
      const opened = await entry.catch(() => null);
      if (opened === null || 'refused' in opened) continue;
      if (userId !== null && personOf?.(opened.billing) !== userId) continue;
      // Web's own actor: the one kind of instruction no person's command can produce (delta N3).
      const response = await send(opened.session, { kind: 'web' }, { type: 'sign-out', loginAccountId }).catch(() => null);
      if (response !== null && response.status === 200) {
        reached.push(opened.key.sessionId);
        continue;
      }
      // Not confirmed: the browser itself goes (it may still hold the sign-in).
      await end(opened.key).catch(() => undefined);
      ended.push(opened.key.sessionId);
    }
    return { reached, ended };
  };

  return { operate, prepareFill, captureSession, signOut, human, end, sweepIdle };
};
