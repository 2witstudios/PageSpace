/**
 * The browser worker process — the one door into a browser session (S3
 * §3.1–§3.3). It runs on the substrate next to Chromium, OUTSIDE the agent
 * VM, and listens on the substrate's single relayed port.
 *
 * Adapter only (Control Board §7.1). Every request is decided by pure
 * modules before anything happens:
 *   verifyControlInstruction → who is asking, for which session, is it fresh
 *   decideActionAdmission    → may this actor act in the current mode
 *   reduceHumanControlMode   → take-over / drained / release / hydrated
 *   decideObservationRelease → may this result leave, to this audience, NOW
 * and this file carries out the verdicts: it queues agent operations one at
 * a time, cancels them on take-over, restarts the browser on release, and
 * counts what it released.
 *
 * The cut is enforced where bytes leave. An agent operation's result is
 * checked against the mode at RETURN time, and against the cancellation
 * epoch it was admitted under: a result from before a take-over is withheld
 * even if the session is back in agent-control by the time it completes,
 * because it describes the context the human was given.
 *
 * Website logins (slice 4). The worker hands out one-time X25519 fill keys
 * (`fill-key`, agent only, a few at a time, a minute each) and opens a sealed
 * `login` with the key it names — once: the key is forgotten whether or not
 * it opens. The plaintext lives only in this closure for the one operation;
 * the driver types it on a page `decideFillOrigin` admits, field by field.
 * From then on every string released to the agent passes `redactFillSecrets`
 * over every login this worker has filled, so a page that reflects the
 * password (a GET form, an echo, a title) hands the agent `[redacted]`.
 *
 * `audit().agentResultsReleasedOutsideAgentControl` is the gate exit metric
 * (L5a: "observation cut in human-control mode, event count = 0"); it is
 * incremented at the send point, so a defect anywhere upstream shows here.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createPublicKey, randomBytes, verify as nodeVerify, type KeyObject } from 'node:crypto';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserControlResponse, BrowserOperation, BrowserRefusalReason } from './browser-operation.ts';
import { CONTROL_INSTRUCTION_MAX_BYTES, type ControlActor, type ControlCommand, type HumanInput } from './control-instruction.ts';
import { INITIAL_HUMAN_CONTROL_MODE, type HumanControlMode, type HumanControlState } from './human-control-state.ts';
import { OBSERVATION_KIND_BY_OPERATION } from './observation-kind.ts';
import { verifyControlInstruction } from './verify-control-instruction.ts';
import { decideActionAdmission } from './decide-action-admission.ts';
import { decideObservationRelease } from './decide-observation-release.ts';
import { decideNavigation } from './decide-navigation.ts';
import { decideWorkerExpiry } from './decide-worker-expiry.ts';
import { reduceHumanControlMode, type HumanControlEvent, type HumanControlTransition } from './reduce-human-control-mode.ts';
import { createBrowserDriver, type BrowserDriver, type BrowserDriverOptions } from './browser-driver-client.ts';
import { startBrowserEgressProxy, type BrowserEgressProxy, type BrowserEgressProxyOptions } from './browser-egress-proxy-adapter.ts';
import { generateFillKey, openFill, type FillPayload, type FillSealKey } from '@pagespace/lib/agent-accounts/password/fill-seal';
import { openSessionRestore, sealSessionCapture, type SessionRestorePayload } from '@pagespace/lib/agent-accounts/password/session-seal';
import { sessionKnownValues, sitesShareCookies } from '@pagespace/lib/agent-accounts/password/session-state';
import type { SessionAgent } from '@pagespace/lib/agent-accounts/password/session-agent';
import { normalizeOrigin } from '@pagespace/lib/agent-accounts/normalize-origin';
import { fillKnownValues, redactFillSecrets, trimTruncatedTail } from '@pagespace/lib/agent-accounts/password/redact-fill-secrets';

export type WorkerAudit = {
  readonly mode: HumanControlState;
  readonly agentResultsReleased: number;
  /** Must stay 0: an agent-visible result sent while the agent did not control the session. */
  readonly agentResultsReleasedOutsideAgentControl: number;
  readonly agentResultsSuppressed: number;
  readonly agentActionsRefused: number;
  readonly agentActionsCancelled: number;
  readonly egressRefusals: number;
  readonly browserRestarts: number;
  readonly loginsFilled: number;
  readonly loginsRefused: number;
  /** Agent-bound results in which a filled login was found and scrubbed. */
  readonly loginEchoesRedacted: number;
};

export type BrowserControlWorkerOptions = {
  readonly sessionId: string;
  /** Base64 SPKI DER Ed25519 public key; the worker obeys only its signatures. */
  readonly controlPublicKey: string;
  readonly allowedOrigins: readonly string[] | null;
  readonly listen: { readonly host: string; readonly port: number };
  /** Parent of the per-context profile directories. */
  readonly profileRoot?: string;
  readonly executablePath?: string;
  readonly clock?: () => number;
  readonly launchDriver?: (options: BrowserDriverOptions) => Promise<BrowserDriver>;
  readonly egress?: Pick<BrowserEgressProxyOptions, 'resolve' | 'dial'>;
  /** No accepted instruction for this long ⇒ close the browser, delete the profile, stop (`decideWorkerExpiry`). */
  readonly idleShutdownMs?: number;
  /** Called once the worker has shut itself down for idleness. */
  readonly onExpire?: () => void;
  /** Called after each accepted instruction (a substrate's liveness heartbeat). Must not throw. */
  readonly onInstructed?: () => void;
  readonly operationDeadlineMs?: number;
};

export type BrowserControlWorker = {
  readonly url: string;
  readonly audit: () => WorkerAudit;
  readonly close: () => Promise<void>;
};

type Reply = { readonly status: number; readonly body: unknown };

/**
 * The longest any one agent operation may hold the queue. Beyond it the page
 * is treated as hostile or wedged: the browser is restarted, so a page that
 * spins its main thread can never keep a human from taking over.
 */
export const OPERATION_DEADLINE_MS = 45_000;
const CLOSE_DEADLINE_MS = 10_000;
/** A fill key is for the login about to be sealed to it: a minute, and only a few outstanding. */
const FILL_KEY_TTL_MS = 60_000;
const MAX_FILL_KEYS = 4;
/** The plane's clock and this worker's may differ by this much (as for control instructions). */
const FILL_CLOCK_SKEW_MS = 30_000;
/**
 * Distinct logins one browser context may hold. Their values are scrubbed for as long as the context lives (an old
 * tab or history entry can still show one); a login past this starts a FRESH browser first, never forgets a value.
 */
export const MAX_LOGINS_PER_CONTEXT = 16;
/**
 * Saved sign-in token values one browser context keeps for scrubbing (review L1). None is ever forgotten while the
 * context lives: a restore that would take it past this starts a FRESH browser first (as `MAX_LOGINS_PER_CONTEXT`),
 * so the old values go only with the context that could show them. One restore alone is bounded by the state cap.
 */
export const MAX_SESSION_VALUES = 2_000;

const TIMED_OUT = Symbol('timed-out');
const withDeadline = <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
  Promise.race([work, new Promise<typeof TIMED_OUT>((done) => setTimeout(() => done(TIMED_OUT), ms).unref())]);

const SUPPRESSED: BrowserControlResponse = {
  ok: false,
  refusal: { reason: 'observation-suppressed', detail: 'A person took control of the browser; this result was withheld from the agent.' },
};

const refusal = (reason: BrowserRefusalReason, detail: string): BrowserControlResponse => ({ ok: false, refusal: { reason, detail } });

const MODE_DETAIL: Readonly<Record<Exclude<HumanControlState, 'agent-control'>, string>> = {
  draining: 'A person is taking control of the browser.',
  'human-control': 'A person is controlling the browser; wait until they hand it back.',
  hydrating: 'The browser is restarting after a person used it.',
};

const importControlKey = (controlPublicKey: string): KeyObject => {
  const key = createPublicKey({ key: Buffer.from(controlPublicKey, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('browser worker: control key must be Ed25519');
  return key;
};

/**
 * A sign-in this browser holds (slice 4c): a login typed or a saved sign-in restored, with the sites, person and agent
 * the PLANE sealed into it. (When it ends, and which login it came from, are kept per browser context — they outlive
 * the record, which a later sign-in to a sibling site replaces.)
 */
type SignedIn = {
  readonly signInId: string;
  readonly allowedOrigins: readonly string[];
  readonly forUserId: string;
  /** Absent only for a login from a plane that predates saved sign-ins: never captured. */
  readonly forAgent: SessionAgent | undefined;
};

export const startBrowserControlWorker = async ({
  sessionId,
  controlPublicKey,
  allowedOrigins,
  listen,
  profileRoot = join(tmpdir(), 'pagespace-browser'),
  executablePath,
  clock = Date.now,
  launchDriver = createBrowserDriver,
  egress,
  idleShutdownMs = 15 * 60 * 1000,
  onExpire,
  onInstructed,
  operationDeadlineMs = OPERATION_DEADLINE_MS,
}: BrowserControlWorkerOptions): Promise<BrowserControlWorker> => {
  const controlKey = importControlKey(controlPublicKey);
  const verify = (message: Uint8Array, signature: Uint8Array): boolean => {
    try {
      return nodeVerify(null, message, controlKey, signature);
    } catch {
      return false;
    }
  };

  await mkdir(profileRoot, { recursive: true, mode: 0o700 });
  const proxy: BrowserEgressProxy = await startBrowserEgressProxy({ allowedOrigins, ...egress });

  const launch = async (): Promise<BrowserDriver> =>
    launchDriver({ profileDir: await mkdtemp(join(profileRoot, 'ctx-')), proxyUrl: proxy.url, executablePath });

  let driver: BrowserDriver | null = await launch();
  let mode: HumanControlMode = INITIAL_HUMAN_CONTROL_MODE(clock());
  let epoch = 0;
  let agentQueue: Promise<void> = Promise.resolve();
  let controlQueue: Promise<unknown> = Promise.resolve();
  const seenNonces = new Map<string, number>();
  let lastInstructedAt = clock();
  const fillKeys = new Map<string, { readonly key: FillSealKey; readonly privateKey: KeyObject; readonly expiresAt: number }>();
  /** Every spelling of every login typed into the CURRENT browser context, by password; dropped only with the context. */
  let filled = new Map<string, ReadonlySet<string>>();
  /** Whose logins this browser context holds: a person may take over only a browser holding none but their own. */
  let loginHolders = new Set<string>();
  /**
   * Which sites this browser is signed in to, and for whom (slice 4c): a login typed or a saved sign-in restored here,
   * with the sites and the person the PLANE sealed into it. Only these may be captured. A fresh profile has none.
   */
  let signedIn: SignedIn[] = [];
  /** Saved sign-ins' token values restored or captured in THIS browser context: scrubbed from everything the agent receives, never evicted. */
  let sessionValues = new Set<string>();
  /** The values of restores admitted but not yet run: scrubbed from now on, whichever context they land in. */
  const pendingSessionValues = new Map<symbol, readonly string[]>();
  const rememberSessionValues = (values: readonly string[]): void => {
    for (const value of values) sessionValues.add(value);
  };
  /**
   * The earliest end of every saved sign-in restored or captured into THIS browser context (delta N1). Kept apart from
   * `signedIn`: a later sign-in to a sibling site replaces a record, never the cookies it left, so its end must stand.
   */
  let contextEndsAt: number | null = null;
  const endBy = (until: number): void => {
    contextEndsAt = contextEndsAt === null ? until : Math.min(contextEndsAt, until);
  };
  /** A saved sign-in held here has passed its end: the browser must start fresh before the agent acts again. */
  const signInExpired = (): boolean => contextEndsAt !== null && contextEndsAt <= clock();
  /**
   * Every login this browser context was signed in with — typed here, or restored from one of its saved sign-ins (delta
   * N2). A sign-out of one of them ends the browser; of any other login, not. A login from an older plane names none:
   * then any sign-out ends it.
   */
  let heldLogins = new Set<string>();
  let heldUnnamedLogin = false;
  const holdLogin = (loginAccountId: string | undefined): void => {
    if (loginAccountId === undefined) heldUnnamedLogin = true;
    else heldLogins.add(loginAccountId);
  };
  /** Logins opened but not yet typed, counted per password: a fresh context keeps scrubbing them. */
  const pendingLogins = new Map<string, number>();
  const settlePending = (password: string): void => {
    const left = (pendingLogins.get(password) ?? 1) - 1;
    if (left > 0) pendingLogins.set(password, left);
    else pendingLogins.delete(password);
  };
  const counters = {
    agentResultsReleased: 0,
    agentResultsReleasedOutsideAgentControl: 0,
    agentResultsSuppressed: 0,
    agentActionsRefused: 0,
    agentActionsCancelled: 0,
    browserRestarts: 0,
    loginsFilled: 0,
    loginsRefused: 0,
    loginEchoesRedacted: 0,
    sessionsRestored: 0,
    sessionsRefused: 0,
    sessionsCaptured: 0,
  };

  const apply = (event: HumanControlEvent): HumanControlTransition => {
    const transition = reduceHumanControlMode({ mode, event, now: clock() });
    if (transition.rejected !== null) return transition;
    mode = transition.mode;
    if (transition.effects.includes('cancel-agent-actions')) epoch += 1;
    return transition;
  };

  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = controlQueue.then(work, work);
    controlQueue = next.catch(() => undefined);
    return next;
  };

  /** The send point for everything the agent receives. */
  const releaseToAgent = (response: BrowserControlResponse, kind: BrowserOperation['kind'], admittedEpoch: number): BrowserControlResponse => {
    const observation = response.ok ? OBSERVATION_KIND_BY_OPERATION[kind] : 'action-result';
    if (admittedEpoch !== epoch || decideObservationRelease({ mode: mode.state, kind: observation, audience: 'agent' }) === 'suppress') {
      counters.agentResultsSuppressed += 1;
      return SUPPRESSED;
    }
    counters.agentResultsReleased += 1;
    if (mode.state !== 'agent-control') counters.agentResultsReleasedOutsideAgentControl += 1;
    const knownValues = [...[...filled.values()].flatMap((values) => [...values]), ...sessionValues, ...[...pendingSessionValues.values()].flat()];
    // Whole values first; then a snapshot cut at its bound may still end in the START of one, which is dropped.
    const scrubbed = redactFillSecrets({ value: response, knownValues, skipKeys: ['base64'] });
    const released = scrubbed.value;
    const tail = released.ok && released.result.kind === 'read' && released.result.truncated ? trimTruncatedTail({ text: released.result.snapshot, knownValues }) : null;
    if (scrubbed.redacted || tail?.redacted === true) counters.loginEchoesRedacted += 1;
    return tail !== null && tail.redacted && released.ok && released.result.kind === 'read' ? { ok: true, result: { ...released.result, snapshot: tail.text } } : released;
  };

  const mintFillKey = (): FillSealKey => {
    const now = clock();
    for (const [fillId, entry] of fillKeys) if (entry.expiresAt <= now) fillKeys.delete(fillId);
    while (fillKeys.size >= MAX_FILL_KEYS) fillKeys.delete(fillKeys.keys().next().value as string);
    const fresh = generateFillKey();
    fillKeys.set(fresh.key.fillId, { ...fresh, expiresAt: now + FILL_KEY_TTL_MS });
    return fresh.key;
  };

  /** The login sealed to one of this worker's fill keys — the key spent either way — or null. */
  const openLogin = (operation: Extract<BrowserOperation, { kind: 'login' }>): FillPayload | null => {
    const entry = fillKeys.get(operation.fillId);
    fillKeys.delete(operation.fillId);
    const now = clock();
    if (entry === undefined || entry.expiresAt <= now) return null;
    const payload = openFill({ sealed: operation.sealed, fillId: operation.fillId, publicKey: entry.key.publicKey, privateKey: entry.privateKey });
    if (payload === null || payload.exp + FILL_CLOCK_SKEW_MS <= now || !payload.allowedOrigins.includes(payload.origin)) return null;
    return payload;
  };

  /** The saved sign-in sealed to one of this worker's fill keys — the key spent either way — or null. */
  const openRestore = (operation: Extract<BrowserOperation, { kind: 'restore' }>): SessionRestorePayload | null => {
    const entry = fillKeys.get(operation.fillId);
    fillKeys.delete(operation.fillId);
    const now = clock();
    if (entry === undefined || entry.expiresAt <= now) return null;
    const payload = openSessionRestore({ sealed: operation.sealed, fillId: operation.fillId, publicKey: entry.key.publicKey, privateKey: entry.privateKey });
    if (payload === null || payload.exp + FILL_CLOCK_SKEW_MS <= now || !payload.allowedOrigins.includes(payload.origin)) return null;
    return payload;
  };

  /**
   * Signed in to these sites for this person: a new id, replacing any earlier sign-in whose sites could share a cookie
   * with these (review M1) — the same site, or a sibling under one parent domain (`mail.` and `calendar.example.com`
   * share `.example.com`). The browser's cookies there may now be this sign-in's, so a capture naming the earlier one is
   * refused. Every sign-in and capture runs on the one agent queue, so nothing interleaves between this and a capture.
   */
  const recordSignedIn = (entry: Omit<SignedIn, 'signInId'>): string => {
    const signInId = randomBytes(18).toString('base64url');
    signedIn = [...signedIn.filter((held) => !sitesShareCookies({ a: held.allowedOrigins, b: entry.allowedOrigins })), { ...entry, signInId, allowedOrigins: [...entry.allowedOrigins] }];
    return signInId;
  };

  const rememberFilled = (payload: FillPayload): void => {
    const values = fillKnownValues({ password: payload.password, totpCodes: payload.totp.map((code) => code.code) });
    filled.set(payload.password, new Set([...(filled.get(payload.password) ?? []), ...values]));
    pendingLogins.set(payload.password, (pendingLogins.get(payload.password) ?? 0) + 1);
    loginHolders.add(payload.forUserId);
  };

  /**
   * Before typing a login into a context that already holds the most it may: replace the browser, so nothing of the
   * logins it held can be shown again, and only then forget them (keeping the logins still waiting to be typed).
   */
  const makeRoomForLogin = async (): Promise<boolean> => {
    if (filled.size <= MAX_LOGINS_PER_CONTEXT) return false;
    await restartBrowser();
    filled = new Map([...filled].filter(([password]) => pendingLogins.has(password)));
    // The fresh browser holds no login yet; the ones still queued are re-recorded as they are typed.
    loginHolders = new Set();
    return true;
  };

  const refuseForMode = (): BrowserControlResponse =>
    mode.state === 'agent-control' ? refusal('draining', MODE_DETAIL.draining) : refusal(mode.state, MODE_DETAIL[mode.state]);

  /** Replace the browser with a fresh one in a new profile. The old one is closed, or abandoned if it will not close. */
  const restartBrowser = async (): Promise<void> => {
    const previous = driver;
    driver = null;
    counters.browserRestarts += 1;
    // A fresh profile holds nobody's login, is signed in nowhere, and can show no value the old one held.
    loginHolders = new Set();
    signedIn = [];
    sessionValues = new Set();
    contextEndsAt = null;
    heldLogins = new Set();
    heldUnnamedLogin = false;
    if (previous !== null) await withDeadline(previous.close(), CLOSE_DEADLINE_MS);
    driver = await launch();
  };

  const runAgentOperation = (actor: Exclude<ControlActor, { readonly kind: 'web' }>, operation: BrowserOperation): Promise<BrowserControlResponse> => {
    const admission = decideActionAdmission({ mode, actor });
    if (!admission.admit) {
      counters.agentActionsRefused += 1;
      return Promise.resolve(refuseForMode());
    }
    if (operation.kind === 'navigate' || (operation.kind === 'tabs' && operation.action === 'open')) {
      // Hygiene before waking the page: the proxy is the boundary for every
      // connection, but a refusal it can decide without DNS is clearer here.
      const verdict = decideNavigation({ url: operation.url, resolvedAddresses: null, allowedOrigins });
      if (verdict.verdict === 'deny') return Promise.resolve(releaseToAgent(refusal('navigation-denied', verdict.reason), operation.kind, epoch));
    }
    let restore: SessionRestorePayload | null = null;
    const restoreValues = Symbol('restore');
    if (operation.kind === 'restore') {
      restore = openRestore(operation);
      if (restore === null) {
        counters.sessionsRefused += 1;
        return Promise.resolve(releaseToAgent(refusal('credential-unavailable', 'This saved sign-in could not be opened here (its key was spent, expired or never issued by this browser).'), operation.kind, epoch));
      }
      // Scrubbed from everything released from now on, before anything is restored.
      pendingSessionValues.set(restoreValues, sessionKnownValues(restore.state));
    }
    let login: FillPayload | null = null;
    if (operation.kind === 'login') {
      login = openLogin(operation);
      if (login === null) {
        counters.loginsRefused += 1;
        return Promise.resolve(releaseToAgent(refusal('credential-unavailable', 'This login could not be opened here (its key was spent, expired or never issued by this browser).'), operation.kind, epoch));
      }
      // Scrubbed from everything released from now on — before the first keystroke, so even a partial fill's result is clean.
      rememberFilled(login);
    }
    const admittedEpoch = epoch;
    const result = agentQueue.then(async (): Promise<BrowserControlResponse> => {
      if (admittedEpoch !== epoch || driver === null) {
        counters.agentActionsCancelled += 1;
        if (login !== null) settlePending(login.password);
        return refuseForMode();
      }
      if (signInExpired()) {
        // A saved sign-in this browser holds has ended: nothing more is done signed in with it.
        await restartBrowser();
        if (login !== null) settlePending(login.password);
        return releaseToAgent(refusal('browser-reset', 'A saved sign-in this browser held has ended, so the browser was started fresh; nothing was done. Try again.'), operation.kind, admittedEpoch);
      }
      if (login !== null) loginHolders.add(login.forUserId);
      if (login !== null) {
        // The queue may have held this login past its expiry: a stale login is never typed.
        if (login.exp + FILL_CLOCK_SKEW_MS <= clock()) {
          settlePending(login.password);
          counters.loginsRefused += 1;
          return releaseToAgent(refusal('credential-unavailable', 'This login expired while it waited for the browser; nothing was typed.'), operation.kind, admittedEpoch);
        }
        const reset = await makeRoomForLogin();
        settlePending(login.password);
        if (reset) {
          counters.loginsRefused += 1;
          return releaseToAgent(refusal('browser-reset', 'To keep earlier logins private, the browser was started fresh; nothing was typed.'), operation.kind, admittedEpoch);
        }
      }
      if (driver === null) return refuseForMode();
      if (restore !== null) {
        const opened = restore;
        // One person's saved sign-in never goes into a browser holding someone else's login.
        if (opened.exp + FILL_CLOCK_SKEW_MS <= clock() || [...loginHolders].some((holder) => holder !== opened.forUserId)) {
          counters.sessionsRefused += 1;
          return releaseToAgent(refusal('credential-unavailable', 'This saved sign-in expired, or this browser holds another person’s login; nothing was restored.'), operation.kind, admittedEpoch);
        }
        // Every value is kept while the context lives: past the most it keeps, a fresh browser first (review L1).
        const values = pendingSessionValues.get(restoreValues) ?? [];
        if (sessionValues.size > 0 && sessionValues.size + values.length > MAX_SESSION_VALUES) await restartBrowser();
        rememberSessionValues(values);
        pendingSessionValues.delete(restoreValues);
        if (driver === null) return refuseForMode();
        // From here this context may hold it: its login and its end are this context's, whatever replaces its record.
        holdLogin(opened.loginAccountId);
        endBy(opened.signedInUntil);
        loginHolders.add(opened.forUserId);
        const restored = await withDeadline(driver.restoreSession({ origin: opened.origin, allowedOrigins: opened.allowedOrigins, state: opened.state }), operationDeadlineMs);
        if (restored === TIMED_OUT) {
          await restartBrowser();
          return releaseToAgent(refusal('operation-failed', 'The page stopped responding; the browser was restarted.'), operation.kind, admittedEpoch);
        }
        counters[restored.ok ? 'sessionsRestored' : 'sessionsRefused'] += 1;
        if (!restored.ok || restored.result.kind !== 'restore') return releaseToAgent(restored, operation.kind, admittedEpoch);
        return releaseToAgent(
          { ok: true, result: { ...restored.result, signInId: recordSignedIn({ allowedOrigins: opened.allowedOrigins, forUserId: opened.forUserId, forAgent: opened.forAgent }) } },
          operation.kind,
          admittedEpoch,
        );
      }
      // The login is typed into this context from here on: a sign-out of it ends this browser.
      if (login !== null) holdLogin(login.accountId);
      const work = login === null ? driver.run(operation) : driver.login({ origin: login.origin, allowedOrigins: login.allowedOrigins, username: login.username, password: login.password, totp: login.totp, clock });
      const outcome = await withDeadline(work, operationDeadlineMs);
      if (login !== null && outcome !== TIMED_OUT) counters[outcome.ok ? 'loginsFilled' : 'loginsRefused'] += 1;
      // Only a sign-in the driver saw take effect is recorded (and so may be saved), never a merely submitted form.
      if (login !== null && outcome !== TIMED_OUT && outcome.ok && outcome.result.kind === 'login' && outcome.result.authenticated === true) {
        return releaseToAgent({ ok: true, result: { ...outcome.result, signInId: recordSignedIn({ allowedOrigins: login.allowedOrigins, forUserId: login.forUserId, forAgent: login.forAgent }) } }, operation.kind, admittedEpoch);
      }
      if (outcome === TIMED_OUT) {
        await restartBrowser();
        return releaseToAgent(refusal('operation-failed', 'The page stopped responding; the browser was restarted.'), operation.kind, admittedEpoch);
      }
      return releaseToAgent(outcome, operation.kind, admittedEpoch);
    });
    agentQueue = result.then(
      () => undefined,
      () => undefined,
    );
    // A restore that never ran leaves no values behind (it put nothing in the browser).
    void result.finally(() => pendingSessionValues.delete(restoreValues)).catch(() => undefined);
    return result.catch(() => releaseToAgent(refusal('operation-failed', 'The browser operation failed.'), operation.kind, admittedEpoch));
  };

  const takeOver = (userId: string): Promise<Reply> =>
    serialized(async () => {
      // A browser signed in for someone else is not handed to this person.
      if ([...loginHolders].some((holder) => holder !== userId)) return { status: 409, body: { rejected: 'login-held', mode: mode.state } };
      const transition = apply({ type: 'take-over', by: { userId } });
      if (transition.rejected !== null) return { status: 409, body: { rejected: transition.rejected, mode: mode.state } };
      if (transition.effects.includes('cancel-agent-actions')) {
        await agentQueue;
        apply({ type: 'drained' });
      }
      return { status: 200, body: { mode: mode.state } };
    });

  const release = (userId: string): Promise<Reply> =>
    serialized(async () => {
      const transition = apply({ type: 'release', by: { userId } });
      if (transition.rejected !== null) return { status: 409, body: { rejected: transition.rejected, mode: mode.state } };
      try {
        await restartBrowser();
        apply({ type: 'hydrated' });
      } catch {
        // Fail closed: the agent stays cut off in `hydrating`.
      }
      return { status: 200, body: { mode: mode.state } };
    });

  const viewFrame = async (): Promise<Reply> => {
    if (decideObservationRelease({ mode: mode.state, kind: 'screenshot', audience: 'human' }) === 'suppress') return { status: 403, body: { error: 'suppressed' } };
    if (driver === null) return { status: 503, body: { error: 'restarting', mode: mode.state } };
    // A frame the driver will not take (a filled password shows on the page) is withheld, not an error.
    const shown = await driver.frame().catch(() => null);
    return shown === null ? { status: 403, body: { error: 'suppressed' } } : { status: 200, body: { mode: mode.state, ...shown } };
  };

  const humanInput = async (actor: Exclude<ControlActor, { readonly kind: 'web' }>, input: HumanInput): Promise<Reply> => {
    const admission = decideActionAdmission({ mode, actor });
    if (!admission.admit) return { status: 409, body: { refused: admission.reason } };
    if (driver === null) return { status: 503, body: { error: 'restarting' } };
    await driver.humanInput(input);
    return { status: 200, body: { ok: true } };
  };

  const audit = (): WorkerAudit => ({ mode: mode.state, ...counters, egressRefusals: proxy.refusalCount() });

  const handleControl = async (instruction: string): Promise<Reply> => {
    const now = clock();
    for (const [nonce, expiresAt] of seenNonces) if (expiresAt <= now) seenNonces.delete(nonce);
    const verdict = verifyControlInstruction({
      instruction,
      verify,
      now,
      sessionId,
      seenNonces: new Set(seenNonces.keys()),
    });
    if (!verdict.ok) return { status: 401, body: { error: verdict.reason } };
    seenNonces.set(verdict.claims.nonce, verdict.claims.exp);
    lastInstructedAt = now;
    onInstructed?.();

    const { actor, command } = verdict.claims;
    switch (command.type) {
      case 'operation':
        return actor.kind === 'web' ? { status: 403, body: { error: 'actor-not-permitted' } } : { status: 200, body: await runAgentOperation(actor, command.operation) };
      case 'take-over':
        return actor.kind === 'human' ? takeOver(actor.userId) : { status: 403, body: { error: 'actor-not-permitted' } };
      case 'release':
        return actor.kind === 'human' ? release(actor.userId) : { status: 403, body: { error: 'actor-not-permitted' } };
      case 'view-frame':
        return viewFrame();
      case 'human-input':
        return actor.kind === 'human' ? humanInput(actor, command.input) : { status: 403, body: { error: 'actor-not-permitted' } };
      case 'audit':
        return { status: 200, body: audit() };
      case 'fill-key':
        // For the agent's own login only, and only while the agent has the page.
        if (actor.kind !== 'agent') return { status: 403, body: { error: 'actor-not-permitted' } };
        if (!decideActionAdmission({ mode, actor }).admit) return { status: 409, body: { refused: mode.state } };
        return { status: 200, body: mintFillKey() };
      case 'capture':
        if (actor.kind !== 'agent') return { status: 403, body: { error: 'actor-not-permitted' } };
        if (!decideActionAdmission({ mode, actor }).admit) return { status: 409, body: { refused: mode.state } };
        return captureSession(command);
      case 'sign-out':
        // Web's own actor only (delta N3), checked here too: no person's command can sign a browser out.
        return actor.kind === 'web' ? signOut(command.loginAccountId) : { status: 403, body: { error: 'actor-not-permitted' } };
    }
  };

  /**
   * End this browser's sign-in with one login (review #3054: a sign-out, a revoke or an edit ends the live browser too,
   * not only the saved copy). Queued behind the agent's operations. Only a browser context that holds, or held, a
   * sign-in from THAT login — typed here, or restored from one of its saved sign-ins — starts fresh (delta N2); one
   * that merely visited the login's sites is left alone. Whatever the person was doing in it ends too.
   */
  const signOut = async (loginAccountId: string): Promise<Reply> => {
    const done = agentQueue.then(async () => {
      if (driver === null || !(heldLogins.has(loginAccountId) || heldUnnamedLogin)) return false;
      await restartBrowser();
      return true;
    });
    agentQueue = done.then(
      () => undefined,
      () => undefined,
    );
    // A browser that cannot even be read or restarted is ended by its caller (web destroys the session).
    return done.then(
      (signedOut) => ({ status: 200, body: { signedOut } }),
      () => ({ status: 500, body: { error: 'sign-out-failed' } }),
    );
  };

  /**
   * Seal this browser's signed-in state for a login's sites to the plane (slice 4c). The sites and the person are the
   * ones the PLANE sealed into the login typed (or the sign-in restored) here — never the caller's say — and only that
   * part of the browser's state is read. Queued behind the agent's operations, so it sees the page they left.
   */
  const captureSession = async (command: Extract<ControlCommand, { type: 'capture' }>): Promise<Reply> => {
    const origin = normalizeOrigin({ raw: command.origin });
    /** The named sign-in, still the browser's current one for that site, and no other person's login held. */
    const current = () => {
      const held = signedIn.find((entry) => entry.signInId === command.signInId);
      if (held === undefined || !origin.ok || !held.allowedOrigins.includes(origin.origin)) return 'not-signed-in' as const;
      return [...loginHolders].some((holder) => holder !== held.forUserId) ? ('login-held' as const) : held;
    };
    const first = current();
    if (first === 'not-signed-in') return { status: 404, body: { error: 'not-signed-in' } };
    // Only a sign-in the plane sealed an agent into is saved: it is that agent's only (review M2).
    if (first !== 'login-held' && first.forAgent === undefined) return { status: 409, body: { error: 'capture-failed' } };
    if (first === 'login-held') return { status: 409, body: { rejected: 'login-held', mode: mode.state } };
    const admittedEpoch = epoch;
    // Checked again where the browser is read: a restart, a take-over or a later sign-in while this waited in the queue
    // leaves nothing of the named sign-in to save.
    const read = agentQueue.then(async () => {
      const held = current();
      if (admittedEpoch !== epoch || driver === null || typeof held === 'string') return null;
      const state = await withDeadline(driver.captureSiteState(held.allowedOrigins), operationDeadlineMs);
      return state === TIMED_OUT || state === null ? null : { held, state };
    });
    agentQueue = read.then(
      () => undefined,
      () => undefined,
    );
    const captured = await read.catch(() => null);
    if (captured === null) return { status: 409, body: { error: 'capture-failed' } };
    const { held, state } = captured;
    if (held.forAgent === undefined) return { status: 409, body: { error: 'capture-failed' } };
    rememberSessionValues(sessionKnownValues(state));
    const sealed = sealSessionCapture({ to: command.captureKey, payload: { accountId: command.accountId, forUserId: held.forUserId, forAgent: held.forAgent, allowedOrigins: held.allowedOrigins, state, capturedAt: clock() } });
    if (sealed === null) return { status: 400, body: { error: 'capture-key-invalid' } };
    // Saved now, it ends when the saved sign-in does: this browser does not stay signed in past it.
    if (command.until !== undefined) endBy(command.until);
    counters.sessionsCaptured += 1;
    return { status: 200, body: { sealed } };
  };

  const respond = (res: ServerResponse, { status, body }: Reply): void => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  };

  /** The body, or `null` once it exceeds the instruction bound (the rest is never buffered). */
  const readInstruction = (req: IncomingMessage): Promise<string | null> =>
    new Promise((done) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > CONTROL_INSTRUCTION_MAX_BYTES) {
          done(null);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => done(Buffer.concat(chunks).toString('utf8').trim()));
      req.on('error', () => done(null));
    });

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      req.resume();
      // Which session this worker serves and how long since it was last
      // instructed: what lets a substrate that keeps machines tell a slot in
      // use from one it may reclaim (`decide-browser-slot.ts`).
      return respond(res, { status: 200, body: { ok: true, sessionId, idleMs: Math.max(0, clock() - lastInstructedAt) } });
    }
    if (req.method !== 'POST' || req.url !== '/control') {
      req.resume();
      return respond(res, { status: 404, body: { error: 'not-found' } });
    }
    readInstruction(req)
      .then((instruction) => (instruction === null ? { status: 413, body: { error: 'too-large' } } : handleControl(instruction)))
      .then(
        (reply) => respond(res, reply),
        () => respond(res, { status: 500, body: { error: 'internal' } }),
      );
  });

  await new Promise<void>((done) => server.listen(listen.port, listen.host, done));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : listen.port;
  const host = listen.host.includes(':') ? `[${listen.host}]` : listen.host;

  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closed !== null) return closed;
    if (expiryTimer !== null) clearTimeout(expiryTimer);
    closed = (async () => {
      await new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      });
      await driver?.close();
      driver = null;
      fillKeys.clear();
      filled = new Map();
      pendingLogins.clear();
      signedIn = [];
      sessionValues = new Set();
      pendingSessionValues.clear();
      await proxy.close();
    })();
    return closed;
  };

  const scheduleExpiry = (delayMs: number): void => {
    expiryTimer = setTimeout(() => {
      const expiry = decideWorkerExpiry({ lastInstructedAt, now: clock(), idleShutdownMs });
      if (!expiry.expire) return scheduleExpiry(expiry.recheckInMs);
      void close().then(() => onExpire?.());
    }, delayMs);
    expiryTimer.unref();
  };
  scheduleExpiry(idleShutdownMs);

  return { url: `http://${host}:${port}`, audit, close };
};
