/**
 * The daemon's per-frame pipeline — thin I/O around the pure core, in the
 * order the epic fixes (invariants 3, 4, 5, 6, 7, 10):
 *
 *   grant frame → `verifyGrant` (server key pinned at enrollment; nonce;
 *   bound to THIS frame's args) → restart boundary (Codex C6) →
 *   `decideExecution` (machine policy ∩ advertised capabilities, under the
 *   computer's ACCESS LEVEL) → [`ask` the owner, then `decideExecution` again
 *   with the held Grant and a `localApproval` over the frozen request] →
 *   runner ONLY on `allow` → signed reply → audit.
 *
 * Nothing here decides anything: every verdict is imported from
 * `@pagespace/lib/env-bridge/*` (a grep test pins that). This module maps
 * verdicts to wire frames and audit lines, and calls the runners.
 *
 * The frames this receives have already been decoded (`decodeFrame`) and
 * dispatched by the session reducer (`reduceBridgeSession`) in `ws-client.ts`;
 * a frame that reaches `handle` was accepted by both. A `grant_pty_open` (M2)
 * runs the same pipeline as every grant; on `allow` the terminal is opened by
 * `pty-sessions.ts` and answered with a signed `pty_opened` carrying this
 * machine's half of the channel key exchange ([D-2]). A daemon without a PTY
 * runner advertises `pty: false`, so the core refuses `op_not_advertised`.
 * The stream frames that follow (`pty_input`, `pty_resize`, `pty_kill`) are
 * authenticated by the session's channel, not by a grant.
 *
 * SERVER POLICY. `decideExecution` intersects three inputs: the advertised
 * capabilities, the server's allow-set and the machine policy. The server's
 * say is NOT carried on the wire — it is carried by the signature over `op`.
 * PageSpace consults `drive_env_local.serverPolicy` at the one place a
 * capability is minted (`decideSign`, run by the bridge client before
 * `signGrantFrame`) and refuses to sign any op the policy excludes; a grant
 * that reaches this daemon with a valid signature is therefore, by
 * construction, an op the server allowed at the moment it signed, and
 * `verifyGrant` (run first, below) binds that `op` to this very frame. So the
 * server-policy input to `decideExecution` is satisfied by the
 * signature, and the daemon feeds it a set covering every op: nothing here
 * re-decides what the server already decided, and the daemon still enforces
 * the two inputs it alone owns — the owner's policy file and what this
 * machine advertised. Every grant, including one the server should not have
 * signed, is still subject to the owner's policy.
 *
 * THE ACCESS LEVEL (LEN-7, LEN-8). The computer's level — Files only, Ask me
 * or Full access — is stored by PageSpace and arrives as a server-signed
 * `access_level` frame on every connect and on every change. The daemon holds
 * it, decides every grant under it (the pure core applies the lower of it and
 * the policy file), and answers each update with a signed `access_level_result`
 * naming the level it EFFECTIVELY applies. An unsigned or badly signed update
 * is dropped and audited; a stale one (older than the update in force) is
 * refused, audited, and answered `applied: false` so the server is never told
 * a level was applied that was not. Until the first update arrives the daemon
 * runs at the default, Ask me — never wider than it behaved before levels
 * existed. A computer paired before levels existed is not connected by today's
 * Desktop until its owner has chosen a level in its one dialog, so nothing is
 * widened silently. Older Desktop builds enforce their own switches in their
 * own worker; this daemon carries no such limit.
 *
 * THE OWNER'S CLICK (LEN-1). A chat approval is the server-signed
 * `approvalIntent` on a re-issued grant. The daemon honours it ONLY against a
 * request it froze itself: the challenge lookup, the byte-compare against the
 * frozen request and the expiry check. The scope it carries is the server's
 * word, stored as signed (ADR 0010, accepted consequence). Until
 * 2026-12 it also demanded a WebAuthn assertion the machine verified itself
 * ("hardening B"); the founder ruled re-authentication out of the flow of
 * work, so the click is trusted on the signed-in owner's session (ADR 0010).
 */
import { GRANT_OPS, verifyGrant as libVerifyGrant, type Ed25519Verify, type Grant, type GrantVerdict, type HashBytes, type VerifyGrantInput } from './lib-core.js';
import { executionRequestForFrame, GRANT_FRAME_TYPES, grantRequestForFrame, type GrantFrame } from './lib-core.js';
import { trimTrailingSeparators } from './lib-core.js';
import { decideExecution as libDecideExecution, type DecideExecutionInput, type ExecutionVerdict, type NormalizedRequest } from './lib-core.js';
import type { AdvertisedCapabilities, MachinePolicy, ServerPolicy } from './lib-core.js';
import type { PathProbe } from './lib-core.js';
import { verifyAccessLevel, verifyPause, verifyRevoke } from './lib-core.js';
import { approvalCoverage, pendingRequestForWire } from './lib-core.js';
import { DEFAULT_ACCESS_LEVEL, effectiveAccessLevel, levelAllowsOp, lowerAccessLevel, terminalsStillAsk, type AccessLevel, type EffectiveAccessLevel } from './lib-core.js';
import { execOutputCeiling, fsReadContentCeiling, type AccessLevelFrame, type Frame, type FrameLimits, type PendingApproval } from './lib-core.js';
import type { SignWithMachineKey } from './keypair.js';
import { grantPredatesDaemon, PREDATES_DAEMON_REASON, type DaemonNonceStore } from './nonce-store.js';
import { signResultFrame, type UnsignedMachineResultFrame } from './result-signer.js';
import type { AuditLog } from './audit-log.js';
import type { ExecRunner } from './exec-runner.js';
import type { FsRunner } from './fs-runner.js';
import type { AskPrompter } from './ask.js';
import type { ApprovalsStore } from './approvals-store.js';
import type { ChallengeStore } from './challenge-store.js';
import type { PtySessions } from './pty-sessions.js';

/** What this daemon can do: shell and files always; a terminal (M2) only where the native PTY library loaded; checkpoints never (invariant 12). */
export function daemonCapabilities(pty: boolean): AdvertisedCapabilities {
  return { shell: true, pty, fs: true, checkpoint: false };
}

/**
 * The server-policy input to `decideExecution`, satisfied by the signature
 * over `op` — see "SERVER POLICY" above. Every op is listed because the
 * server has already refused, at signing, every op it does not allow; this
 * is not a policy of the daemon's own and it widens nothing.
 */
const SERVER_POLICY_CARRIED_BY_SIGNATURE: ServerPolicy = { ops: [...GRANT_OPS], checkpoint: false };

export interface DecisionGates {
  readonly verifyGrant: (input: VerifyGrantInput) => GrantVerdict;
  readonly decideExecution: (input: DecideExecutionInput) => ExecutionVerdict;
}

/** What the daemon reports about an access-level update it was sent: which level it now holds, which one it EFFECTIVELY applies, and whether it applied this update. */
export interface AccessLevelApplied {
  readonly level: AccessLevel;
  /** The lower of the level and the policy file; `none` when the machine has no usable policy and runs nothing. */
  readonly effective: EffectiveAccessLevel;
  readonly applied: boolean;
  /** The update's `issuedAt` — the server correlates the signed ack on it. */
  readonly issuedAt: number;
  /** Commands run without asking here, yet a terminal still asks (`pty_open` is not pre-approved) — said beside the level. */
  readonly terminalsAsk: boolean;
  /** Set when this is the daemon's own cap on a new socket, not a level PageSpace sent: said as such until PageSpace confirms. */
  readonly cappedOnConnect?: true;
}

export interface DispatcherDeps {
  readonly envId: string;
  readonly enrollmentId: string;
  /** The server key id this enrollment pinned; a revoke must be signed by that key. */
  readonly serverKeyId: string;
  /** SPKI DER, decoded from the machine credential. */
  readonly serverPublicKey: Uint8Array;
  /** Base64 PKCS#8 DER from the credential store. */
  readonly privateKey: string;
  readonly sign: SignWithMachineKey;
  readonly verify: Ed25519Verify;
  readonly hash: HashBytes;
  readonly now: () => number;
  readonly startedAt: number;
  readonly nonces: DaemonNonceStore;
  readonly policy: () => MachinePolicy | null;
  readonly probe: PathProbe;
  /**
   * Windows only (`platform-paths.ts`): the wire's cwd and paths into the
   * bridge form the core and the probe speak — `C:\proj\a.ts` and
   * `src\a.ts` become `/c/proj/a.ts` and `src/a.ts`, so the core's own `..`
   * check sees every segment. `null` = a path Windows would reinterpret (a
   * stream, a device, UNC). Omitted on POSIX: the wire form IS the form.
   */
  readonly toBridgePath?: (path: string) => string | null;
  /**
   * The mode an existing file already has (`path-probe.ts`, `createStatMode`).
   * `decideExecution` calls it only for an `fs_write` that names no mode, and
   * only on a confined path, to answer "will this file be executable after the
   * write?" — the Codex P1 door into the same bypass hardening A closes.
   */
  readonly statMode?: (path: string) => number | null;
  /**
   * The owner's home directory, in the same form as the request's paths
   * (bridge form on Windows). The always-ask seatbelt (LEN-9) decides against
   * it; omitted, the home-folder half of the list is not decided.
   */
  readonly homedir?: string;
  readonly execRunner: ExecRunner;
  readonly fsRunner: FsRunner;
  /** Live terminals (M2). Omitted ⇒ this daemon advertises `pty: false` and opens none. */
  readonly pty?: PtySessions;
  readonly audit: AuditLog;
  /** `null` when the daemon cannot prompt (headless); an `ask` verdict is then answered in the chat. */
  readonly ask: AskPrompter | null;
  /**
   * Durable approvals (GA wave 2): consulted by `decideExecution` after
   * normalisation, written ONLY after an owner's approval of a byte-compared
   * request. Omitted = nothing is ever remembered.
   */
  readonly approvals?: ApprovalsStore;
  /** The PATH walk (`command-resolver.ts`) that turns an exec's argv0 into the subject an approval is keyed on. */
  readonly resolveArgv0?: (name: string) => string | null;
  /** Id source for approvals the TERMINAL prompt writes (a chat click's approval takes its challenge id). */
  readonly ids?: { approvalId(): string };
  /**
   * Pending chat approvals (GA wave 2, Tier B). With a store, an `ask`
   * verdict that has no terminal to go to (or when `preferChat`) freezes the
   * request under a challenge id and answers `ask_pending:<id>`; without one
   * it is `ask_unavailable`, as before.
   */
  readonly challenges?: ChallengeStore;
  /** Send asks to the chat even when a terminal prompter exists. */
  readonly preferChat?: boolean;
  /**
   * The access level this dispatcher STARTS already holding. A real daemon
   * always starts at the default and receives the level in a signed update on
   * connect; this exists so a test can exercise one level without a frame
   * round trip, and nothing in production sets it.
   */
  readonly initialAccessLevel?: AccessLevel;
  /** Told whenever an access-level update is applied — where the daemon says the new level out loud. */
  readonly onAccessLevel?: (applied: AccessLevelApplied) => void;
  readonly log: (line: string) => void;
  /** The socket frame limit; bounds what an fs_read may return. */
  readonly limits: FrameLimits;
  /** The pure-core gates; overridable ONLY so a test can count calls. */
  readonly gates?: DecisionGates;
}

export type DispatchResult =
  /**
   * `after` runs once `frame` is on the wire — a terminal starts streaming only after its `pty_opened` was sent.
   * `abandon` runs INSTEAD when it could not be: the socket closed (or was replaced) while the grant waited.
   */
  | { readonly kind: 'reply'; readonly frame: Frame; readonly after?: () => void; readonly abandon?: () => void }
  /** A PTY stream frame applied to its session; nothing to send back. */
  | { readonly kind: 'handled' }
  | { readonly kind: 'revoke_verified' }
  /** ONE durable approval was deleted on the server's signed request (GA wave 2); the enrollment and the key stand. `frame` is the machine-signed ack to send back. */
  | { readonly kind: 'approval_revoked'; readonly approvalId: string; readonly removed: number; readonly frame: Frame }
  /** A verified STOP (GA wave 3): every in-flight process group killed, every pending challenge dropped; still connected. `frame` is the machine-signed `pause_result`. */
  | { readonly kind: 'paused'; readonly pausedAt: number; readonly killed: number; readonly dropped: number; readonly frame: Frame }
  /**
   * A verified access-level update (LEN-8), applied or refused as stale. `frame`
   * is the machine-signed `access_level_result` to send back, naming the level
   * this machine effectively applies. An unsigned or badly signed update is
   * `dropped` instead and nothing is sent.
   */
  | { readonly kind: 'access_level'; readonly level: AccessLevel; readonly effective: EffectiveAccessLevel; readonly applied: boolean; readonly frame: Frame }
  | { readonly kind: 'dropped'; readonly reason: string };

export interface Dispatcher {
  handle(frame: Frame): Promise<DispatchResult>;
  /**
   * Called for every NEW socket, before anything is sent on it: the machine runs at no more than
   * the default level until the server sends the level on this connection. Synchronous — the cap
   * is in force as soon as it returns.
   */
  onConnect(): void;
}

const isGrantFrame = (frame: Frame): frame is GrantFrame => (GRANT_FRAME_TYPES as readonly string[]).includes(frame.type);

/** The grantId to answer with when the grant itself could not be trusted; never empty (the codec requires one). */
function grantIdOf(frame: GrantFrame): string {
  const id = (frame.grant as { grantId?: unknown }).grantId;
  return typeof id === 'string' && id.length > 0 ? id : 'unknown';
}

/** Deep-freeze the request the owner is shown so it is byte-identical when it comes back as the approval. */
function freezeRequest(request: NormalizedRequest): NormalizedRequest {
  Object.freeze(request.env);
  Object.freeze(request.paths);
  if (request.writeModes !== undefined) Object.freeze(request.writeModes);
  if (request.args !== undefined) Object.freeze(request.args);
  return Object.freeze(request);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * What an untranslatable path becomes: a NUL-bearing string the core's own
 * `confinePath` refuses (`malformed` → `cwd_denied` / `path_denied`). The
 * deny therefore lands at its FIXED place in the deny order — after the
 * policy gates, like any other unconfinable path — instead of ahead of them.
 */
const UNTRANSLATABLE_PATH = '\0untranslatable';

/**
 * Windows names are case-insensitive, but the core's lexical root check is
 * not (and must stay POSIX). So an absolute path that lies under a root when
 * compared WITHOUT case has its root prefix respelled as the root is: the
 * same directory, now written the way the core compares. Only the prefix is
 * touched; the rest resolves through the probe (on-disk case), and the
 * core's second, real-path check still confines it (CodeRabbit on #3057).
 */
function foldToRootCase(path: string, roots: readonly string[]): string {
  if (!path.startsWith('/')) return path;
  const lower = path.toLowerCase();
  for (const root of roots) {
    const base = trimTrailingSeparators(root, '/');
    const rootLower = base.toLowerCase();
    if (lower === rootLower || lower.startsWith(`${rootLower}/`)) return `${base}${path.slice(base.length)}`;
  }
  return path;
}

/** The request with its cwd and paths in bridge form (root prefixes in the roots' case); anything that is not a non-empty string is left for the core's shape check. */
function toBridgeRequest(request: DecideExecutionInput['request'], toBridge: (path: string) => string | null, roots: readonly string[]): DecideExecutionInput['request'] {
  const translate = <T,>(path: T): T | string => {
    if (typeof path !== 'string' || path.length === 0) return path;
    const bridge = toBridge(path);
    return bridge === null ? UNTRANSLATABLE_PATH : foldToRootCase(bridge, roots);
  };
  return {
    ...request,
    ...(request.cwd !== undefined && { cwd: translate(request.cwd) }),
    ...(Array.isArray(request.paths) && { paths: request.paths.map(translate) }),
  };
}

export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const gates: DecisionGates = deps.gates ?? { verifyGrant: libVerifyGrant, decideExecution: libDecideExecution };
  const signer = { privateKey: deps.privateKey, sign: deps.sign, hash: deps.hash };

  /**
   * THE PAUSED LATCH (Codex P1 #3, review round 1). `killAll` ends what is
   * running, but a handler parked on an await — the terminal prompt, the
   * approval write, the challenge lookup — resumes AFTER it and would spawn.
   * So a verified pause records its `pausedAt` here, BEFORE anything is
   * killed, and every grant path re-checks `predatesPause(grant)` after each
   * await and immediately before each runner call: a grant issued at or
   * before the latched pause is refused `paused`, audited.
   *
   * There is no resume frame and none is needed: the server signs only while
   * the env is not paused, so a VERIFIED grant whose `iat` is later than the
   * latched pause is itself the proof of resume — it proceeds, and grants
   * older than the pause stay refused for good (the latch is a high-water
   * mark, never rolled back).
   */
  let pausedAt: number | null = null;
  const predatesPause = (grant: Grant): boolean => pausedAt !== null && grant.iat <= pausedAt;

  /**
   * THE ACCESS LEVEL IN FORCE (LEN-8). Starts at the default (Ask me) and
   * moves only on a verified signed update. `levelIssuedAt` is what makes an
   * older update stale — a reordered or replayed frame on the same socket can
   * never move the level back. A new socket clears it (`onConnect`): the first
   * frame there is taken as sent, behind the default-level cap.
   */
  let level: AccessLevel = deps.initialAccessLevel ?? DEFAULT_ACCESS_LEVEL;
  let levelIssuedAt: number | null = null;
  /**
   * Set when an update that arrived OUT OF ORDER lowered the level. From then on an update may
   * raise the level only if it is strictly newer than the mark: the frame that was newest before
   * is not stale by the mark alone, and replaying it would otherwise undo the lowering.
   */
  let loweredOutOfOrder = false;
  /** The level this machine EFFECTIVELY runs at: the level, lowered by the policy file in force right now. */
  const effectiveLevel = (): EffectiveAccessLevel => effectiveAccessLevel(level, deps.policy());
  /**
   * Whether a terminal may live on this computer RIGHT NOW (LEN-20): the level allows one AND the
   * policy file in force would let `decideExecution` open one — not deny-all, and `pty_open` either
   * listed or asked for (`ask` mode). Mirrors the core's own gates (no_policy, policy_deny,
   * level_denied, machine_denied), NOT the command-oriented effective level: a terminal-only
   * allowlist runs a terminal at Full access while its effective level reads Files only. Used to end
   * terminals on a level change, to refuse input and resize into them, and immediately before a
   * terminal opens. A close is never refused: closing only ever reduces.
   */
  const terminalsAllowed = (): boolean => {
    const policy = deps.policy();
    if (policy === null || policy.mode === 'deny') return false;
    if (!levelAllowsOp(level, 'pty_open')) return false;
    return policy.mode === 'ask' || policy.ops.includes('pty_open');
  };

  const reply = (unsigned: UnsignedMachineResultFrame): DispatchResult => ({ kind: 'reply', frame: signResultFrame(unsigned, signer) });

  const denied = async (grantId: string, reason: string, audit: { grant: Grant | null; op: string; verdict?: string; paths?: readonly string[] | null }): Promise<DispatchResult> => {
    // A refusal names the file too (hardening A5): the paths as requested when
    // nothing was resolved, the confined ones once they have been.
    await deps.audit.record({ grantId, principal: audit.grant?.principal ?? null, op: audit.op, verdict: audit.verdict ?? `deny:${reason}`, argsHash: audit.grant?.argsHash ?? null, exitCode: null, paths: audit.paths ?? null });
    return reply({ type: 'grant_denied', grantId, reason });
  };

  const handleGrant = async (frame: GrantFrame): Promise<DispatchResult> => {
    const request = grantRequestForFrame(frame);
    const executionRequest = executionRequestForFrame(frame);
    /**
     * What every audit line for this frame says the request was ABOUT
     * (hardening A5). It starts as the paths the server NAMED, because a grant
     * refused at the signature, the policy or confinement never resolved
     * anything; once a decision has normalised them it is replaced by the
     * confined real paths, which is what a runner would touch.
     */
    let auditPaths: readonly string[] | null = executionRequest.paths ?? null;
    /** `denied`, with the paths this frame is about attached — every refusal in this function names the file (A5). */
    const refuse = (grantId: string, reason: string, audit: { grant: Grant | null; op: string; verdict?: string }): Promise<DispatchResult> => denied(grantId, reason, { ...audit, paths: auditPaths });

    // Evict spent nonces first (synchronous, so has+add below stay atomic): the store is bounded by one TTL.
    deps.nonces.evictExpired(deps.now());
    const verdict = gates.verifyGrant({
      grant: frame.grant,
      signature: frame.sig,
      serverPublicKey: deps.serverPublicKey,
      now: deps.now(),
      nonces: deps.nonces,
      expectedEnvId: deps.envId,
      request,
      verify: deps.verify,
      hash: deps.hash,
    });
    if (!verdict.ok) return refuse(grantIdOf(frame), verdict.reason, { grant: null, op: request.op });
    const grant = verdict.grant;
    if (grantPredatesDaemon(grant.iat, deps.startedAt)) return refuse(grant.grantId, PREDATES_DAEMON_REASON, { grant, op: grant.op });
    // The latch, first: a grant issued at or before a pause runs nothing here.
    if (predatesPause(grant)) return refuse(grant.grantId, 'paused', { grant, op: grant.op });
    /** The audit word for an allow: how it came about. */
    let allowVerdict = 'allow';
    const decideInput: DecideExecutionInput = {
      grant,
      request: deps.toBridgePath === undefined ? executionRequest : toBridgeRequest(executionRequest, deps.toBridgePath, deps.policy()?.roots ?? []),
      machinePolicy: deps.policy(),
      serverPolicy: SERVER_POLICY_CARRIED_BY_SIGNATURE,
      capabilities: daemonCapabilities(deps.pty !== undefined),
      probe: deps.probe,
      ...(deps.statMode !== undefined && { statMode: deps.statMode }),
      ...(deps.homedir !== undefined && { homedir: deps.homedir }),
      // The computer's access level as PageSpace last signed it.
      accessLevel: level,
      // Durable approvals are read from the machine's own file (and this
      // process's session set) — never from anything the server sent. Always
      // consulted (an absent store is an empty set) so an `ask` verdict
      // carries the subjects a click or a prompt would approve.
      approvals: { entries: deps.approvals?.entries() ?? [], now: deps.now(), resolveArgv0: deps.resolveArgv0 ?? (() => null), hashCommand: deps.hash },
    };
    let decision = gates.decideExecution(decideInput);
    /**
     * LEN-29: on the answer to a CLICK re-issue only, whether this machine STORED the approval it
     * named — signed into the result, so the server mirrors an approval into settings only when the
     * machine holds one. A click let through without asking (the level was raised meanwhile, or an
     * approval already covered it) consumes nothing and stores nothing.
     */
    let clickRemembered: boolean | undefined = grant.approvalIntent !== undefined ? false : undefined;
    const roots = decideInput.machinePolicy?.roots ?? [];
    // From here the CONFINED paths are what any runner would touch, so they —
    // not the requested ones — are what the audit line names (A5).
    // Re-normalisation is deterministic for one frame, so every later branch
    // (the click's byte-compare, a fresh approval) resolves the same paths.
    if (decision.kind !== 'deny') auditPaths = decision.request.paths.length > 0 ? decision.request.paths : null;

    if (grant.approvalIntent !== undefined && decision.kind === 'ask') {
      // THE CLICK (Tier B, leaf 7; LEN-1). The server re-issued the request
      // with the owner's signed intent. The daemon honours it ONLY against a
      // request it froze itself: look the challenge up by id, re-normalise
      // THIS request (already done above — `decision.request`), and
      // byte-compare the two through the existing LocalApproval path. Only a
      // match writes the durable approval and runs. A server that
      // "recorded" an approval, a guessed id, or a click over different bytes
      // all stop here. A click that can NEVER match — no such question on this
      // machine (a guessed id, a restart, Stop), another principal or op, other
      // args — is `approval_unknown`: the server burns its copy. Only drift on
      // re-normalisation (an in-root link retargeted and back) is
      // `approval_mismatch`, which the server restores for another click (LEN-17).
      const intent = grant.approvalIntent;
      const now = deps.now();
      const frozen = deps.challenges?.peek(intent.challengeId, now);
      // No such frozen request on THIS machine: the click matches nothing the
      // machine framed — including a challenge the server made up.
      if (frozen === undefined) return refuse(grant.grantId, 'approval_unknown', { grant, op: grant.op, verdict: `deny:approval_unknown:unknown_challenge:${intent.challengeId}` });
      if (intent.expiresAt < now || frozen.exp < now) return refuse(grant.grantId, 'approval_expired', { grant, op: grant.op });
      if (frozen.grant.principal.userId !== grant.principal.userId || frozen.grant.op !== grant.op) {
        return refuse(grant.grantId, 'approval_unknown', { grant, op: grant.op, verdict: `deny:approval_unknown:principal:${intent.challengeId}` });
      }
      // THE BYTE-COMPARE, COMPLETE. The normalised request compared below
      // carries a command's every argument, but a WRITE's paths and modes and
      // not its bytes — so a re-issue with different content for the same
      // file used to pass it. `argsHash` is the server's digest of the frame's
      // args (every file's content included), verified against each frame
      // above; the click must name the digest of the request frozen HERE.
      if (frozen.grant.argsHash !== grant.argsHash) {
        return refuse(grant.grantId, 'approval_unknown', { grant, op: grant.op, verdict: `deny:approval_unknown:args:${intent.challengeId}` });
      }
      // A seatbelt question needs no rule of its own here: it froze with no
      // subjects, so whatever scope the click names, nothing is remembered
      // below and the next such command asks again.
      const compared = gates.decideExecution({ ...decideInput, localApproval: { grantId: grant.grantId, approvedAt: now, request: frozen.request } });
      if (compared.kind !== 'allow') {
        const reason = compared.kind === 'deny' ? compared.reason : 'approval_mismatch';
        return refuse(grant.grantId, reason, { grant, op: grant.op, verdict: `deny:${reason}:${intent.challengeId}` });
      }
      // Matched: the challenge is spent, the approval remembered under ITS id
      // (what the server can later revoke), and the frozen request runs.
      deps.challenges?.take(intent.challengeId, now);
      if (frozen.subjects !== null && intent.scope !== 'once' && deps.approvals !== undefined) {
        await deps.approvals.remember({
          approvalId: intent.challengeId,
          envId: deps.envId,
          userId: grant.principal.userId,
          op: grant.op,
          subjects: frozen.subjects,
          scope: intent.scope,
          // The `chat` scope is bound to the conversation that ASKED (LEN-3).
          ...(intent.scope === 'chat' && { conversationId: frozen.grant.principal.conversationId }),
        });
        clickRemembered = true;
      }
      // Re-checked after the await: a pause that landed meanwhile wins.
      if (predatesPause(grant)) return refuse(grant.grantId, 'paused', { grant, op: grant.op });
      decision = { kind: 'allow', request: compared.request, basis: { kind: 'fresh_approval' } };
      allowVerdict = `allow:click:${intent.challengeId}:${intent.scope}`;
    }

    if (decision.kind === 'ask') {
      // The verified Grant is HELD across the prompt; the wire grant is never
      // re-verified (its nonce is spent). The request the owner sees is frozen
      // and handed back unchanged as the approval.
      const shown = freezeRequest(decision.request);
      const subjects = decision.subjects;
      const alwaysAsk = decision.reason === 'destructive_command' ? decision.alwaysAsk : undefined;
      const sensitive = decision.reason === 'sensitive_write' ? decision.sensitive : [];
      /**
       * What the owner's card and the terminal prompt say about each file of a
       * WRITE (hardening A7): the CONFINED path that would be written, the mode
       * it would be given, how many bytes, and the machine's own reason from
       * the classifier's closed set — `null` for an ordinary file in a mixed
       * request, so every path is shown and the sensitive ones stand out. The
       * content itself never leaves the machine.
       */
      const files = frame.type === 'grant_fs_write'
        ? frame.files.map((file, index) => {
            const path = shown.paths[index] ?? file.path;
            return { path, mode: file.mode ?? null, bytes: Buffer.from(file.contentB64, 'base64').length, reason: sensitive.find((found) => found.path === path)?.reason ?? null };
          })
        : undefined;
      if (deps.ask === null || deps.preferChat === true) {
        // No terminal (or the chat is preferred) — freeze the request under a
        // challenge and let the owner's click in the chat answer it (LEN-1:
        // on a machine that pinned no passkey too).
        if (deps.challenges === undefined) return refuse(grant.grantId, 'ask_unavailable', { grant, op: grant.op });
        const pending = deps.challenges.issue({ grant, request: shown, subjects }, deps.now());
        if (pending === null) return refuse(grant.grantId, 'ask_unavailable', { grant, op: grant.op, verdict: 'deny:ask_unavailable:challenges_full' });
        await deps.audit.record({ grantId: grant.grantId, principal: grant.principal, op: grant.op, verdict: `ask:pending:${pending.id}`, argsHash: grant.argsHash, exitCode: null, paths: auditPaths });
        return reply({
          type: 'grant_denied',
          grantId: grant.grantId,
          reason: `ask_pending:${pending.id}`,
          pending: {
            challengeId: pending.id,
            expiresAt: pending.exp,
            request: pendingRequestForWire(pending.request),
            ...(files !== undefined && { files }),
            // The machine's own word for what a remembered approval would cover (LEN-3, LEN-4).
            coverage: approvalCoverage(subjects),
            ...(alwaysAsk !== undefined && { alwaysAsk }),
          },
        });
      }
      // Hardening A's `sensitive` list rides the terminal prompt too.
      const answer = await deps.ask.ask({ grantId: grant.grantId, principal: grant.principal, op: grant.op, request: shown, subjects, sensitive, ...(alwaysAsk !== undefined && { alwaysAsk }) });
      // Re-checked after the await: the owner may have pressed Stop while the prompt sat open.
      if (predatesPause(grant)) return refuse(grant.grantId, 'paused', { grant, op: grant.op });
      if (!answer.approved) return refuse(grant.grantId, 'declined', { grant, op: grant.op, verdict: 'ask:declined' });
      decision = gates.decideExecution({ ...decideInput, localApproval: { grantId: grant.grantId, approvedAt: deps.now(), request: shown } });
      // Remembered ONLY once the byte-compare allowed it, and only under the
      // subjects the owner was told about. `once` and null subjects remember nothing.
      if (decision.kind === 'allow' && subjects !== null && answer.scope !== 'once' && deps.approvals !== undefined) {
        await deps.approvals.remember({ approvalId: deps.ids?.approvalId() ?? `local_${grant.grantId}`, envId: deps.envId, userId: grant.principal.userId, op: grant.op, subjects, scope: answer.scope });
        if (predatesPause(grant)) return refuse(grant.grantId, 'paused', { grant, op: grant.op });
      }
      if (decision.kind === 'allow') decision = { ...decision, basis: { kind: 'fresh_approval' } };
      allowVerdict = `allow:approved:${answer.scope}`;
    }
    if (decision.kind === 'deny') return refuse(grant.grantId, decision.reason, { grant, op: grant.op });
    if (decision.kind !== 'allow') return refuse(grant.grantId, 'ask_unresolved', { grant, op: grant.op });
    if (decision.basis.kind === 'durable_approval') allowVerdict = `allow:approval:${decision.basis.approvalIds.join(',')}`;

    // Allow: the normalized request is the ONLY thing the runners ever see —
    // and the latch is checked one last time, immediately before any runner.
    if (predatesPause(grant)) return refuse(grant.grantId, 'paused', { grant, op: grant.op });
    const normalized = decision.request;
    const rememberedField = clickRemembered === undefined ? {} : { remembered: clickRemembered };
    try {
      switch (normalized.op) {
        case 'exec': {
          // Clamp the captured-output cap so the signed exec_result always
          // decodes under the frame limit, however high the policy maxBytes.
          const ceiling = execOutputCeiling(deps.limits);
          const bounded = normalized.maxBytes > ceiling ? { ...normalized, maxBytes: ceiling, clamped: true } : normalized;
          const outcome = await deps.execRunner.run(bounded);
          await deps.audit.record({ grantId: grant.grantId, principal: grant.principal, op: grant.op, verdict: allowVerdict, argsHash: grant.argsHash, exitCode: outcome.exitCode, paths: auditPaths });
          return reply({ type: 'exec_result', grantId: grant.grantId, exitCode: outcome.exitCode, stdoutB64: outcome.stdout.toString('base64'), stderrB64: outcome.stderr.toString('base64'), truncated: outcome.truncated, ...rememberedField });
        }
        case 'fs_read': {
          const outcome = await deps.fsRunner.read(normalized, { roots, maxContentBytes: fsReadContentCeiling(deps.limits) });
          if (outcome.kind === 'unsupported') return refuse(grant.grantId, `unsupported_${outcome.reason}`, { grant, op: grant.op });
          if (outcome.kind === 'too_large') return refuse(grant.grantId, 'too_large', { grant, op: grant.op, verdict: `deny:too_large:${outcome.size}>${outcome.maxContentBytes}` });
          if (outcome.kind === 'error') return refuse(grant.grantId, 'fs_error', { grant, op: grant.op, verdict: `deny:fs_error:${outcome.error}` });
          await deps.audit.record({ grantId: grant.grantId, principal: grant.principal, op: grant.op, verdict: allowVerdict, argsHash: grant.argsHash, exitCode: null, paths: auditPaths });
          return reply({ type: 'fs_read_result', grantId: grant.grantId, found: outcome.found, ...(outcome.contentB64 !== undefined && { contentB64: outcome.contentB64 }), ...rememberedField });
        }
        case 'fs_write': {
          const files = frame.type === 'grant_fs_write' ? frame.files.map((file) => ({ contentB64: file.contentB64, mode: file.mode ?? null })) : [];
          const outcome = await deps.fsRunner.write(normalized, files, { roots });
          await deps.audit.record({ grantId: grant.grantId, principal: grant.principal, op: grant.op, verdict: outcome.ok ? allowVerdict : `${allowVerdict}:write_failed:${outcome.error ?? ''}`, argsHash: grant.argsHash, exitCode: null, paths: auditPaths });
          return reply({ type: 'fs_write_result', grantId: grant.grantId, ok: outcome.ok, ...(outcome.error !== undefined && { error: outcome.error }), ...rememberedField });
        }
        case 'pty_open': {
          if (deps.pty === undefined || frame.type !== 'grant_pty_open') return refuse(grant.grantId, 'unsupported', { grant, op: grant.op });
          // Re-checked here, after every await: the level or the policy may have dropped while the owner answered.
          if (!terminalsAllowed()) return refuse(grant.grantId, 'level_denied', { grant, op: grant.op });
          // The server's half of the exchange is read from the frame the grant was VERIFIED against (`ephPub` is inside argsHash).
          const opened = deps.pty.open({ grant, request: normalized, cols: frame.cols, rows: frame.rows, serverEphPub: frame.ephPub });
          if (!opened.ok) return refuse(grant.grantId, opened.reason, { grant, op: grant.op });
          await deps.audit.record({ grantId: grant.grantId, principal: grant.principal, op: grant.op, verdict: `${allowVerdict}:pty:${opened.sessionId}`, argsHash: grant.argsHash, exitCode: null, paths: auditPaths });
          // Re-checked after the await, as before every runner: a Stop that landed meanwhile wins.
          if (predatesPause(grant)) {
            opened.abort();
            return refuse(grant.grantId, 'paused', { grant, op: grant.op });
          }
          return { kind: 'reply', frame: signResultFrame({ type: 'pty_opened', grantId: grant.grantId, sessionId: opened.sessionId, ephPub: opened.ephPub }, signer), after: opened.start, abandon: opened.abort };
        }
      }
    } catch (error) {
      deps.log(`runner refused grant ${grant.grantId}: ${messageOf(error)}`);
      return refuse(grant.grantId, 'runner_refused', { grant, op: grant.op, verdict: `deny:runner_refused:${messageOf(error)}` });
    }
  };

  const handleRevoke = async (frame: Extract<Frame, { type: 'revoke' }>): Promise<DispatchResult> => {
    const verdict = verifyRevoke({ frame, envId: deps.envId, enrollmentId: deps.enrollmentId, keyId: deps.serverKeyId, issuedAt: frame.issuedAt, serverPublicKey: deps.serverPublicKey, verify: deps.verify });
    if (!verdict.ok) {
      await deps.audit.record({ grantId: null, principal: null, op: 'revoke', verdict: frame.approvalId !== undefined ? 'dropped:approval_revoke_bad_signature' : 'dropped:revoke_bad_signature', argsHash: null, exitCode: null });
      return { kind: 'dropped', reason: 'revoke_bad_signature' };
    }
    if (frame.approvalId !== undefined) {
      // THE ASYMMETRY (GA wave 2, leaf 8): this frame can delete exactly one
      // approval by id — verified under the approval-revoke domain — and can
      // add none; this branch never touches the key or the enrollment. The one
      // way the server adds an approval is elsewhere: a click it signs for a
      // request this machine froze (ADR 0010, accepted consequence).
      const removed = deps.approvals === undefined ? 0 : await deps.approvals.revoke(frame.approvalId);
      if (removed === null) {
        // The file still holds it and could not be rewritten: the approval is
        // still in force here, so NO ack is signed. The server keeps it owed
        // and replays it on the next hello (Codex P1 on #2590).
        await deps.audit.record({ grantId: null, principal: null, op: 'revoke', verdict: `dropped:approval_revoke_write_failed:${frame.approvalId}`, argsHash: null, exitCode: null });
        return { kind: 'dropped', reason: 'approval_revoke_write_failed' };
      }
      await deps.audit.record({ grantId: null, principal: null, op: 'revoke', verdict: `approval_revoked:${frame.approvalId}:${removed}`, argsHash: null, exitCode: null });
      // The ACK (Codex P2 on #2583): machine-signed over {approvalId, removed}, so the server can only ever claim what this machine did.
      return { kind: 'approval_revoked', approvalId: frame.approvalId, removed, frame: signResultFrame({ type: 'approval_revoke_result', approvalId: frame.approvalId, removed }, signer) };
    }
    await deps.audit.record({ grantId: null, principal: null, op: 'revoke', verdict: 'revoked', argsHash: null, exitCode: null });
    return { kind: 'revoke_verified' };
  };

  /**
   * STOP (GA wave 3). The server's signed `pause` — under its own domain, so
   * nothing that verifies here could ever have been a revoke — means the
   * OWNER pressed Stop while something might be running on this machine.
   * Verified: kill every process group this daemon started (the whole
   * point: a `curl … | sh` the owner just saw in the activity panel dies
   * here, not at its own leisure), drop every pending challenge (a click for
   * a request frozen BEFORE the pause must match nothing after Resume), audit
   * it, and ack with a machine-signed `pause_result` the server correlates on
   * `pause:<envId>:<pausedAt>`. The socket stays: the machine is not the
   * thing being stopped, its grants are. Unverified ⇒ dropped + audited,
   * nothing killed.
   */
  const handlePause = async (frame: Extract<Frame, { type: 'pause' }>): Promise<DispatchResult> => {
    const verdict = verifyPause({ frame, envId: deps.envId, enrollmentId: deps.enrollmentId, keyId: deps.serverKeyId, issuedAt: frame.issuedAt, serverPublicKey: deps.serverPublicKey, verify: deps.verify });
    if (!verdict.ok) {
      await deps.audit.record({ grantId: null, principal: null, op: 'pause', verdict: 'dropped:pause_bad_signature', argsHash: null, exitCode: null });
      return { kind: 'dropped', reason: 'pause_bad_signature' };
    }
    // Latched BEFORE the kill (and never rolled back): a handler resuming from an await after this point sees it.
    pausedAt = Math.max(pausedAt ?? 0, frame.pausedAt);
    const killed = deps.execRunner.killAll() + (deps.pty?.killAll() ?? 0);
    const dropped = deps.challenges?.clear() ?? 0;
    await deps.audit.record({ grantId: null, principal: null, op: 'pause', verdict: `paused:killed:${killed}`, argsHash: null, exitCode: null });
    return { kind: 'paused', pausedAt: frame.pausedAt, killed, dropped, frame: signResultFrame({ type: 'pause_result', envId: deps.envId, pausedAt: frame.pausedAt, killed }, signer) };
  };

  /**
   * THE ACCESS LEVEL (LEN-8). A verified update is applied at once — before
   * the audit await resumes, so the very next grant is decided under it —
   * and answered with a signed `access_level_result` naming the level this
   * machine EFFECTIVELY applies. A stale update (older than the one in force)
   * is refused and audited, and answered `applied: false` so the server is
   * never told a level was applied that was not. Unsigned or badly signed ⇒
   * dropped + audited, nothing applied.
   */
  const handleAccessLevel = async (frame: AccessLevelFrame): Promise<DispatchResult> => {
    const verdict = verifyAccessLevel({ frame, envId: deps.envId, enrollmentId: deps.enrollmentId, keyId: deps.serverKeyId, issuedAt: frame.issuedAt, serverPublicKey: deps.serverPublicKey, verify: deps.verify });
    if (!verdict.ok) {
      await deps.audit.record({ grantId: null, principal: null, op: 'access_level', verdict: `dropped:access_level_${verdict.reason}`, argsHash: null, exitCode: null });
      return { kind: 'dropped', reason: `access_level_${verdict.reason}` };
    }
    // STALE is a rule about RAISING, and only about raising. An update that is older than the
    // newest one seen may not move the level up — a reordered or replayed frame never does. An
    // update that LOWERS (or leaves) the level is applied whatever its age: a correctly signed
    // lower level is always safe to take, it can only make the machine ask more or run less, and
    // refusing it left the machine above the level the owner set whenever this server replica's
    // clock was behind the last one's (a review finding). The mark never moves back.
    const raising = frame.level !== level && lowerAccessLevel(frame.level, level) === level;
    const stale = levelIssuedAt !== null && frame.issuedAt < levelIssuedAt;
    // After an out-of-order lowering, even the frame that was newest may not raise: it must be newer than the mark.
    const notNewEnoughToRaise = levelIssuedAt !== null && (stale || (loweredOutOfOrder && frame.issuedAt <= levelIssuedAt));
    if (raising && notNewEnoughToRaise) {
      const effective = effectiveLevel();
      await deps.audit.record({ grantId: null, principal: null, op: 'access_level', verdict: `dropped:access_level_stale:${frame.level}:${frame.issuedAt}<${levelIssuedAt}`, argsHash: null, exitCode: null });
      return { kind: 'access_level', level, effective, applied: false, frame: signResultFrame({ type: 'access_level_result', envId: deps.envId, issuedAt: frame.issuedAt, level: frame.level, effectiveLevel: effective === 'none' ? null : effective, applied: false }, signer) };
    }
    level = frame.level;
    if (stale) loweredOutOfOrder = true;
    else {
      levelIssuedAt = frame.issuedAt;
      loweredOutOfOrder = false;
    }
    const effective = effectiveLevel();
    // LEN-20: a level that no longer allows terminals ends every one open, as Stop does — synchronously,
    // before any await, so a pty frame handled concurrently already finds them gone. Input into them is
    // refused from here on (the `pty_*` branch below), whatever is still in flight on the socket.
    const terminalsKilled = !terminalsAllowed() && deps.pty !== undefined ? deps.pty.killAll() : null;
    deps.onAccessLevel?.({ level, effective, applied: true, issuedAt: frame.issuedAt, terminalsAsk: effective !== 'none' && terminalsStillAsk(level, deps.policy()) });
    await deps.audit.record({ grantId: null, principal: null, op: 'access_level', verdict: `access_level:${frame.level}:effective:${effective}`, argsHash: null, exitCode: null });
    if (terminalsKilled !== null) await deps.audit.record({ grantId: null, principal: null, op: 'access_level', verdict: `terminals_ended:${effective}:killed:${terminalsKilled}`, argsHash: null, exitCode: null });
    return { kind: 'access_level', level, effective, applied: true, frame: signResultFrame({ type: 'access_level_result', envId: deps.envId, issuedAt: frame.issuedAt, level: frame.level, effectiveLevel: effective === 'none' ? null : effective, applied: true }, signer) };
  };

  /**
   * A NEW SOCKET. This dispatcher outlives its sockets, so the level it holds may be one the owner
   * LOWERED while the machine was away. Until the server sends the level on this connection (it is
   * sent on every hello), the machine runs at no more than the default: a grant that arrives ahead
   * of the frame is decided under that, never under the stale, higher level (a review finding —
   * until this, the first command after a reconnect could run with no card). Never raises: a Files
   * only computer stays Files only. The staleness mark is cleared: the first level frame on the new socket applies as sent.
   */
  // Synchronous on purpose: the cap is in force the moment this returns, before the socket exists,
  // and it costs the socket client no extra wait. Only the audit line is left to complete.
  const onConnect = (): void => {
    // A new socket forgets the mark (LEN-20 review): the server sends the level on every hello, and
    // that frame is taken as sent — a replayed lowering on the last socket, or a replica whose clock is
    // behind, cannot hold the machine below its level past it. Safe: the cap below already holds the
    // machine at no more than the default until that frame arrives.
    levelIssuedAt = null;
    loweredOutOfOrder = false;
    const capped = lowerAccessLevel(level, DEFAULT_ACCESS_LEVEL);
    if (capped === level) return;
    level = capped;
    const effective = effectiveLevel();
    deps.audit
      .record({ grantId: null, principal: null, op: 'access_level', verdict: `access_level:capped_on_connect:${level}:effective:${effective}`, argsHash: null, exitCode: null })
      .catch((error: unknown) => deps.log(`access level audit write failed on connect: ${error instanceof Error ? error.message : String(error)}`));
    deps.onAccessLevel?.({ level, effective, applied: true, issuedAt: deps.now(), terminalsAsk: effective !== 'none' && terminalsStillAsk(level, deps.policy()), cappedOnConnect: true });
  };

  return {
    onConnect,
    async handle(frame) {
      if (frame.type === 'ping') return { kind: 'reply', frame: { type: 'pong', ts: deps.now() } };
      if (frame.type === 'revoke') return handleRevoke(frame);
      if (frame.type === 'pause') return handlePause(frame);
      if (frame.type === 'access_level') return handleAccessLevel(frame);
      if (isGrantFrame(frame)) return handleGrant(frame);
      if (frame.type === 'pty_input' || frame.type === 'pty_resize' || frame.type === 'pty_kill') {
        if (deps.pty === undefined) {
          await deps.audit.record({ grantId: null, principal: null, op: frame.type, verdict: 'dropped:unsupported_frame', argsHash: null, exitCode: null });
          return { kind: 'dropped', reason: 'unsupported_frame' };
        }
        // LEN-20: no input into a terminal on a computer that no longer allows one. A close always
        // passes: it only ever reduces. A refused input also ends what is still open — the policy file
        // can disable terminals with no level frame to end them.
        if (frame.type !== 'pty_kill' && !terminalsAllowed()) {
          const ended = deps.pty.killAll();
          if (ended > 0) await deps.audit.record({ grantId: null, principal: null, op: frame.type, verdict: `terminals_ended:policy:killed:${ended}`, argsHash: null, exitCode: null });
          await deps.audit.record({ grantId: null, principal: null, op: frame.type, verdict: `dropped:pty_level_denied:${frame.sessionId}`, argsHash: null, exitCode: null });
          return { kind: 'dropped', reason: 'pty_level_denied' };
        }
        // The session's channel authenticates it; `handle` audits every refusal itself.
        const dropped = await deps.pty.handle(frame);
        return dropped === null ? { kind: 'handled' } : { kind: 'dropped', reason: dropped };
      }
      await deps.audit.record({ grantId: null, principal: null, op: frame.type, verdict: 'dropped:unsupported_frame', argsHash: null, exitCode: null });
      return { kind: 'dropped', reason: 'unsupported_frame' };
    },
  };
}
