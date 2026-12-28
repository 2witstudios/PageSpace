/**
 * Shell IO over HTTP — the realtime half of `read_shell`/`send_shell` for a PTY
 * session. The re-keyed successor to `session-io.ts`: the whole
 * `(machineId, projectName?, branchName?, name)` address collapses to
 * **`{shellId}`**, and a read names shellIds rather than per-node names.
 *
 * A session's shells run as PTYs owned by THIS process: the bytes live in the
 * in-memory session map, not in the database, and the web app has no way to
 * reach them. So the web tier resolves + AUTHORIZES the shell against the ONE
 * session access decision, then posts here HMAC-signed — exactly the shape
 * `terminal-activity.ts` established. The signature proves the SENDER is the
 * web backend; access was decided there, at the one policy site, and is
 * deliberately not re-decided here — EXCEPT for a `start`, which reserves a
 * slot and bills a payer and therefore re-authorizes against the named user
 * (see `startSession`).
 *
 * Read is the liveness sweep AND the scrollback tail in one request shape: name
 * the shells you care about, pass `limit: 0` when all you want is whether they
 * are live. This path is PTY-only — the legacy agent-transcript arm (a
 * chat-surface agent type addressed like a terminal) has no successor here; a
 * session's chat surface is the conversation itself.
 *
 * LIVE IS NOT ATTACHED. A session with zero viewers is still a running PTY (a
 * human closed the tab; the process kept going — or nobody ever opened it), so
 * liveness is map membership and nothing else. And a shell that is NOT in the
 * map answers `live: false` rather than an empty scrollback: to a reader, ""
 * means "the command printed nothing", which is a different — and actionable —
 * fact from "this PTY has never started".
 *
 * A shell that has never started is no longer a dead end (issue #2206, kept):
 * `spawn_shell` reserves a row; the PTY begins at the first read/send that asks
 * for it (`start: true`), through the same create the socket path runs
 * (`startSession` -> the handler's `ensureShellSession`): zero viewers, billing
 * from PTY start, and the idle reap armed at creation because no viewer will
 * ever leave to arm it.
 */

import { parseVerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import type { TerminalSession, TerminalSessionMap } from './terminal-session-map';
import {
  shellReadPayloadSchema,
  shellSendPayloadSchema,
  MAX_SHELL_INPUT_BYTES,
  type ShellReadPayload,
  type ShellReadEntry,
  type ShellReadResult,
  type ShellSendPayload,
  type ShellSendResult,
  shellClosePayloadSchema,
  type ShellCloseResult,
  NOT_ASSISTANT_OPENED,
  terminalOpenToAssistants,
} from '@pagespace/lib/agent-workspaces/shells-contract';
import { parseLocalEnvSandboxId } from '@pagespace/lib/services/sandbox/sandbox-host';
import { resumeBillingClock } from './shell-handler';
import { credentialActor, type AccessActor } from '@pagespace/lib/permissions/access-actor';
import {
  MAX_SCROLLBACK_TAIL_BYTES,
  scrollbackLines,
  tailOfLines,
} from '@pagespace/lib/services/agent-workspaces/shell-scrollback';

/**
 * How much scrollback one read may ship back. The ring itself holds 64 KiB;
 * this is a per-ANSWER cap, because the answer is going into a model's context
 * window rather than an xterm pane. Re-exported so importers of this module
 * need not also import the shared core.
 */
export { MAX_SCROLLBACK_TAIL_BYTES };

/** Tail size when the caller does not ask for one. */
export const DEFAULT_SCROLLBACK_TAIL_LINES = 100;

/**
 * Upper bound on a single stdin write — declared in the contract module with
 * the rest of the wire bounds (it mirrors the socket path's `MAX_INPUT_BYTES`),
 * re-exported so importers of this bridge need not know where it lives.
 */
export { MAX_SHELL_INPUT_BYTES };

/**
 * The actor a signed web→realtime IO request acts as: the named user with the calling credential's ceremony evidence,
 * re-parsed here (D-OW-45: evidence is never fabricated, and a malformed or missing one is none, which every org
 * sign-in policy refuses — SEC-2/3).
 */
export function signedCallerActor(userId: string, authentication: unknown): AccessActor {
  return credentialActor(userId, parseVerifiedAuthentication(authentication, Date.now()));
}

/** Said when the person an input is typed for is refused, or could not be checked. */
export const ACCESS_NOT_CONFIRMED = 'It could not be confirmed that you may use this terminal, so nothing was delivered.';

export interface ShellIoDeps {
  sessionMap: Pick<TerminalSessionMap, 'getByKey'>;
  /** The pure `deriveShellSessionKey` composition the socket handler uses. */
  sessionKeyFor: (shellId: string) => string;
  /**
   * Start a PTY that has never run — the headless half of issue #2206.
   *
   * The SAME create the socket path runs (`ensureShellSession`), with no
   * viewer: it re-decides authorization for `userId`, reserves the concurrency
   * slot, gates and starts the billing window, and arms the reap that will
   * collect a session nobody attaches to. `undefined` back means it did not
   * start — denied, insolvent, or the sprite would not give us a shell — and
   * the caller answers exactly as it always did for a shell with no PTY.
   *
   * `abandoned` is threaded straight through to `ensureShellSession`'s own
   * check, the same one the socket path uses at the last await before the PTY
   * exists: the web tier's `fetch` to this endpoint still gives up eventually,
   * and a caller that saw that timeout as "nothing happened" may retry the
   * same input — without this, the original request would keep starting the
   * PTY and writing the input after the caller had already moved on.
   *
   * Optional: a realtime deployment without this seam degrades to "a reserved
   * shell stays reserved until a human opens it" rather than failing.
   */
  startSession?: (
    address: { shellId: string; actor: AccessActor; assistantConversationId?: string; requireApproval?: boolean },
    abandoned: () => boolean,
  ) => Promise<TerminalSession | ShellStartRefusal | undefined>;
  /**
   * Push a viewer-less session's idle reap back, because an agent just used it.
   *
   * Injected rather than called directly: the reap belongs to the handler
   * module (it owns the billing settle and slot release behind it), and this
   * module deliberately knows about neither. Absent -> no re-arm.
   */
  rearmIdleReap?: (session: TerminalSession) => void;
  /**
   * Re-authorize a caller-supplied `userId` against a session it did not just
   * start.
   *
   * `session.lastViewerActor` is what the periodic re-auth tick evicts on, so
   * whoever is recorded there is who the session's continued right to run is
   * checked against. On the START path that identity is authorized by
   * `startSession` in the same request. On a plain send it is not: the field
   * arrives from the caller, and while this endpoint is HMAC-gated (only the web
   * tier can reach it), "the transport is trusted" is not the same as "this
   * user is authorized for THIS session" — the signature says who is calling,
   * not on whose behalf.
   *
   * Absent -> the identity is left alone rather than trusted, which fails closed:
   * an un-refreshed identity can cause a spurious eviction, whereas a forged one
   * would keep a revoked user's session alive.
   */
  reauthorizeViewer?: (input: { shellId: string; actor: AccessActor }) => Promise<boolean>;
  /**
   * WAL-2: move a live session's billing window to an AUTHORIZED user typing into it on whose
   * behalf the web tier sends (shell-handler `claimBillingWindow`): gated against their own cap,
   * and refused — nothing written — when they are at it. Absent -> unmetered deployment.
   */
  claimBillingWindow?: (session: TerminalSession, userId: string) => Promise<{ ok: boolean; message?: string }>;
  /**
   * Review #2761 (P3-1): re-gate a billing window this send just restarted on a quiesced shell
   * (shell-handler `regateResumedWindow`) — a payer that cannot pay now is torn down, never left
   * running unheld until the next heartbeat. Fire-and-forget; absent = the heartbeat re-gates.
   */
  regateResumedWindow?: (session: TerminalSession) => void;
}

/**
 * A headless start that refused, WITH a reason the caller can act on.
 *
 * `undefined` already meant "no PTY", but it conflated "the caller abandoned
 * the request" with "you are at your plan's session limit" — and an agent that
 * gets `{live: false, delivered: false}` and no reason has no way to tell a
 * transient miss from a wall it will hit on every retry. Returning a reason is
 * optional precisely because most misses genuinely have nothing to say.
 */
export interface ShellStartRefusal {
  reason: string;
}



/**
 * Resolve a shell to a live session, starting it if it has never run and the
 * caller asked to (`startPlan.start`) — the one piece of logic
 * `handleShellSendRequest` and `handleShellReadRequest`'s per-id loop would
 * otherwise each carry their own copy of.
 *
 * `started` is reported separately from `session` because a caller (the
 * `ShellReadEntry`/`ShellSendResult` `started` field) needs to tell "this call
 * booted it" apart from "it was already live" — the same session object either
 * way.
 */
async function resolveOrStartSession(
  deps: ShellIoDeps,
  shellId: string,
  startPlan: Extract<ReturnType<typeof planSessionStart>, { ok: true }>,
  abandoned: () => boolean,
  authentication: unknown,
  assistantConversationId?: string,
  requireApproval?: boolean,
): Promise<{ session: TerminalSession | undefined; started: boolean; reason?: string }> {
  const live = deps.sessionMap.getByKey(deps.sessionKeyFor(shellId));
  if (live !== undefined) return { session: live, started: false };

  // A shell that has never run is not a refusal — it is a shell to START, so
  // long as the caller asked for one. This is the whole of issue #2206: the PTY
  // begins at the first agent IO, not at the first human to open the pane.
  if (!startPlan.start) return { session: undefined, started: false };

  const outcome = await deps.startSession?.({ shellId, actor: signedCallerActor(startPlan.userId, authentication), ...(assistantConversationId && { assistantConversationId }), ...(requireApproval && { requireApproval }) }, abandoned);
  if (outcome === undefined) return { session: undefined, started: false };
  if ('reason' in outcome) return { session: undefined, started: false, reason: outcome.reason };
  return { session: outcome, started: true };
}

/**
 * Type stdin into a live PTY on behalf of an agent.
 *
 * The write goes through `session.command.write` — the SAME call a human
 * viewer's keystroke makes — for two reasons. The shell echoes what it
 * receives, so everyone attached sees the agent type exactly as they would see
 * a teammate type (nothing is injected into their feed here, which would double
 * the echo); and the input counts as ACTIVITY (`lastInputAt`), so a long silent
 * run an agent kicks off is not mistaken for an idle session and reaped out
 * from under itself by the platform task hold.
 *
 * Control characters are delivered VERBATIM. To a terminal they are keys, and
 * Ctrl-C is the only way to interrupt a runaway process — the opposite of the
 * stripping `shell-activity.ts` does, which is right there because those bytes
 * are interpolated into a display line an xterm renders (an ESC sequence could
 * forge output) rather than delivered to a program's stdin.
 */
/**
 * Re-authorize a viewer identity, treating a THROW as "not authorized".
 *
 * The check runs several DB queries and a field decrypt, and on the send path it
 * runs AFTER the input has already been written to the PTY. Letting it reject
 * would turn a transient database blip into a 500 for a request whose command
 * has already executed — and a caller that reads 500 as "nothing happened" would
 * retry, double-executing it. Failing closed here costs at most a stale eviction
 * identity, which the 60s re-auth tick corrects on its own; the same fail-open-
 * on-throw discipline that tick already documents.
 */
async function reauthorizeSafely(
  deps: Pick<ShellIoDeps, 'reauthorizeViewer'>,
  shellId: string,
  userId: string,
  authentication: unknown,
): Promise<boolean> {
  try {
    return (await deps.reauthorizeViewer?.({ shellId, actor: signedCallerActor(userId, authentication) })) ?? false;
  } catch {
    return false;
  }
}

/**
 * [D-6] on this bridge: a session running on a LOCAL environment is its machine
 * owner's alone. The web tier checks workspace access before calling here, and
 * for a shared drive that is not ownership — so for such a session the person
 * on whose behalf the call is made must pass `reauthorizeViewer` (the full
 * shell check, which carries the local-owner gate) before a keystroke is
 * written or a byte of output returned. A session this request just started was
 * authorized by that same check. Any other session answers true.
 */
async function mayUseLocalSession(
  deps: Pick<ShellIoDeps, 'reauthorizeViewer'>,
  session: TerminalSession,
  input: { shellId: string; userId: string | undefined; authentication: unknown; started: boolean },
): Promise<boolean> {
  if (parseLocalEnvSandboxId(session.sandboxId) === null || input.started) return true;
  if (input.userId === undefined) return false;
  return reauthorizeSafely(deps, input.shellId, input.userId, input.authentication);
}

/**
 * On a computer where the assistant's commands wait for the owner's approval,
 * the web tier asks for this. Asked of the session itself, `started` or not: a
 * start can lose a race and be handed the terminal the owner just opened.
 */
function withheldFromAssistant(session: TerminalSession, assistantOpenedOnly: boolean | undefined): boolean {
  return assistantOpenedOnly === true && parseLocalEnvSandboxId(session.sandboxId) !== null && !terminalOpenToAssistants(session.openedBy);
}

export async function handleShellSendRequest(
  deps: ShellIoDeps,
  body: string,
  now: () => number = Date.now,
  /** Has the caller given up on this request? See `ShellIoDeps.startSession`. */
  abandoned: () => boolean = () => false,
): Promise<{ status: number; body: ShellSendResult }> {
  const raw = parseBody<unknown>(body);
  if (!raw || typeof raw !== 'object') {
    return { status: 400, body: { success: false, error: 'Invalid JSON' } };
  }

  // The contract schema is the validation: shellId addresses, input is
  // non-empty and byte-capped (refused, never truncated — half a command typed
  // into a live shell is a command the caller never wrote, and the PTY would
  // run it), and the start half is well-typed.
  const parsed = shellSendPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: 400, body: { success: false, error: invalidFieldMessage(parsed.error) } };
  }
  const payload: ShellSendPayload = parsed.data;

  const startPlan = planSessionStart(payload, { addressable: true, hasStarter: deps.startSession !== undefined });
  if (!startPlan.ok) return { status: 400, body: { success: false, error: startPlan.error } };

  const { session, started, reason } = await resolveOrStartSession(deps, payload.shellId, startPlan, abandoned, payload.authentication, payload.assistantConversationId, payload.assistantOpenedOnly);
  // Nothing running, and nothing we could start: say so. Swallowing the
  // keystrokes with a 200 would let the caller believe a command it never ran
  // is running. This also covers the caller having ABANDONED the request
  // mid-start (see `startSession`'s doc) — `started` comes back `undefined`
  // exactly as it would for a denied or insolvent start, and nothing is
  // written on their behalf.
  if (!session) {
    return { status: 200, body: { success: true, live: false, delivered: false, ...(reason ? { reason } : {}) } };
  }
  if (!(await mayUseLocalSession(deps, session, { shellId: payload.shellId, userId: payload.userId, authentication: payload.authentication, started }))) {
    return { status: 200, body: { success: true, live: true, delivered: false, reason: 'local_owner_only' } };
  }
  if (withheldFromAssistant(session, payload.assistantOpenedOnly)) {
    return { status: 200, body: { success: true, live: true, delivered: false, reason: NOT_ASSISTANT_OPENED } };
  }

  // WAL-2: the person on whose behalf this input is typed runs the compute it starts. When that is
  // not the window's actor, they must be authorized for this shell AND under their own cap before
  // anything is written; the window then moves to them. A user at their cap cannot run compute
  // in a drive-mate's session by typing into it.
  if (deps.claimBillingWindow && payload.userId !== undefined && payload.userId !== session.actorId) {
    const authorized = started ? true : await reauthorizeSafely(deps, payload.shellId, payload.userId, payload.authentication);
    const claim = authorized
      ? await deps.claimBillingWindow(session, payload.userId)
      : { ok: false, message: ACCESS_NOT_CONFIRMED };
    if (!claim.ok) {
      return { status: 200, body: { success: true, live: true, delivered: false, reason: claim.message ?? 'insolvent' } };
    }
  }

  session.lastInputAt = now();
  // A keystroke also RESUMES a quiesced shell (and with it the Sprite), so the
  // billing window has to restart at the instant of the write — the same call
  // the socket input path makes, for the same reason.
  if (resumeBillingClock(session)) deps.regateResumedWindow?.(session);
  session.command.write(payload.input);

  // Nobody is watching this session, so its reap is already ticking — armed
  // either by the last viewer leaving or by a headless start. An agent typing
  // into it is USE, and a command killed at the thirty-minute mark because the
  // clock started when the shell did would be exactly the surprise this whole
  // family exists to remove. Attached sessions have no armed reap to move.
  if (session.viewers.size === 0) {
    // The detached re-auth tick (`shell-handler.ts`) checks ONLY
    // `lastViewerActor` while nobody is attached — it is the tick's whole
    // notion of "who is this session's access decided against" for a
    // viewer-less session. Leaving it pinned to whoever last held that
    // identity (the creator, or an earlier sender) while a DIFFERENT
    // authorized user goes on using the session is wrong two ways at once:
    // revoking the stale identity kills work the current user is still
    // authorized to run, and revoking the current user does nothing at all.
    // A send is real, authenticated use — updating this is exactly as safe
    // as it was for that identity to be recorded at create time.
    // Only ever refresh the eviction identity to a user this request has
    // ESTABLISHED authorization for: `started` means `startSession` just
    // authorized them, otherwise an injected re-check must say so. Without
    // either, the field is ignored — see `reauthorizeViewer`.
    if (payload.userId !== undefined && payload.userId !== session.lastViewerActor.userId) {
      const authorized = started ? true : await reauthorizeSafely(deps, payload.shellId, payload.userId, payload.authentication);
      if (authorized) session.lastViewerActor = signedCallerActor(payload.userId, payload.authentication);
    }
    deps.rearmIdleReap?.(session);
  }

  return {
    status: 200,
    body: { success: true, live: true, delivered: true, ...(started ? { started: true as const } : {}) },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseBody<T>(body: string): T | undefined {
  try {
    return JSON.parse(body) as T;
  } catch {
    return undefined;
  }
}

/**
 * Map a contract-schema failure onto the per-field messages this endpoint has
 * always answered with — the caller-facing vocabulary predates the schema, and
 * agents act on these strings, so the parse must not rename them.
 *
 * Typed structurally (not as zod's own `ZodError`): the workspace resolves two
 * copies of the `zod` package across its lockfile, and a nominal import here
 * would tie this signature to whichever one happened to resolve first.
 */
function invalidFieldMessage(error: { issues: Array<{ path: PropertyKey[] }> }): string {
  switch (error.issues[0]?.path[0]) {
    case 'shellId':
      return 'Missing or invalid shellId';
    case 'input':
      return 'Missing or invalid input';
    case 'shellIds':
      return 'Missing or invalid shellIds';
    case 'limit':
      return 'Invalid limit';
    case 'start':
      return 'Invalid start';
    case 'userId':
      return 'Missing or invalid userId';
    default:
      return 'Invalid payload';
  }
}

/**
 * Pure: validate the start half of a payload, and say whether a start is
 * actually to be attempted. Carried over verbatim from the predecessor
 * (start-on-first-IO, #2206) — only the address around it changed.
 *
 * `addressable` is what makes the liveness sweep structurally incapable of
 * starting anything: a read naming SEVERAL shells is the sweep's shape, and a
 * start on it would boot one sandbox per row for a listing nobody asked to run.
 * That is REFUSED rather than quietly ignored — a caller asking for something
 * this endpoint will not do should learn it, not be told "not live" and left to
 * conclude the shell is broken.
 *
 * `hasStarter` folds in "this deployment can start sessions at all", so the
 * no-seam case answers as a plain no-start instead of erroring.
 */
export function planSessionStart(
  payload: { start?: unknown; userId?: unknown },
  { addressable, hasStarter }: { addressable: boolean; hasStarter: boolean },
): { ok: true; start: false } | { ok: true; start: true; userId: string } | { ok: false; error: string } {
  if (payload.start !== undefined && typeof payload.start !== 'boolean') return { ok: false, error: 'Invalid start' };
  if (payload.userId !== undefined && !isNonEmptyString(payload.userId)) return { ok: false, error: 'Missing or invalid userId' };
  if (payload.start !== true) return { ok: true, start: false };
  if (!addressable) return { ok: false, error: 'Invalid start' };
  // A PTY is started FOR someone: the start re-decides authorization, reserves
  // that user's concurrency slot, bills the session's payer and writes an
  // audit row. There is no anonymous shape of any of that.
  if (!isNonEmptyString(payload.userId)) return { ok: false, error: 'Missing or invalid userId' };
  if (!hasStarter) return { ok: true, start: false };
  return { ok: true, start: true, userId: payload.userId };
}

/**
 * The most recent `limit` lines of a session's ring, byte-capped.
 *
 * The ring holds raw PTY CHUNKS, not lines — a single line routinely arrives
 * across several writes, and one write routinely carries many lines — so the
 * chunks are joined before anything is counted. CR/LF is normalized to LF: the
 * consumer is a model reading text, not a terminal emulator rendering one.
 *
 * The byte cap drops WHOLE leading lines rather than slicing mid-line: a cut in
 * the middle of a line (or worse, a multi-byte character) hands the reader a
 * truncated fragment that looks like real output.
 */
export function scrollbackTail(
  session: Pick<TerminalSession, 'scrollback'>,
  limit: number,
): string {
  return tailOfLines(scrollbackLines(session.scrollback), limit);
}

/**
 * Answer liveness (+ optional scrollback) for every named shell. Pure
 * composition over injected deps — no HTTP or socket types — so it is unit
 * tested directly, exactly like `handleShellActivityRequest`.
 */
export async function handleShellReadRequest(
  deps: ShellIoDeps,
  body: string,
  /** Has the caller given up on this request? See `ShellIoDeps.startSession`. */
  abandoned: () => boolean = () => false,
): Promise<{ status: number; body: ShellReadResult }> {
  const raw = parseBody<unknown>(body);
  if (!raw || typeof raw !== 'object') {
    return { status: 400, body: { success: false, error: 'Invalid JSON' } };
  }

  // The contract schema is the validation: 1..MAX_SHELLS_PER_READ non-empty
  // ids, a bounded non-negative integer limit, a well-typed start half.
  const parsed = shellReadPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: 400, body: { success: false, error: invalidFieldMessage(parsed.error) } };
  }
  const payload: ShellReadPayload = parsed.data;

  const { shellIds } = payload;
  const limit = payload.limit ?? DEFAULT_SCROLLBACK_TAIL_LINES;

  // A start is only ever addressable when the read names ONE shell — see
  // `planSessionStart`. The liveness sweep names many, so it cannot start
  // anything no matter what it sends.
  const startPlan = planSessionStart(payload, {
    addressable: shellIds.length === 1,
    hasStarter: deps.startSession !== undefined,
  });
  if (!startPlan.ok) return { status: 400, body: { success: false, error: startPlan.error } };

  const shells = await Promise.all(shellIds.map(async (shellId): Promise<ShellReadEntry> => {
    // Reading a shell that has never run STARTS it (issue #2206). A reader has
    // no other way to get one going, and answering "never started" to a caller
    // that just asked to read it is the dead end this removes. Only ever
    // reached for a single-id read.
    const { session, started, reason } = await resolveOrStartSession(deps, shellId, startPlan, abandoned, payload.authentication, payload.assistantConversationId, payload.assistantOpenedOnly);
    if (!session) {
      return { shellId, live: false, hasOutput: false, viewers: 0, output: '', ...(reason ? { reason } : {}) };
    }
    // Liveness is the workspace's to know; a local terminal's OUTPUT is its machine owner's alone.
    if (!(await mayUseLocalSession(deps, session, { shellId, userId: payload.userId, authentication: payload.authentication, started }))) {
      return { shellId, live: true, hasOutput: session.hasOutput === true, viewers: session.viewers.size, output: '', reason: 'local_owner_only' };
    }
    if (withheldFromAssistant(session, payload.assistantOpenedOnly)) {
      return { shellId, live: true, hasOutput: session.hasOutput === true, viewers: session.viewers.size, output: '', reason: NOT_ASSISTANT_OPENED };
    }
    // A deliberate single-shell read is USE, exactly like a delivered send
    // (see `armIdleReap`) — an agent polling `read_shell` on a long build is
    // as real a consumer of this session as one typing into it, and letting
    // its reap run unmoved would kill the build out from under the very agent
    // reading it. Gated on the RAW `payload.start` flag, not `startPlan.start`
    // or `started`: this must fire on every read of an already-live session
    // too (not only the one that boots it), and it must fire independently of
    // `hasStarter` — a deployment that cannot START a new headless session can
    // still have an existing one to rearm, so tying this to start CAPABILITY
    // would be the wrong signal. `payload.start` is the caller's declared
    // intent to treat this as a real interactive read; the liveness sweep
    // never sets it, so a sweep over many viewer-less sessions can never touch
    // any of their reaps.
    if (payload.start === true && session.viewers.size === 0) {
      // Same reasoning as `handleShellSendRequest`'s identical block: the
      // detached re-auth tick checks ONLY `lastViewerActor` while nobody is
      // attached, so a DIFFERENT authorized user reading an already-live
      // session must become that identity — otherwise revoking the stale one
      // kills work the current reader is still authorized to run, and
      // revoking the current reader does nothing.
      //
      // Gated exactly as the send path is, and for the same reason: this is the
      // same trust boundary, so leaving it open would make the send-path check
      // bypassable by asking to READ instead. `payload.userId` is guaranteed
      // present here (`planSessionStart` requires it whenever `start === true`),
      // but it is still a caller-supplied identity, and an HMAC signature says
      // who is calling, not on whose behalf.
      if (payload.userId !== undefined && payload.userId !== session.lastViewerActor.userId) {
        const authorized = await reauthorizeSafely(deps, shellId, payload.userId, payload.authentication);
        if (authorized) session.lastViewerActor = signedCallerActor(payload.userId, payload.authentication);
      }
      deps.rearmIdleReap?.(session);
    }
    return {
      shellId,
      live: true,
      hasOutput: session.hasOutput === true,
      viewers: session.viewers.size,
      output: scrollbackTail(session, limit),
      ...(started ? { started: true as const } : {}),
    };
  }));

  return { status: 200, body: { success: true, shells } };
}

export interface ShellCloseDeps {
  sessionMap: Pick<TerminalSessionMap, 'getByKey'>;
  sessionKeyFor: (shellId: string) => string;
  /** End the session: hang up its PTY, tell its viewers, drop it from the map (shell-handler `closeShellSession`). */
  closeSession: (session: TerminalSession) => void;
}

/**
 * `SHELL_BRIDGE_ROUTES.close`: the web tier removed a shell, so end its live
 * session — but only a terminal on a LOCAL environment. A Sprite shell's
 * process is killed by the web tier itself (by exec id), and its stream ending
 * is what ends the session here; closing it from this side too would race that
 * kill for no gain. Access was decided by the web tier before it removed the
 * row, as for every verb on this bridge.
 */
export async function handleShellCloseRequest(
  deps: ShellCloseDeps,
  body: string,
): Promise<{ status: number; body: ShellCloseResult }> {
  const parsed = shellClosePayloadSchema.safeParse(parseBody<unknown>(body));
  if (!parsed.success) return { status: 400, body: { success: false, error: 'Invalid request' } };
  const session = deps.sessionMap.getByKey(deps.sessionKeyFor(parsed.data.shellId));
  if (!session || parseLocalEnvSandboxId(session.sandboxId) === null) {
    return { status: 200, body: { success: true, closed: false } };
  }
  deps.closeSession(session);
  return { status: 200, body: { success: true, closed: true } };
}

// Re-exported: these are the shared wire shapes (see the contract module), kept
// importable from here so call sites that think in terms of this bridge do not
// need to know where the declaration lives.
export type { ShellReadPayload, ShellReadEntry, ShellReadResult, ShellSendPayload, ShellSendResult };
