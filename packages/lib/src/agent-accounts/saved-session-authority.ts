/**
 * Saved sign-ins (slice 4c; ADR 0004 §3.4 amendment, ADR 0005 §10h) — the account authority's half. I/O
 * orchestration over the repository, the facts and the plane; every decision is a pure function it calls.
 *
 * A saved sign-in is its OWN account row: kind `session`, format `storage-state-v1`, linked to the website login it
 * came from (`loginAccountId`), owned like it, on the same sites, and belonging to ONE person (`sessionUserId`, the
 * person who approved the login) on ONE agent (`sessionAgentPageId`, or `sessionGlobalAssistant`: the agent whose run
 * typed it). A linked row — rather than a second secret under the login — because everything an
 * account already has then applies to it unchanged: its own plane ref and version, its own standing approval (which
 * a login can never have: typing the password is never-standing privilege), its own usage window, delegations,
 * audit rows, revocation and orphan sweep; and the password's ref is never widened to carry a second, differently
 * classed secret.
 *
 * - SAVE: after an approved login, a not-ready `session` row is inserted, the browser worker is asked (via `capture`)
 *   to seal its signed-in state for that row to the plane's capture key, and the plane stores it (web relays a blob
 *   it cannot open). The person's previous saved sign-in for the login is then revoked: one per person per login.
 * - REUSE: `authorizeSessionRestore` (write; covered by the row's standing approval when the person chose "reuse
 *   without asking"), then the plane seals it to the worker's one-time key, as for a login.
 * - END: it expires (`sessionExpiresAt`, and the plane's own `notAfter`), the person signs out, or the login is
 *   revoked, edited or detached — each revokes it.
 */
import type { AgentAccountRecord } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, GrantId, HashBytes, Nonce, PresenterKeyId, RequestDigest, UserId } from './grant';
import type { DelegationFact } from './grant';
import type { AccountAccessLevel } from '../permissions/account-permissions';
import type { AccessActor } from '../permissions/access-actor';
import type { ApprovalSubject } from './canonical-request';
import type { AuthorityKey } from './account-authority-key';
import type { AgentAccountRepository } from './agent-account-repository';
import type { AccountFactsRepository } from './account-facts-repository';
import type { PlaneClient } from './plane-client';
import type { PlanePutBody, PlaneSessionPutBody } from './executor/plane-wire';
import type { UsageCounters } from './approval';
import type { FillSealKey, SealedFill } from './password/fill-seal';
import type { CaptureSealKey } from './password/session-seal';
import type { BrowserFillResult } from './executor/browser-fill-executor';
import type { AuthorizeCaller, AuthorizeRefusal } from './authorize';
import { authorizeSessionRestore } from './authorize';
import { isDriveWithinCredentialScope } from '../agent-workspaces/credential-scope';
import { ownerRefOf, planeBindingsFor } from './plane-bindings-for';
import { settleFirstPut } from './settle-first-put';
import { signGrant } from './sign-grant';
import { renderApprovalSubject } from './render-approval-subject';
import { sessionApprovalPolicyFor, sessionExpiresAt, sessionPolicyOf, sessionPolicySetterOf } from './password/session-policy';

export type SaveSessionResult =
  | { readonly ok: true; readonly sessionAccountId: string; readonly expiresAt: number }
  /** `superseded`: the login's terms (its settings, sites or attachments) changed while it was being saved; nothing kept. */
  | { readonly ok: false; readonly reason: 'refused' | 'account_unavailable' | 'not_saved' | 'browser_unavailable' | 'plane_unavailable' | 'store_refused' | 'superseded' };

export type SessionRestoreResult =
  | { readonly ok: true; readonly sealed: SealedFill; readonly fillId: string; readonly expiresAt: number; readonly origin: string; readonly sessionAccountId: string; readonly signedInUntil: number }
  /** No live saved sign-in of THIS person for the login: the caller falls back to typing the password. */
  | { readonly ok: false; readonly reason: 'no_saved_session' }
  | Exclude<AuthorizeRefusal, { readonly reason: 'approval_required' }>
  | { readonly ok: false; readonly reason: 'approval_required'; readonly digest: RequestDigest; readonly subject: ApprovalSubject; readonly stepUp: boolean; readonly sessionAccountId: string }
  | { readonly ok: false; readonly reason: 'browser_unavailable' }
  | Extract<BrowserFillResult, { readonly ok: false }>
  | { readonly ok: false; readonly reason: 'plane_unavailable' };

export type SavedSessions = {
  readonly saveBrowserSession: (input: {
    readonly actor: AccessActor;
    readonly caller: AuthorizeCaller;
    readonly loginAccountId: string;
    /**
     * Ask the browser to seal its signed-in state for `accountId` to the plane's capture key; null = it could not.
     * `until`: when the saved sign-in ends — the browser holding it starts fresh then too.
     */
    readonly capture: (target: { readonly accountId: string; readonly captureKey: CaptureSealKey; readonly until: number }) => Promise<SealedFill | null>;
  }) => Promise<SaveSessionResult>;
  readonly requestSessionRestore: (input: {
    readonly actor: AccessActor;
    readonly caller: AuthorizeCaller;
    readonly loginAccountId: string;
    readonly origin: string;
    readonly prepareSeal: () => Promise<FillSealKey | null>;
  }) => Promise<SessionRestoreResult>;
  /** The person's own saved sign-in for a login: revoked. */
  readonly signOutSession: (input: { readonly actor: AccessActor; readonly loginAccountId: string }) => Promise<{ readonly ok: true; readonly signedOut: number } | { readonly ok: false; readonly reason: 'account_unavailable' }>;
  readonly invalidateRestoredSession: (input: {
    readonly actor: AccessActor;
    readonly caller: AuthorizeCaller;
    readonly loginAccountId: string;
    readonly sessionAccountId: string;
  }) => Promise<boolean>;
  /**
   * Every saved sign-in of a login, whoever's (or one person's, of one of their agents): revoked. `endLiveSignIns`: the
   * login was signed out, revoked, edited or detached — the browsers still signed in to its sites end too, before this
   * returns (review: a live browser stays signed in).
   */
  readonly revokeSessionsOfLogin: (input: { readonly loginAccountId: string; readonly exceptId?: string; readonly userId?: string; readonly agentPageId?: string | null; readonly endLiveSignIns?: boolean }) => Promise<number>;
  /** Whether unattended runs this person starts on this agent may reuse a saved sign-in (exposure only: restore decides again). */
  readonly hasSchedulableSavedSession: (input: { readonly actor: AccessActor; readonly agentPageId: string }) => Promise<boolean>;
  /** When THIS person's saved sign-in for the login stops being offered (for one agent, or the latest of any), or null. */
  readonly signedInUntil: (input: { readonly loginAccountId: string; readonly userId: string; readonly agentPageId?: string | null }) => Promise<number | null>;
};

/** A saved sign-in row (never listed, edited or bound as an account of its own). */
export const isSavedSessionRow = (row: Pick<AgentAccountRecord, 'kind' | 'loginAccountId'>): boolean => row.kind === 'session' && row.loginAccountId !== null;

export type SavedSessionDeps = {
  readonly accounts: AgentAccountRepository;
  readonly facts: AccountFactsRepository;
  readonly plane: PlaneClient;
  readonly authorityKey: AuthorityKey;
  readonly presenterKeyId: PresenterKeyId;
  readonly hash: HashBytes;
  readonly sha256: HashBytes;
  readonly now: () => number;
  readonly newId: () => string;
  readonly grantTtlMs: number;
  readonly accessOf: (row: AgentAccountRecord, actor: AccessActor) => Promise<AccountAccessLevel>;
  readonly resolveRunCaller: (caller: AuthorizeCaller, row: AgentAccountRecord) => Promise<AuthorizeCaller | null>;
  /** The per-account change lock every change to a login takes (`serialized`); a save publishes under it. */
  readonly lockAccount: <T>(accountId: string, fn: () => Promise<T>) => Promise<{ readonly acquired: true; readonly result: T } | { readonly acquired: false }>;
  /** Between attempts at a busy lock (tests pass 0). */
  readonly lockRetryDelayMs?: number;
  /**
   * End the live browsers that hold, or held, a sign-in from this login (typed, or restored from one of its saved
   * sign-ins) — one person's, or (null) anyone's — before the sign-out returns. Absent where no browser runs.
   */
  readonly endLiveSignIns?: (input: { readonly loginAccountId: string; readonly userId: string | null }) => Promise<void>;
};

const REVOKE_BATCH = 50;
const PUBLISH_LOCK_ATTEMPTS = 5;

const ZERO_USAGE: UsageCounters = { usesThisHour: 0, bytesOutThisHour: 0, concurrent: 0 };

const siteOf = (origin: string) => origin.replace(/^https:\/\//, '').replace(/:443$/, '');

export function createSavedSessions(deps: SavedSessionDeps): SavedSessions {
  const refOf = (row: Pick<AgentAccountRecord, 'tenantId' | 'id'>) => ({ tenantId: row.tenantId, accountId: row.id, kind: 'session' as const });

  /**
   * End one saved sign-in, durably. The row first (the authority stops signing for it at once), then its material is
   * ERASED — a signed-out session has no reason to stay in the vault. If the erase is refused or unreachable, the ref is
   * broker-denied and the row marked `deleted`, which the plane's orphan sweep (running on a timer, retrying until it
   * succeeds) then erases: a failed plane call is never silently dropped. A capture still landing is erased by its own
   * `settleFirstPut`, which re-reads the row.
   */
  async function revokeSession(row: AgentAccountRecord): Promise<void> {
    const marked = await deps.accounts.markRevoked({ id: row.id, at: deps.now() });
    if (marked === null) return;
    const ref = refOf(row);
    const erased = await deps.plane.delete({ ref }).catch(() => null);
    if (erased !== null && (erased.ok || erased.reason === 'not_found')) return;
    await deps.plane.revoke({ ref }).catch(() => undefined);
    await deps.accounts.markErasePending({ id: row.id, at: deps.now() });
  }

  /** Every (or one person's) live saved sign-in of a login, revoked batch by batch until none is left. */
  async function revokeSessionsOfLogin({
    loginAccountId,
    exceptId,
    userId,
    agentPageId,
    endLiveSignIns = false,
  }: {
    readonly loginAccountId: string;
    readonly exceptId?: string;
    readonly userId?: string;
    readonly agentPageId?: string | null;
    readonly endLiveSignIns?: boolean;
  }): Promise<number> {
    const revoked = await revokeStored({ loginAccountId, exceptId, userId, agentPageId });
    if (endLiveSignIns && deps.endLiveSignIns !== undefined) {
      // The vault's copy is gone; now the browsers holding the sign-in itself, whether restored or typed there.
      await deps.endLiveSignIns({ loginAccountId, userId: userId ?? null });
    }
    return revoked;
  }

  async function revokeStored({ loginAccountId, exceptId, userId, agentPageId }: { readonly loginAccountId: string; readonly exceptId?: string; readonly userId?: string; readonly agentPageId?: string | null }): Promise<number> {
    let revoked = 0;
    const seen = new Set<string>();
    for (;;) {
      const batch = await deps.accounts.listLiveSessionsOfLogin({ loginAccountId, userId, agentPageId, limit: REVOKE_BATCH + 1 });
      const due = batch.filter((row) => row.id !== exceptId && !seen.has(row.id));
      for (const row of due) {
        seen.add(row.id);
        await revokeSession(row);
      }
      revoked += due.length;
      // Done when nothing new came back (a row that would not change status is never retried in a loop).
      if (due.length === 0) return revoked;
    }
  }

  /** The login, live and of the website-login kind. */
  async function liveLogin(loginAccountId: string): Promise<AgentAccountRecord | null> {
    const login = await deps.accounts.find(loginAccountId);
    return login !== null && login.kind === 'password' && login.status === 'active' && login.credentialVersion > 0 ? login : null;
  }

  /**
   * The login's terms a saved sign-in was captured under: its settings, sites and attachments, and that it is live. A
   * save publishes only if these are unchanged when it finishes (`publish`), so a settings change, an edit or an
   * attachment racing a save never leaves a session saved under the terms it replaced.
   */
  async function termsFor(login: AgentAccountRecord): Promise<string> {
    const bound = await deps.accounts.boundAgentPageIds(login.id);
    return JSON.stringify({ policy: sessionPolicyOf(login.sessionPolicy), sites: [...login.allowedOrigins].sort(), bound: [...bound].sort(), acknowledgment: login.acknowledgment });
  }

  async function termsOf(loginAccountId: string): Promise<string | null> {
    const login = await liveLogin(loginAccountId);
    return login === null ? null : termsFor(login);
  }

  /**
   * The last step of a save, under the login's change lock — the lock every change to the login takes. A change either
   * finished before (its terms differ: the new session is retired) or waits until after (its own sweep then revokes
   * the new session). A lock that stays busy retires the session too: never published on a guess.
   */
  async function publish(input: { readonly loginAccountId: string; readonly sessionAccountId: string; readonly terms: string; readonly publishWith: () => Promise<void> }): Promise<'published' | 'superseded'> {
    for (let attempt = 0; attempt < PUBLISH_LOCK_ATTEMPTS; attempt += 1) {
      const locked = await deps.lockAccount(input.loginAccountId, async () => {
        if ((await termsOf(input.loginAccountId)) !== input.terms) return 'superseded' as const;
        // Still live itself: an overlapping save of the same person may have published first and revoked it. Then it
        // revokes nothing (that save's session stays the one saved sign-in) and is retired.
        if ((await deps.accounts.find(input.sessionAccountId))?.status !== 'active') return 'superseded' as const;
        await input.publishWith();
        return 'published' as const;
      });
      if (locked.acquired) return locked.result;
      await new Promise((done) => setTimeout(done, deps.lockRetryDelayMs ?? 200));
    }
    return 'superseded';
  }

  return {
    revokeSessionsOfLogin,

    hasSchedulableSavedSession: ({ actor, agentPageId }) => deps.accounts.hasDelegatedLiveSession({ userId: actor.userId, agentPageId, now: deps.now() }),

    async signedInUntil({ loginAccountId, userId, agentPageId }) {
      const live = await deps.accounts.findLiveSession({ loginAccountId, userId, agentPageId, now: deps.now() });
      return live?.sessionExpiresAt?.getTime() ?? null;
    },

    async signOutSession({ actor, loginAccountId }) {
      const login = await deps.accounts.find(loginAccountId);
      if (login === null || login.kind !== 'password' || !(await deps.accessOf(login, actor)).view) return { ok: false, reason: 'account_unavailable' };
      return { ok: true, signedOut: await revokeSessionsOfLogin({ loginAccountId, userId: actor.userId, endLiveSignIns: true }) };
    },

    async invalidateRestoredSession({ actor, caller, loginAccountId, sessionAccountId }) {
      if (actor.userId !== caller.actingHumanUserId) return false;
      const row = await deps.accounts.find(sessionAccountId);
      if (row === null) return true;
      if (!isSavedSessionRow(row) || row.loginAccountId !== loginAccountId || row.sessionUserId !== actor.userId ||
          row.sessionAgentPageId !== caller.agentPageId || row.sessionGlobalAssistant !== (caller.agentPageId === null)) return false;
      if (await deps.resolveRunCaller(caller, row) === null) return false;
      if (row.status === 'active' || row.status === 'needs_reauth') await revokeSession(row);
      return true;
    },

    async saveBrowserSession({ actor, caller, loginAccountId, capture }) {
      // Only for the person whose turn it is, in a live session: a saved sign-in is theirs.
      if (actor.userId !== caller.actingHumanUserId || caller.sessionId === null) return { ok: false, reason: 'refused' };
      const login = await liveLogin(loginAccountId);
      if (login === null) return { ok: false, reason: 'account_unavailable' };
      if (await deps.resolveRunCaller(caller, login) === null) return { ok: false, reason: 'refused' };
      if (!(await deps.accessOf(login, actor)).use || !isDriveWithinCredentialScope(caller.callerCeiling.allowedDriveIds, login.ownerDriveId)) return { ok: false, reason: 'account_unavailable' };
      // The settings and the terms checked at publication come from ONE read of the login: an edit after it is caught.
      const policy = sessionPolicyOf(login.sessionPolicy);
      // Whoever stepped up to set the settings: the standing approval is theirs (review L2), never a member's who never gave one.
      const setter = sessionPolicySetterOf(login.sessionPolicy);
      const terms = await termsFor(login);
      const now = deps.now();
      const expiresAt = sessionExpiresAt({ policy, now });
      if (expiresAt === null) return { ok: false, reason: 'not_saved' };

      const owner = ownerRefOf(login);
      const row = await deps.accounts.insert({
        draft: {
          kind: 'session',
          name: `${login.name} (signed in)`.slice(0, 200),
          allowedOrigins: [...login.allowedOrigins] as never,
          acknowledgment: login.acknowledgment,
          // Bound to (person, agent): this person's turn on this agent (or their global assistant) only.
          savedSession: { loginAccountId: login.id, sessionUserId: actor.userId, sessionAgentPageId: caller.agentPageId, sessionExpiresAt: expiresAt },
        },
        owner,
        tenantId: login.tenantId as never,
        approvalPolicy: policy.reuseWithoutAsking && setter !== null ? sessionApprovalPolicyFor({ allowedOrigins: login.allowedOrigins as never, until: expiresAt, approver: setter as UserId }) : null,
      });
      const boundAgentPageIds = await deps.accounts.boundAgentPageIds(login.id);
      const { scope, bindings } = planeBindingsFor({ row, boundAgentPageIds, hash: deps.hash });
      const consenters: PlanePutBody['consenters'] = owner.kind === 'user' ? { kind: 'owner' } : { kind: 'pinned', userIds: [...(await deps.facts.driveConsenters(owner.driveId))] };

      const key = await deps.plane.captureKey();
      if (!key.ok) {
        await deps.accounts.remove(row.id);
        return { ok: false, reason: 'plane_unavailable' };
      }
      const sealed = await capture({ accountId: row.id, captureKey: key.key, until: expiresAt }).catch(() => null);
      if (sealed === null) {
        await deps.accounts.remove(row.id);
        return { ok: false, reason: 'browser_unavailable' };
      }
      const put = await deps.plane.sessionPut({
        ref: refOf(row),
        sealed,
        notAfter: expiresAt,
        bindings: bindings as unknown as PlaneSessionPutBody['bindings'],
        scope: scope as unknown as Record<string, unknown>,
        consenters,
      });
      if (!put.ok) {
        const definite = put.reason === 'capture_invalid' || put.reason === 'kind_mismatch' || put.reason === 'consenters_invalid' || put.reason === 'identity_refused' || put.reason === 'version_conflict';
        if (definite) {
          await deps.accounts.remove(row.id);
          return { ok: false, reason: 'store_refused' };
        }
        // Uncertain: the plane may have stored it and lost the answer. Never left behind: erased now, or left to the
        // orphan sweep (`revokeSession`), so no unconfirmed write outlives this call without a cleanup path.
        await revokeSession(row);
        return { ok: false, reason: 'plane_unavailable' };
      }
      // Signed out, or the login revoked, while the plane stored it: erased (`settleFirstPut`).
      const settled = await settleFirstPut({ accounts: deps.accounts, plane: deps.plane, now: deps.now, ref: refOf(row), version: put.version });
      if (!settled.ok) return settled;
      const published = await publish({
        loginAccountId: login.id,
        sessionAccountId: row.id,
        terms,
        publishWith: async () => {
          // One saved sign-in per person per agent per login: that agent's previous one is revoked (the browser now
          // holds this one, so no live browser is ended).
          await revokeSessionsOfLogin({ loginAccountId: login.id, userId: actor.userId, agentPageId: caller.agentPageId, exceptId: row.id });
          // "Scheduled runs may use it": a delegation for this agent, by this person, for its life — only when this
          // person is the one who chose it (review L2): a member is never delegated for by someone else's choice.
          if (policy.allowScheduled && caller.agentPageId !== null && row.approvalPolicy !== null && setter === actor.userId) {
            const standing = sessionApprovalPolicyFor({ allowedOrigins: login.allowedOrigins as never, until: expiresAt, approver: setter as UserId });
            await deps.accounts.insertDelegation({ accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: actor.userId, scope: standing.scope, expiresAt });
          }
        },
      });
      if (published === 'superseded') {
        // The login changed (or went away) while this was saved: this session goes, under whatever terms it had.
        await revokeSession(settled.row);
        return { ok: false, reason: 'superseded' };
      }
      return { ok: true, sessionAccountId: row.id, expiresAt };
    },

    async requestSessionRestore({ actor, caller, loginAccountId, origin, prepareSeal }) {
      if (actor.userId !== caller.actingHumanUserId) return { ok: false, reason: 'refused' };
      const now = deps.now();
      // The login must still stand: a saved sign-in never outlives it, whatever its own row says.
      const login = await liveLogin(loginAccountId);
      if (login === null) return { ok: false, reason: 'no_saved_session' };
      const entitlement = await deps.resolveRunCaller(caller, login);
      if (entitlement === null) return { ok: false, reason: 'refused' };
      // The grant and stored sign-in use the original assistant, even for an inherited login.
      const row = await deps.accounts.findLiveSession({ loginAccountId: login.id, userId: caller.actingHumanUserId, agentPageId: caller.agentPageId, now });
      if (row === null) return { ok: false, reason: 'no_saved_session' };
      const humanDriveRole = row.ownerDriveId ? await deps.facts.driveRole({ driveId: row.ownerDriveId, actor }) : null;
      const agentPagePermission = caller.agentPageId === null ? 'none' : await deps.facts.pagePermission({ actor, pageId: caller.agentPageId });
      // Attached to an agent through its login: detaching the login revokes it.
      const boundAgentPageIds = await deps.accounts.boundAgentPageIds(login.id);
      const delegation: DelegationFact =
        caller.sessionId !== null ? { kind: 'none' } : ((await deps.accounts.activeDelegation({ accountId: row.id, agentPageId: caller.agentPageId, delegatedByUserId: caller.actingHumanUserId, now })) ?? { kind: 'none' });
      const counted = row.approvalPolicy === null ? null : await deps.plane.usage({ ref: refOf(row) as never });
      const usage: UsageCounters = counted !== null && counted.ok ? { usesThisHour: counted.usesThisHour, bytesOutThisHour: counted.bytesOutThisHour, concurrent: counted.concurrent } : ZERO_USAGE;
      const verdict = authorizeSessionRestore({
        caller,
        account: row,
        facts: {
          humanDriveRole,
          agentPagePermission,
          agentBoundToAccount: caller.agentPageId !== null && (boundAgentPageIds.includes(caller.agentPageId) || entitlement.agentPageId === null),
          boundAgentPageIds,
          delegation,
          ceilingAdmitsAccount: isDriveWithinCredentialScope(caller.callerCeiling.allowedDriveIds, row.ownerDriveId ?? null),
        },
        origin,
        sha256: deps.sha256,
        approvals: await deps.accounts.openApprovals({ accountId: row.id, now }),
        usage,
        presenter: { keyId: deps.presenterKeyId, channel: 'browser-worker' },
        now,
        grantId: deps.newId() as GrantId,
        nonce: deps.newId() as Nonce,
        ttlMs: deps.grantTtlMs,
        hash: deps.hash,
      });
      const savedSubject = (subject: ApprovalSubject): ApprovalSubject => {
        const site = siteOf(subject.origin);
        const username = login.loginName ?? null;
        return { ...subject, account: login.name, headline: username === null ? `Use the saved sign-in to ${site}` : `Use the saved sign-in to ${site} as ${username}`, login: { site, username, saved: true } };
      };
      if (!verdict.ok) return verdict.reason === 'approval_required' ? { ...verdict, subject: savedSubject(verdict.subject), sessionAccountId: row.id } : verdict;
      const sealTo = await prepareSeal().catch(() => null);
      if (sealTo === null) return { ok: false, reason: 'browser_unavailable' };
      if (verdict.approvalToConsume !== null) {
        const consumed = await deps.accounts.consumeApproval({ approvalId: verdict.approvalToConsume as ApprovalId, grantId: verdict.grant.grantId, now: deps.now() });
        if (!consumed) return { ok: false, reason: 'approval_required', digest: verdict.grant.requestDigest, subject: savedSubject(renderApprovalSubject({ canonical: verdict.canonical })), stepUp: verdict.approvalStepUp, sessionAccountId: row.id };
      }
      const signature = signGrant({ grant: verdict.grant, key: deps.authorityKey });
      const sealed = await deps.plane.browserRestore({
        grant: verdict.grant,
        signature,
        origin: verdict.canonical.origin,
        sealTo: { fillId: sealTo.fillId, publicKey: sealTo.publicKey },
        run: { human: verdict.grant.human, agentPageId: verdict.grant.agentPageId as AgentPageId | null, conversationId: verdict.grant.conversationId, runId: verdict.grant.runId },
      });
      if (!sealed.ok) return sealed;
      return { ok: true, sealed: sealed.sealed, fillId: sealTo.fillId, expiresAt: sealed.expiresAt, origin: verdict.canonical.origin, sessionAccountId: row.id, signedInUntil: row.sessionExpiresAt?.getTime() ?? now };
    },
  };
}
