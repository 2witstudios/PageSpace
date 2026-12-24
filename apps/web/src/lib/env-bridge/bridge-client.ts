/**
 * Env-bridge client — the server side of one request to a LOCAL environment:
 * sign the grant (invariant 3), send it over the env's AUTHORIZED socket
 * only (invariant 6), correlate the reply by grantId with a deadline from
 * `resolveTimeout`, and hand the reply to the caller ONLY after its machine
 * signature verified (invariant 7).
 *
 * This is the seam the t09 host (`local-env-sandbox-host.ts`) will call; the
 * socket route calls `handleMachineResult` for every result frame it decodes.
 * Everything with a side effect is injected so the contract is testable with
 * fake sockets and fake timers; `getEnvBridgeClient()` binds the real
 * registry, key ring and clock.
 */
import type { WebSocket } from 'ws';
import { encodeFrame } from '@pagespace/lib/env-bridge/frame-codec';
import type { ApprovalIntent, GrantPrincipal } from '@pagespace/lib/env-bridge/grant';
import { grantRequestForFrame, type GrantFrame, type GrantRequest, type UnsignedGrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import { canonicalizeArgs } from '@pagespace/lib/env-bridge/grant';
import { decideSign, type SignDenyReason } from '@pagespace/lib/env-bridge/decide-sign';
import { parseServerPolicy } from '@pagespace/lib/env-bridge/policy-types';
import { askingAgentInProduction } from '@/lib/drive-envs/asking-agent';
import { DESKTOP_PERMISSION_DENIED } from '@pagespace/lib/env-bridge/desktop-pairing';
import { accessLevelBindingId, approvalRevokeBindingId, machineResultBindingId, pauseBindingId, type AccessLevelFrame, type MachineResultFrame, type PauseFrame, type RevokeFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { parseAccessLevel, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { agentExceptionFor, askMeApplies, parseAgentExceptions } from '@pagespace/lib/env-bridge/agent-exceptions';
import type { ServerSigningKeyring } from '@pagespace/lib/env-bridge/server-signing-key';
import { logger } from '@pagespace/lib/logging/logger-config';
import { loadServerSigningKeyring } from '@pagespace/lib/auth/env-bridge-signing-key';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import { audit } from '@pagespace/lib/audit/audit-log';
import { summarizeGrantRequest, toDriveEnvActivityDTO, type DriveEnvGrantAuditRecord, type GrantAuditStore } from '@pagespace/lib/services/drive-envs/grant-audit-store';
import { broadcastEnvActivity } from '@/lib/websocket/env-activity-events';
import { getAuthorizedEnvConnection, getEnvConnectionMetadata, onEnvConnectionLost } from '@/lib/websocket/ws-env-connections';
import { RequestCorrelator, CorrelationError, grantCorrelatorTimeoutMs, type CorrelationFailureKind } from './correlator';
import { signGrantFrame, type GrantIdSource } from './grant-signer';
import { envBridgeHash } from './crypto';
import { verifyResultFromMachine } from './result-verifier';
import { getPendingApprovalStore, type PendingApprovalStore } from './pending-approvals';

/** The reason prefix a daemon answers with while a request waits for its owner's click. */
export const ASK_PENDING_PREFIX = 'ask_pending:';

/**
 * `audit_unavailable` (GA wave 3): the server-side audit row could not be
 * written at sign time, so the grant was NOT sent. Audit is one of the two
 * layers standing in for a sandbox on this surface ([D-1]); a grant that ran
 * with no server record would be exactly the silent degradation invariant 12
 * forbids, so the row comes first and its failure is the request's failure.
 */
export type EnvBridgeFailureKind = CorrelationFailureKind | 'not_connected' | 'signing_key_unavailable' | 'ttl_too_long' | 'server_denied' | 'audit_unavailable' | 'paused' | 'revoke_pending' | 'assistant_access_denied' | typeof DESKTOP_PERMISSION_DENIED;

/** Every reason the server refuses to mint: `decideSign`'s, plus the replay debt (Codex P1, review round 1). */
export type RefusalReason = SignDenyReason | 'revoke_pending' | 'agent_no_access';

export class EnvBridgeError extends Error {
  constructor(
    readonly kind: EnvBridgeFailureKind,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'EnvBridgeError';
  }
}

/** What the client needs to know about the socket a frame arrived on / goes out on. */
export interface EnvSocketFacts {
  readonly envId: string;
  readonly machinePublicKey: string | null;
  readonly serverKeyId: string | null;
  /**
   * The access level the machine has SIGNED FOR on this socket (LEN-8's ack),
   * or absent while none has been. LEN-19: what the server may rely on the
   * machine to enforce — never the stored level alone.
   */
  readonly accessLevelAcked?: AccessLevel;
}

/**
 * The facts of the `drive_env_local` sibling this client needs: what
 * `decideSign` consults (`revokedAt`, `serverPolicy` — UNPARSED jsonb, parsed
 * strictly here) and who to tell (`ownerId` — the audit's activity hook fires
 * under the machine OWNER's id, never the principal's; [D-6]).
 */
export type SigningSibling = {
  readonly ownerId: string;
  readonly revokedAt: Date | null;
  readonly pausedAt: Date | null;
  readonly serverPolicy: unknown;
  readonly enrollmentId?: string;
  /** `drive_env_local.accessLevel` — UNPARSED, parsed strictly here. `null`/absent = a computer paired before levels existed. */
  readonly accessLevel?: unknown;
  /** `drive_env_local.agentExceptions` — UNPARSED jsonb, parsed strictly here (LEN-13). */
  readonly agentExceptions?: unknown;
};

/**
 * The per-agent exception that applies to a request (LEN-13, LEN-14): from
 * the computer's stored exceptions and the agent that asked — `null` for the
 * global assistant (the built-in Imago included, ADR 0007), a page id for a
 * conversation on that page, `undefined` for the computer owner's own
 * terminal pane (`shell:<id>`, LEN-21), which no exception names, and then
 * nothing applies. A drive chat or an unknown conversation never reaches here
 * as `undefined`: its resolution rejects (LEN-30) and the grant is refused.
 *
 * WHICH agent that is, is `asking-agent.ts`'s one answer — never decided here.
 */
export function exceptionForAgent(sibling: Pick<SigningSibling, 'agentExceptions'>, agentPageId: string | null | undefined): { readonly level: 'no_access' | 'ask_me' } | null {
  if (agentPageId === undefined) return null;
  const exceptions = parseAgentExceptions(sibling.agentExceptions ?? []);
  return exceptions === null ? null : agentExceptionFor(exceptions, agentPageId);
}

/** The computer's stored exceptions, strictly read: none, a well-formed list, or a list that is present and does not parse. */
export type StoredExceptions = { readonly kind: 'none' } | { readonly kind: 'list' } | { readonly kind: 'malformed' };

/**
 * Fail closed on a row that cannot be read: a list that is present and is not
 * a well-formed list of exceptions is `malformed`, and the chokepoint refuses
 * to sign for the computer until the owner saves the list again — the same
 * answer the reach policy gives. Nothing is ever widened by a bad row.
 */
export function storedExceptions(sibling: Pick<SigningSibling, 'agentExceptions'>): StoredExceptions {
  if (sibling.agentExceptions === undefined || sibling.agentExceptions === null) return { kind: 'none' };
  const parsed = parseAgentExceptions(sibling.agentExceptions);
  if (parsed === null) return { kind: 'malformed' };
  return parsed.length === 0 ? { kind: 'none' } : { kind: 'list' };
}

/**
 * Which agent a conversation asks for, for the production chokepoint (LEN-13,
 * LEN-14) — `askingAgentInProduction`: the conversation's own row, and the
 * requester's built-in Imago page answered as the global assistant.
 *
 * FAIL CLOSED. A missing row, a read that fails, or a page conversation that
 * names no page THROWS. None of them is "no exception": each is a computer the
 * exceptions cannot be matched against, and the chokepoint refuses the grant
 * rather than sign past a cut-off. (Until a review caught it, a failed read
 * here read as `undefined`, and the grant was signed.)
 */

/** The ops whose answer differs between Ask me and Full access: the only ones the mark changes. */
const LEVEL_GATED_OPS: ReadonlySet<string> = new Set(['exec', 'pty_open']);

/**
 * Whether the server can rely on the machine running this request at Full
 * access (LEN-19): the STORED level is Full access AND the machine has signed
 * for Full access on this socket. Ask me and Full access sign the same ops, so
 * the server cannot refuse its way to "ask" — only the mark can. Without this,
 * a lowering (Full → Ask me) left the machine running every command silently
 * until its next heartbeat ack (≤ 35 s, longer across replicas), and an
 * unacknowledged raising was never a risk the mark needed to cover.
 */
export function machineConfirmedFullAccess(sibling: Pick<SigningSibling, 'accessLevel'>, acked: AccessLevel | undefined): boolean {
  return parseAccessLevel(sibling.accessLevel) === 'full_access' && acked === 'full_access';
}

/**
 * Whether this grant carries the Ask me mark: the request is decided at most
 * at Ask me on the machine. Set for a command or terminal when the server has
 * not seen the machine confirm Full access (LEN-19), or when the asking agent
 * has an Ask me exception on a Full access computer (LEN-14). It can only lower.
 */
export function grantNeedsApprovalMark(input: {
  readonly op: string;
  readonly sibling: Pick<SigningSibling, 'agentExceptions' | 'accessLevel'>;
  readonly acked: AccessLevel | undefined;
  readonly agentPageId: string | null | undefined;
  readonly hasExceptionList: boolean;
}): boolean {
  if (!LEVEL_GATED_OPS.has(input.op)) return false;
  if (!machineConfirmedFullAccess(input.sibling, input.acked)) return true;
  return input.hasExceptionList && approvalRequiredFor(input.sibling, input.agentPageId);
}

/** Whether the asking agent's exception asks for the mark (LEN-14): an Ask me exception, on a computer set to Full access. It can only lower. */
export function approvalRequiredFor(sibling: Pick<SigningSibling, 'agentExceptions' | 'accessLevel'>, agentPageId: string | null | undefined): boolean {
  const exception = exceptionForAgent(sibling, agentPageId);
  return exception !== null && askMeApplies(exception.level, parseAccessLevel(sibling.accessLevel));
}

/** The server-side audit writes (GA wave 3). The production store; a fake in tests. */
export type GrantAuditWriter = Pick<GrantAuditStore, 'recordSign' | 'recordRefusal' | 'recordResult'>;

export interface EnvBridgeClientDeps {
  readonly correlator: RequestCorrelator<MachineResultFrame>;
  /** The env's sibling row, read fresh per grant — `DriveEnvStore.findLocalByEnvId`. `null` = no sibling (a dead local env). */
  readonly findLocalByEnvId: (envId: string) => Promise<SigningSibling | null>;
  /**
   * Which agent a conversation asks for (LEN-13, LEN-14): `null` = the global
   * assistant (the requester's built-in Imago included), a page id = a
   * conversation on that page, `undefined` = the computer owner's own terminal
   * pane (`shell:<id>`, LEN-21). A conversation tied to no agent page rejects
   * (LEN-30), so a computer with exceptions refuses it.
   * Takes the conversation the grant will name and the REQUESTER, whose
   * built-in assistant pages are the ones that count. Omitted = no agent is
   * ever recognised, so no exception is applied here (tests supply one;
   * production reads the row).
   * A REJECTION means the agent could not be resolved, and the chokepoint
   * refuses the grant: it is never read as `undefined`.
   */
  readonly agentPageIdFor?: (conversationId: string, userId: string, ownerId: string) => Promise<string | null | undefined>;
  /** `LOCAL_ENVS_ENABLED` for this deployment, read per grant so a flag flip needs no restart. */
  readonly flagEnabled: () => boolean;
  /** Every refusal to sign is audited; this is the hook (production: the security audit log). */
  readonly onSignRefused?: (info: { envId: string; op: string; reason: RefusalReason; principal: GrantPrincipal }) => void;
  /** The env's socket IFF authorized and open — `getAuthorizedEnvConnection`. */
  readonly getAuthorizedConnection: (envId: string) => WebSocket | undefined;
  readonly getSocketFacts: (ws: WebSocket) => EnvSocketFacts | undefined;
  /** Lazy: loading the ring throws when no key is configured, and a Sprite-only deployment must never trip on it. */
  readonly keyring: () => Pick<ServerSigningKeyring, 'get'>;
  readonly now: () => number;
  readonly ids: GrantIdSource;
  /** Observability hook for a result that failed verification (audit/log). */
  readonly onUnverified?: (info: { envId: string; grantId: string; frameType: MachineResultFrame['type']; reason: string }) => void;
  /** Where a daemon's `ask_pending` answer is remembered for the owner's click (GA wave 2). Omitted = the process-wide store. */
  readonly pendingApprovals?: PendingApprovalStore;
  /**
   * The server side of the audit (GA wave 3, invariant 10): a row per grant,
   * keyed by `grantId` so it joins the daemon's JSONL. REQUIRED, not optional
   * — a client with no audit would be a silent degradation. The sign-time
   * write runs BEFORE the frame goes out and its failure fails the request
   * (`audit_unavailable`); the result-time write cannot un-run anything and
   * is logged on failure.
   */
  readonly grantAudit: GrantAuditWriter;
  /** Every audit row, as written, under the machine OWNER's id — the live activity panel's feed (GA wave 3, leaf 2). */
  readonly onActivity?: (row: DriveEnvGrantAuditRecord, ownerId: string) => void;
}

export type MachineResultDisposition = 'delivered' | 'unverified' | 'dropped_unknown_grant' | 'dropped_unregistered_socket' | 'dropped_wrong_env';

/** Built on first use, never at import (see ws-env-connections.ts for why). */
let clientLogger: ReturnType<typeof logger.child> | null = null;
function log(): ReturnType<typeof logger.child> {
  clientLogger ??= logger.child({ component: 'env-bridge-client' });
  return clientLogger;
}

/** The audit verdict for a VERIFIED machine answer — the closed vocabulary the table docblock names. */
export function resultVerdict(result: MachineResultFrame): { verdict: string; exitCode: number | null } {
  switch (result.type) {
    case 'exec_result':
      return { verdict: 'completed', exitCode: result.exitCode };
    case 'fs_read_result':
      return { verdict: 'completed', exitCode: null };
    case 'fs_write_result':
      return { verdict: result.ok ? 'completed' : 'completed:write_failed', exitCode: null };
    case 'grant_denied':
      return { verdict: result.reason.startsWith(ASK_PENDING_PREFIX) ? result.reason : `denied:${result.reason}`, exitCode: null };
    case 'pty_opened':
      // The terminal is open (M2); how it ends is its own story, not this grant's.
      return { verdict: 'completed:pty_opened', exitCode: null };
    case 'approval_revoke_result':
    case 'pause_result':
    case 'access_level_result':
      // Never an answer to a grant; correlated on their own binding ids. Named so the switch stays exhaustive.
      return { verdict: 'failed:unexpected_frame', exitCode: null };
  }
}

export class EnvBridgeClient {
  constructor(private readonly deps: EnvBridgeClientDeps) {}

  /** Per-env holds (GA wave 3, leaf 5): while one is set, `sendGrant` for that env waits for it — the reconnect replay of owed approval revokes runs BEFORE any grant is signed. */
  private readonly holds = new Map<string, Promise<void>>();
  /**
   * Envs whose last replay did NOT settle every owed revoke (Codex P1, review
   * round 1). A hold releases into one of two states: open, or BLOCKED — and
   * blocked means every grant is refused typed `revoke_pending` (audited as a
   * refusal, never hung) until a later hello's replay is fully acknowledged.
   * The machine may still hold an approval the owner revoked; nothing is
   * signed for it meanwhile.
   */
  private readonly blocked = new Set<string>();

  /**
   * Run `work` while holding every grant for `envId`; `work` answers whether
   * the env may OPEN. `true` releases the hold into open; `false` — or a
   * throw, which is an unknown debt — releases it into BLOCKED. A grant that
   * arrived during the hold proceeds, or is refused, afterwards. Holds do not
   * nest: a second call replaces the first only after it settles.
   */
  async withHold(envId: string, work: () => Promise<boolean>): Promise<boolean> {
    const previous = this.holds.get(envId) ?? Promise.resolve();
    let opened = false;
    const current = previous
      .then(work, work)
      .then((ok) => {
        opened = ok;
      })
      .catch((error: unknown) => {
        opened = false;
        log().error('Held work for env failed; the env stays blocked', { envId, error: error instanceof Error ? error.message : String(error), action: 'hold_failed' });
      })
      .then(() => {
        if (opened) this.blocked.delete(envId);
        else this.blocked.add(envId);
      });
    this.holds.set(envId, current);
    try {
      await current;
    } finally {
      if (this.holds.get(envId) === current) this.holds.delete(envId);
    }
    return opened;
  }

  /** Whether the env is refusing grants because a revoke it owes the machine is still unacknowledged. */
  isBlocked(envId: string): boolean {
    return this.blocked.has(envId);
  }

  /**
   * Send one granted request to the env and await its VERIFIED result.
   * Rejects with a typed `EnvBridgeError` on every failure path.
   *
   * **The server's say comes FIRST** (GA wave 1, invariant 4). `decideSign`
   * runs over the env's sibling row before the socket is looked up and before
   * `signGrantFrame` is reached: a refusal never touches the signing key,
   * never mints a grant id, and the daemon never sees a frame. Signing is the
   * chokepoint because the grant IS the capability — refusing to mint beats
   * asking a daemon we do not control to refuse what we minted.
   *
   * `onSigned` hears whether the grant told the machine to ask its owner first.
   */
  async sendGrant(input: { envId: string; frame: UnsignedGrantFrame; principal: GrantPrincipal; approvalIntent?: ApprovalIntent; assistant?: true; authorizeAssistantRequest?: () => Promise<boolean>; onSigned?: (signed: { approvalRequired: boolean }) => void }): Promise<MachineResultFrame> {
    // The op is the same projection the signer and the daemon's gate use on
    // the frame as sent (grant/sig are envelope, so placeholders change nothing).
    // The request projection both sides hash (`grantArgsForFrame`): the op the
    // gate decides on, the argsHash the audit row carries even for a refusal
    // (so a refused request is still findable by the same key a signed one
    // would have had), and the one line a person reads.
    const request = grantRequestForFrame({ ...input.frame, grant: {}, sig: '' } as GrantFrame);
    const op = request.op;
    const argsHash = envBridgeHash(canonicalizeArgs(request.args));
    const summary = summarizeGrantRequest(request);
    // WHICH AGENT is asking (LEN-13, LEN-14), resolved from the conversation
    // the grant will name — never from a caller's say-so — for the REQUESTER,
    // whose built-in Imago counts as the global assistant (ADR 0007) — so a
    // page agent cannot arrive as the global assistant, nor the other way
    // round. Looked up ONCE per grant, and only when the computer carries an
    // exception at all: a computer with none pays nothing for the feature.
    // A rejection is NOT caught. A lookup that fails is not "no exception": until a review caught
    // it, `.catch(() => undefined)` here let a failed or missing conversation read sign a grant for
    // an agent the owner had cut off. `refuseUnlessAgentMayAsk` turns a rejection into the typed,
    // audited refusal, and a computer with no exceptions never looks the agent up at all.
    let agentPage: Promise<string | null | undefined> | null = null;
    const askingAgent: { resolved: boolean; agent: string | null | undefined } = { resolved: false, agent: undefined };
    // The computer's owner rides along (LEN-21): the owner's own terminal names no conversation and no agent.
    const resolveAgent = (ownerId: string) =>
      (agentPage ??= this.deps.agentPageIdFor === undefined
        ? Promise.resolve(undefined)
        : this.deps.agentPageIdFor(input.principal.conversationId, input.principal.userId, ownerId).then((agent) => {
            askingAgent.resolved = true;
            askingAgent.agent = agent;
            return agent;
          }));
    // The server's say, read fresh: once on entry, and AGAIN after a replay
    // hold — a pause or a policy change that landed while the grant waited
    // must refuse it, never be signed from the verdict read before the wait
    // (Codex P1 on #2590: a stale verdict signed after a pause would even read
    // to the daemon as proof of resume).
    const decide = async () => {
      const sibling = await this.deps.findLocalByEnvId(input.envId);
      const verdict = decideSign({
        op,
        // A missing sibling is a dead local env (the owner was erased): treated
        // as revoked, exactly as the bind gate treats it. A stored policy the
        // strict parser refuses is `null` and denies.
        envRevoked: sibling === null || sibling.revokedAt !== null,
        // Stop (GA wave 3): the owner's pause, read fresh per grant like the policy.
        paused: sibling !== null && sibling.pausedAt !== null,
        serverPolicy: sibling === null ? null : parseServerPolicy(sibling.serverPolicy),
        flagEnabled: this.deps.flagEnabled(),
      });
      if (!verdict.ok) {
        log().warn('Refused to sign a grant for a local environment', { envId: input.envId, op, reason: verdict.reason, userId: input.principal.userId, sessionId: input.principal.sessionId, action: 'sign_refused' });
        this.deps.onSignRefused?.({ envId: input.envId, op, reason: verdict.reason, principal: input.principal });
        // The refusal is audited as a row too (GA wave 3): no grant id, the typed
        // reason. A failed write here cannot change the answer — the grant is
        // refused either way — so it is logged, never thrown.
        await this.recordRefusal({ envId: input.envId, principal: input.principal, op, argsHash, summary, reason: verdict.reason, ownerId: sibling?.ownerId ?? null });
        throw new EnvBridgeError('server_denied', `PageSpace refused to sign a ${op} grant for ${input.envId}: ${verdict.reason}`, { envId: input.envId, op, reason: verdict.reason });
      }
      return sibling;
    };
    const MALFORMED_WHY = 'the computer\u2019s exceptions could not be read';
    const NO_ACCESS_WHY = 'this agent has no access to the computer';
    const UNRESOLVED_WHY = 'the asking agent could not be resolved from the conversation';
    /** Refuse for the owner's No access, typed and audited like every other refusal to sign. Never returns. */
    const refuseAgentNoAccess = async (sibling: SigningSibling, why: string): Promise<never> => {
      log().warn('Refused to sign a grant for a local environment', { envId: input.envId, op, userId: input.principal.userId, conversationId: input.principal.conversationId, why, action: 'sign_refused' });
      this.deps.onSignRefused?.({ envId: input.envId, op, reason: 'agent_no_access', principal: input.principal });
      await this.recordRefusal({ envId: input.envId, principal: input.principal, op, argsHash, summary, reason: 'agent_no_access', ownerId: sibling.ownerId });
      throw new EnvBridgeError('server_denied', `PageSpace refused to sign a ${op} grant for ${input.envId}: ${why}`, { envId: input.envId, op, reason: 'agent_no_access' });
    };
    /**
     * NO ACCESS (LEN-13, LEN-14): the owner cut THIS agent off from this computer, so nothing is
     * signed — refused at the chokepoint like any other server say. The agent is resolved from the
     * conversation the grant will name, never from a caller's say-so, and only once the row is seen
     * to carry a list. Three answers fail closed: a list that does not parse, an agent that cannot
     * be resolved, and an agent the list names with No access.
     */
    const refuseUnlessAgentMayAsk = (sibling: SigningSibling): Promise<void> | undefined => {
      const stored = storedExceptions(sibling);
      if (stored.kind === 'malformed') return refuseAgentNoAccess(sibling, MALFORMED_WHY);
      // Nothing to match an agent against: synchronous, so a computer with no exceptions pays nothing.
      if (stored.kind !== 'list') return undefined;
      return resolveAgent(sibling.ownerId).then(
        (agent) => (exceptionForAgent(sibling, agent)?.level === 'no_access' ? refuseAgentNoAccess(sibling, NO_ACCESS_WHY) : undefined),
        () => refuseAgentNoAccess(sibling, UNRESOLVED_WHY),
      );
    };
    let sibling = await decide();
    // Has anything been awaited between the row read and the signature? If nothing has, that read
    // already IS the last one; if something has, the row is read once more before signing.
    let waited = false;
    const settle = async (refusal: Promise<void> | undefined) => {
      if (refusal) {
        await refusal;
        waited = true;
      }
    };
    await settle(refuseUnlessAgentMayAsk(sibling!));

    // A revoke owed to the machine is replayed on its hello (leaf 5); nothing is signed for the env until that has run.
    const hold = this.holds.get(input.envId);
    if (hold !== undefined) {
      await hold;
      sibling = await decide();
      waited = false;
      await settle(refuseUnlessAgentMayAsk(sibling!));
    }
    // …and nothing is signed while the last replay left a revoke unacknowledged (Codex P1, review round 1): the machine may still hold what the owner revoked.
    if (this.blocked.has(input.envId)) {
      log().warn('Refused to sign: the environment owes the machine an unacknowledged approval revoke', { envId: input.envId, op, userId: input.principal.userId, action: 'sign_refused' });
      this.deps.onSignRefused?.({ envId: input.envId, op, reason: 'revoke_pending', principal: input.principal });
      await this.recordRefusal({ envId: input.envId, principal: input.principal, op, argsHash, summary, reason: 'revoke_pending', ownerId: sibling?.ownerId ?? null });
      throw new EnvBridgeError('revoke_pending', `PageSpace refused to sign a ${op} grant for ${input.envId}: an approval revoke is still unacknowledged by the machine`, { envId: input.envId, op, reason: 'revoke_pending' });
    }

    const authorizeAssistant = input.authorizeAssistantRequest ??
      (input.assistant ? async () => false : undefined);
    const assistantAccessDenied = () =>
      new EnvBridgeError('assistant_access_denied', 'Assistant access to the environment was revoked', { envId: input.envId });
    if (authorizeAssistant) {
      waited = true;
      if (!(await authorizeAssistant().catch(() => false))) throw assistantAccessDenied();
    }


    // THE LAST READ. If anything was awaited after the first read — the replay hold, the assistant
    // check, the agent lookup — the row is read once more, and on the allow path NOTHING is awaited
    // between that read and the signature: a Stop, a lowering of the level or a No access that
    // landed in the meantime refuses the grant here, instead of being signed over from the earlier
    // read. The lookup is awaited before the read, never after it; the second read is only for a
    // row that gained its first exception on the first one.
    if (waited) {
      await settle(refuseUnlessAgentMayAsk(sibling!));
      sibling = await decide();
      if (storedExceptions(sibling!).kind === 'list' && !askingAgent.resolved) {
        await settle(refuseUnlessAgentMayAsk(sibling!));
        sibling = await decide();
      }
    }
    // The final row's own answers, with nothing further awaited: a list that does not parse, an
    // agent that could not be resolved, an agent the list names with No access.
    const stored = storedExceptions(sibling!);
    if (stored.kind === 'malformed') await refuseAgentNoAccess(sibling!, MALFORMED_WHY);
    if (stored.kind === 'list' && !askingAgent.resolved) await refuseAgentNoAccess(sibling!, UNRESOLVED_WHY);
    if (stored.kind === 'list' && exceptionForAgent(sibling!, askingAgent.agent)?.level === 'no_access') await refuseAgentNoAccess(sibling!, NO_ACCESS_WHY);
    const ws = this.deps.getAuthorizedConnection(input.envId);
    const facts = ws ? this.deps.getSocketFacts(ws) : undefined;
    if (!ws || !facts) throw new EnvBridgeError('not_connected', `Environment ${input.envId} has no authorized bridge connection on this replica`, { envId: input.envId });
    // The mark, decided from THAT row and this socket's ack: unless the machine has confirmed Full
    // access (LEN-19), or for an agent with Ask me on a Full access computer (LEN-14), the machine
    // asks for this one request. Nothing is awaited between here and the signature.
    const marked = grantNeedsApprovalMark({ op, sibling: sibling!, acked: facts.accessLevelAcked, agentPageId: askingAgent.agent, hasExceptionList: stored.kind === 'list' });

    const signed = signGrantFrame({
      frame: input.frame,
      envId: input.envId,
      principal: input.principal,
      serverKeyId: facts.serverKeyId,
      keyring: this.deps.keyring(),
      now: this.deps.now(),
      ids: this.deps.ids,
      ...(input.approvalIntent !== undefined && { approvalIntent: input.approvalIntent }),
      ...(marked && { approvalRequired: true as const }),
    });
    if (!signed.ok) throw new EnvBridgeError(signed.reason, `Cannot sign grant for ${input.envId}: ${signed.reason}`, { envId: input.envId, serverKeyId: facts.serverKeyId });

    input.onSigned?.({ approvalRequired: marked });

    // THE ROW BEFORE THE FRAME (GA wave 3, invariant 10): the server's record
    // of this grant exists before the machine can act on it. If the record
    // cannot be written the grant is not sent — `sibling` is non-null here
    // (a null one was refused as revoked above).
    try {
      const row = await this.deps.grantAudit.recordSign({
        envId: input.envId,
        grantId: signed.grant.grantId,
        principal: signed.grant.principal,
        op: signed.grant.op,
        argsHash: signed.grant.argsHash,
        summary,
        approval: input.approvalIntent === undefined ? undefined : { challengeId: input.approvalIntent.challengeId, scope: input.approvalIntent.scope },
        now: new Date(this.deps.now()),
      });
      this.notifyActivity(row, sibling!.ownerId);
    } catch (error) {
      log().error('Grant audit row could not be written; grant NOT sent', { envId: input.envId, grantId: signed.grant.grantId, op: signed.grant.op, error: error instanceof Error ? error.message : String(error), action: 'audit_unavailable' });
      throw new EnvBridgeError('audit_unavailable', `PageSpace could not record a ${op} grant for ${input.envId}, so it was not sent`, { envId: input.envId, op, grantId: signed.grant.grantId });
    }

    if (authorizeAssistant) {
      const allowed = await authorizeAssistant().catch(() => false);
      if (!allowed) {
        this.recordResult(signed.grant.grantId, { verdict: 'refused:assistant_access_denied', exitCode: null }, sibling!.ownerId);
        throw assistantAccessDenied();
      }
    }

    const timeoutMs = grantCorrelatorTimeoutMs(signed.frame);
    log().info('Sending grant to local environment', { envId: input.envId, grantId: signed.grant.grantId, op: signed.grant.op, keyId: signed.keyId, timeoutMs, action: 'send_grant' });
    const ownerId = sibling!.ownerId;
    let result: MachineResultFrame;
    try {
      result = await this.deps.correlator.open({
        id: signed.grant.grantId,
        group: input.envId,
        timeoutMs,
        send: () => ws.send(encodeFrame(signed.frame)),
      });
      // The machine froze the request for its owner's click (GA wave 2):
      // remember what re-issuing it needs, under the id the machine chose,
      // for as long as the machine itself will hold it (the grant's exp).
      // Only a VERIFIED reply reaches here, so `pending` is what the machine
      // signed. A reply whose id and reason disagree is not remembered.
      if (result.type === 'grant_denied' && result.reason.startsWith(ASK_PENDING_PREFIX) && result.pending !== undefined) {
        const challengeId = result.reason.slice(ASK_PENDING_PREFIX.length);
        if (challengeId.length > 0 && challengeId === result.pending.challengeId) {
          const store = this.deps.pendingApprovals ?? getPendingApprovalStore();
          const remembered = store.remember({ challengeId, envId: input.envId, frame: input.frame, principal: signed.grant.principal, ...(input.assistant && { assistant: true }), expiresAt: signed.grant.exp, pending: result.pending, createdAt: this.deps.now() }, this.deps.now());
          log().info('Local environment is waiting for its owner\'s approval', { envId: input.envId, grantId: signed.grant.grantId, challengeId, remembered, action: 'approval_pending' });
        }
      }
      this.recordResult(signed.grant.grantId, resultVerdict(result), ownerId);
    } catch (error) {
      if (error instanceof CorrelationError) {
        this.recordResult(signed.grant.grantId, { verdict: `failed:${error.kind}`, exitCode: null }, ownerId);
        throw new EnvBridgeError(error.kind, error.message, { ...error.detail, envId: input.envId });
      }
      // `cancelEnv` (socket lost, Stop) and `handleMachineResult` (unverified) reject with the bridge's own typed error.
      if (error instanceof EnvBridgeError) this.recordResult(signed.grant.grantId, { verdict: `failed:${error.kind}`, exitCode: null }, ownerId);
      throw error;
    }
    // Older Desktop builds reported their consent limit as machine_denied.
    // Classify the verified answer using the enrollment while retaining its original audit word.
    if (input.approvalIntent === undefined && result.type === 'grant_denied' && result.reason === 'machine_denied' &&
      sibling?.enrollmentId === `dsk_${input.envId}`) {
      throw new EnvBridgeError(DESKTOP_PERMISSION_DENIED, 'Desktop permissions refused this operation.');
    }
    return result;
  }

  private notifyActivity(row: DriveEnvGrantAuditRecord, ownerId: string): void {
    try {
      this.deps.onActivity?.(row, ownerId);
    } catch (error) {
      log().warn('Activity listener threw', { envId: row.envId, grantId: row.grantId, error: error instanceof Error ? error.message : String(error), action: 'activity_listener_error' });
    }
  }

  /** A refusal's row. Never throws: the refusal is the answer whatever the audit does. */
  private async recordRefusal(input: { envId: string; principal: GrantPrincipal; op: GrantRequest['op']; argsHash: string; summary: string; reason: RefusalReason; ownerId: string | null }): Promise<void> {
    try {
      const row = await this.deps.grantAudit.recordRefusal({ envId: input.envId, principal: input.principal, op: input.op, argsHash: input.argsHash, summary: input.summary, reason: input.reason, now: new Date(this.deps.now()) });
      if (input.ownerId !== null) this.notifyActivity(row, input.ownerId);
    } catch (error) {
      log().error('Grant refusal audit row could not be written', { envId: input.envId, op: input.op, reason: input.reason, error: error instanceof Error ? error.message : String(error), action: 'audit_refusal_write_failed' });
    }
  }

  /**
   * The result-time update. Fire-and-forget by design: the machine has
   * already acted (or the wait has already ended), so nothing here can be
   * withheld — a failed write is logged, and the row stays `signed` with
   * `resultAt` NULL, which the panel shows as still running.
   */
  private recordResult(grantId: string, answer: { verdict: string; exitCode: number | null }, ownerId: string): void {
    void this.deps.grantAudit
      .recordResult({ grantId, verdict: answer.verdict, exitCode: answer.exitCode, now: new Date(this.deps.now()) })
      .then((row) => {
        if (row) this.notifyActivity(row, ownerId);
      })
      .catch((error: unknown) => {
        log().error('Grant audit result could not be written', { grantId, verdict: answer.verdict, error: error instanceof Error ? error.message : String(error), action: 'audit_result_write_failed' });
      });
  }

  /**
   * A result frame arrived on `ws`. Cheap checks first (is the socket ours, is
   * the grant pending, is THIS socket's env the env that owns the pending
   * request), THEN the signature, and only a verified result is delivered.
   *
   * The env binding is load-bearing (Codex P1 on #2543): verification runs
   * under the SENDING socket's pinned key, so without it an authorized env B
   * that learned env A's pending grantId could sign a result with its own key,
   * verify, and answer A's request. A result from any env other than the
   * request's owner is refused before crypto and the request stays pending
   * for its real owner. An unverified result from the owning env fails the
   * request with `unverified_result` — the agent never sees its contents.
   */
  handleMachineResult(ws: WebSocket, frame: MachineResultFrame): MachineResultDisposition {
    // The grant a result answers — or, for an approval-revoke ack, the namespaced approval id.
    const grantId = machineResultBindingId(frame);
    const facts = this.deps.getSocketFacts(ws);
    if (!facts) {
      log().warn('Result frame from an unregistered socket dropped', { grantId, frameType: frame.type, action: 'result_dropped' });
      return 'dropped_unregistered_socket';
    }
    const owner = this.deps.correlator.groupOf(grantId);
    if (owner === undefined) {
      log().warn('Result frame for an unknown grant dropped', { envId: facts.envId, grantId, frameType: frame.type, action: 'result_dropped' });
      return 'dropped_unknown_grant';
    }
    if (owner !== facts.envId) {
      log().error('Result frame from an env that does not own the grant refused — request stays pending for its owner', { envId: facts.envId, ownerEnvId: owner, grantId, frameType: frame.type, action: 'result_wrong_env' });
      this.deps.onUnverified?.({ envId: facts.envId, grantId, frameType: frame.type, reason: 'wrong_env' });
      return 'dropped_wrong_env';
    }
    const verified = verifyResultFromMachine({ frame, machinePublicKey: facts.machinePublicKey });
    if (!verified.ok) {
      log().error('Result frame failed machine-signature verification — NOT delivered', { envId: facts.envId, grantId, frameType: frame.type, reason: verified.reason, action: 'result_unverified' });
      this.deps.onUnverified?.({ envId: facts.envId, grantId, frameType: frame.type, reason: verified.reason });
      // A forged ACK is ignored, not fatal: the revoke, pause or level delivery stays pending for the genuine ack until its deadline (Codex P2 on #2583).
      if (frame.type !== 'approval_revoke_result' && frame.type !== 'pause_result' && frame.type !== 'access_level_result') {
        this.deps.correlator.reject(grantId, new EnvBridgeError('unverified_result', `Result for grant ${grantId} failed machine-signature verification (${verified.reason})`, { envId: facts.envId, grantId, reason: verified.reason }));
      }
      return 'unverified';
    }
    this.deps.correlator.resolve(grantId, frame);
    return 'delivered';
  }

  /**
   * Send a signed approval revoke over `ws` and await the machine's SIGNED ack
   * (`approval_revoke_result`, correlated on the namespaced approval id) with
   * a bounded deadline. Resolves with the verified ack; rejects with a typed
   * `timeout` / `disconnected` when no genuine ack arrives — the caller must
   * report that as unacknowledged, never as a revoke it cannot prove.
   */
  async awaitApprovalRevokeAck(input: { envId: string; approvalId: string; ws: WebSocket; frame: RevokeFrame; timeoutMs: number }): Promise<Extract<MachineResultFrame, { type: 'approval_revoke_result' }>> {
    let reply: MachineResultFrame;
    try {
      reply = await this.deps.correlator.open({
        id: approvalRevokeBindingId(input.approvalId),
        group: input.envId,
        timeoutMs: input.timeoutMs,
        send: () => input.ws.send(encodeFrame(input.frame)),
      });
    } catch (error) {
      if (error instanceof CorrelationError) throw new EnvBridgeError(error.kind, error.message, { ...error.detail, envId: input.envId, approvalId: input.approvalId });
      throw error;
    }
    if (reply.type !== 'approval_revoke_result') throw new EnvBridgeError('unverified_result', `Expected an approval_revoke_result for ${input.approvalId}, got ${reply.type}`, { envId: input.envId, approvalId: input.approvalId });
    return reply;
  }

  /**
   * STOP reaches the machine (GA wave 3): send the signed `pause` over `ws`
   * and await the machine's SIGNED `pause_result`, correlated on
   * `pause:<envId>:<pausedAt>`, with a bounded deadline. Resolves with the
   * verified ack; rejects typed `timeout` / `disconnected` when no genuine
   * ack arrives — the caller reports that as unacknowledged, never as a stop
   * it cannot prove.
   */
  async awaitPauseAck(input: { envId: string; pausedAt: number; ws: WebSocket; frame: PauseFrame; timeoutMs: number }): Promise<Extract<MachineResultFrame, { type: 'pause_result' }>> {
    let reply: MachineResultFrame;
    try {
      reply = await this.deps.correlator.open({
        id: pauseBindingId(input.envId, input.pausedAt),
        group: input.envId,
        timeoutMs: input.timeoutMs,
        send: () => input.ws.send(encodeFrame(input.frame)),
      });
    } catch (error) {
      if (error instanceof CorrelationError) throw new EnvBridgeError(error.kind, error.message, { ...error.detail, envId: input.envId, pausedAt: input.pausedAt });
      throw error;
    }
    if (reply.type !== 'pause_result') throw new EnvBridgeError('unverified_result', `Expected a pause_result for ${input.envId}, got ${reply.type}`, { envId: input.envId, pausedAt: input.pausedAt });
    return reply;
  }

  /**
   * THE ACCESS LEVEL (LEN-8) reaches the machine the same way: send the
   * signed `access_level` over `ws` and await the machine's SIGNED
   * `access_level_result`, correlated on `access-level:<envId>:<issuedAt>`,
   * with a bounded deadline. The verified ack names the level this machine
   * EFFECTIVELY applies and whether it applied this update at all; rejects
   * typed `timeout` / `disconnected` when no genuine ack arrives — the caller
   * reports that as unacknowledged and delivers again, never as a level it
   * cannot prove the machine holds.
   */
  async awaitAccessLevelAck(input: { envId: string; issuedAt: number; ws: WebSocket; frame: AccessLevelFrame; timeoutMs: number }): Promise<Extract<MachineResultFrame, { type: 'access_level_result' }>> {
    let reply: MachineResultFrame;
    try {
      reply = await this.deps.correlator.open({
        id: accessLevelBindingId(input.envId, input.issuedAt),
        group: input.envId,
        timeoutMs: input.timeoutMs,
        send: () => input.ws.send(encodeFrame(input.frame)),
      });
    } catch (error) {
      if (error instanceof CorrelationError) throw new EnvBridgeError(error.kind, error.message, { ...error.detail, envId: input.envId, issuedAt: input.issuedAt });
      throw error;
    }
    if (reply.type !== 'access_level_result') throw new EnvBridgeError('unverified_result', `Expected an access_level_result for ${input.envId}, got ${reply.type}`, { envId: input.envId, issuedAt: input.issuedAt });
    return reply;
  }

  /** The env's live socket is gone: fail its in-flight requests with a typed `disconnected`. */
  cancelEnv(envId: string, reason = 'bridge connection lost'): number {
    return this.deps.correlator.cancelGroup(envId, new EnvBridgeError('disconnected', `Environment ${envId}: ${reason}`, { envId }));
  }

  /**
   * STOP (GA wave 3): the owner paused the env. New grants are already
   * refused at `decideSign`; this fails the requests IN FLIGHT on this
   * replica with a typed `paused` — never left to time out — and their audit
   * rows record `failed:paused`. The socket is untouched: Stop pauses grants,
   * it does not disconnect the machine. @returns how many requests it ended.
   */
  pauseEnv(envId: string): number {
    return this.deps.correlator.cancelGroup(envId, new EnvBridgeError('paused', `Environment ${envId}: stopped by its owner`, { envId }));
  }

  pendingCountForEnv(envId: string): number {
    return this.deps.correlator.pendingCountForGroup(envId);
  }
}

let singleton: EnvBridgeClient | null = null;
let keyring: ServerSigningKeyring | null = null;

/** The audit store through the runtime seam (lazily, like the env store above: a static import here would be a cycle). */
async function loadGrantAuditStore(): Promise<GrantAuditStore> {
  const { getGrantAuditStore } = await import('@/lib/drive-envs/drive-envs-runtime');
  return getGrantAuditStore();
}

/**
 * The key ring, loaded on FIRST USE rather than at import: loading throws when
 * no signing key is configured (fail closed, invariant 3), and a Sprite-only
 * deployment must never trip on it merely by importing the route.
 */
function loadKeyring(): ServerSigningKeyring {
  keyring ??= loadServerSigningKeyring();
  return keyring;
}

/** The production client: real registry, real key ring (lazily), real clock; cancels an env's requests when its live socket is lost. */
export function getEnvBridgeClient(): EnvBridgeClient {
  if (singleton) return singleton;
  const client = new EnvBridgeClient({
    correlator: new RequestCorrelator<MachineResultFrame>({
      onDropped: (id) => log().warn('Reply for a grant that is not pending dropped', { grantId: id, action: 'reply_dropped' }),
    }),
    getAuthorizedConnection: getAuthorizedEnvConnection,
    // Loaded lazily: the runtime module reaches this client through the
    // sandbox host registry, so a static import here would be a cycle.
    findLocalByEnvId: async (envId) => {
      const { getDriveEnvStore } = await import('@/lib/drive-envs/drive-envs-runtime');
      return (await getDriveEnvStore()).findLocalByEnvId(envId);
    },
    // The asking agent, from the conversation row the grant will name (LEN-13, LEN-14): the built-in Imago has no
    // page of its own for this purpose and is the global assistant; every other page conversation names its page.
    agentPageIdFor: (conversationId, userId, ownerId) => askingAgentInProduction(conversationId, userId, ownerId),
    flagEnabled: () => isLocalEnvsEnabled(),
    onSignRefused: ({ envId, op, reason, principal }) =>
      audit({
        eventType: 'authz.access.denied',
        userId: principal.userId,
        resourceType: 'drive_env',
        resourceId: envId,
        details: { route: 'env-bridge', operation: 'sign_grant', op, reason, sessionId: principal.sessionId, conversationId: principal.conversationId },
        riskScore: 0.4,
      }),
    getSocketFacts: (ws) => {
      const metadata = getEnvConnectionMetadata(ws);
      return metadata
        ? { envId: metadata.envId, machinePublicKey: metadata.machinePublicKey, serverKeyId: metadata.serverKeyId, ...(metadata.accessLevelAcked !== undefined && { accessLevelAcked: metadata.accessLevelAcked }) }
        : undefined;
    },
    keyring: loadKeyring,
    now: () => Date.now(),
    ids: { grantId: () => `grant_${crypto.randomUUID()}`, nonce: () => crypto.randomUUID() },
    grantAudit: {
      recordSign: async (input) => (await loadGrantAuditStore()).recordSign(input),
      recordRefusal: async (input) => (await loadGrantAuditStore()).recordRefusal(input),
      recordResult: async (input) => (await loadGrantAuditStore()).recordResult(input),
    },
    // Live activity (leaf 2): every row, to the machine OWNER's own room only.
    onActivity: (row, ownerId) => broadcastEnvActivity({ ownerId, activity: toDriveEnvActivityDTO(row) }),
  });
  onEnvConnectionLost((envId) => {
    client.cancelEnv(envId);
  });
  singleton = client;
  return client;
}
