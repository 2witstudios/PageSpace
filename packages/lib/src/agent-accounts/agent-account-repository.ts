/**
 * The agent-account reference repository (L2·G2) — I/O only, no decision
 * logic. Reads and writes the MAIN-DB reference rows (`agent_accounts`,
 * `agent_account_bindings`, `agent_account_approvals`); it never sees material
 * and has nothing to read it with. What a row MEANS is decided elsewhere
 * (`authorize`, `toSafeAccount`, `decideAccountCreation`).
 *
 * Every list is bounded (`limit`), every state change that races is one
 * conditional statement: `setCredentialVersion` only moves 0 → n (the first
 * committed put), `consumeApproval` stamps an unconsumed, unexpired approval
 * with exactly one grant id, `markRevoked` bumps `policyVersion` so any grant
 * issued before it is `policy_epoch` at the verifier.
 *
 * Integration-tested against the real `:5433` Postgres
 * (`__tests__/agent-account-repository.integration.test.ts`).
 */
import type { db as defaultDb } from '@pagespace/db/db';
import { and, desc, eq, gt, gte, inArray, isNull, ne, sql } from '@pagespace/db/operators';
import { agentAccountApprovals, agentAccountBindings, agentAccountDelegations, agentAccounts, type AccountKind, type AccountId, type AccountOwnerRef, type AgentAccountRecord, type TenantId } from '@pagespace/db/schema/agent-accounts';
import type { AgentPageId, ApprovalId, DelegationFact, DelegationId, GrantId, RequestDigest, UserId } from './grant';
import type { AccountApprovalPolicy, ApprovalScope } from './approval';
import type { AccountDraft } from './decide-account-creation';
import type { ApprovalCandidate } from './authorize';

export type AgentAccountDatabase = Pick<typeof defaultDb, 'insert' | 'select' | 'update' | 'delete' | 'transaction'>;

/** An account list never needs more than this; the UI shows one agent's or one person's accounts. */
export const MAX_LISTED_ACCOUNTS = 100;
const MAX_OPEN_APPROVALS = 50;
/** Above the authority's bind cap (`MAX_BOUND_AGENT_PAGES`), so a read never truncates a real binding set. */
const MAX_BOUND_PAGES = 100;
const MAX_DELEGATIONS = 50;

export type AccountBindingSummary = { readonly agentPageId: AgentPageId; readonly boundByUserId: string; readonly boundAt: number };
export type AccountDelegationSummary = {
  readonly id: DelegationId;
  readonly agentPageId: AgentPageId | null;
  readonly delegatedByUserId: string;
  readonly scope: unknown;
  readonly expiresAt: number;
  readonly createdAt: number;
};

type DelegationRow = typeof agentAccountDelegations.$inferSelect;

/** A delegation row as the fact `decideAccountAccess` and the verifier compare (ADR 0004 §4.4). */
function delegationFactOf(row: DelegationRow, now: number): DelegationFact {
  return {
    kind: 'delegation',
    delegationId: row.id as DelegationId,
    accountId: row.accountId as AccountId,
    agentPageId: (row.agentPageId ?? null) as AgentPageId | null,
    delegatedBy: row.delegatedByUserId as UserId,
    scope: row.scope as ApprovalScope,
    expired: row.expiresAt.getTime() <= now,
    revoked: row.revokedAt !== null,
  };
}

export type AgentAccountRepository = {
  readonly insert: (input: {
    readonly draft: Pick<AccountDraft, 'name' | 'allowedOrigins' | 'acknowledgment'> & {
      readonly kind: AccountKind;
      readonly providerSlug?: string | null;
      readonly loginName?: string | null;
      /** A saved sign-in (`session`, slice 4c): the login it came from, its person, its agent (null = the global assistant) and its end. */
      readonly savedSession?: { readonly loginAccountId: string; readonly sessionUserId: string; readonly sessionAgentPageId: string | null; readonly sessionExpiresAt: number } | null;
    };
    readonly owner: AccountOwnerRef;
    readonly tenantId: TenantId;
    readonly approvalPolicy: AccountApprovalPolicy | null;
  }) => Promise<AgentAccountRecord>;
  readonly setName: (input: { readonly id: string; readonly name: string }) => Promise<void>;
  /** An SSH account's public key, as the plane generated it (not secret). */
  readonly setPublicKey: (input: { readonly id: string; readonly publicKey: string }) => Promise<void>;
  /** A website login's saved-sign-in settings (slice 4c). */
  readonly setSessionPolicy: (input: { readonly id: string; readonly policy: unknown; readonly at: number }) => Promise<void>;
  /**
   * The ready, unexpired, active saved sign-in of ONE person for a login (newest), or null — for ONE agent (an agent
   * page, or null for the global assistant), or for any of theirs when `agentPageId` is omitted.
   */
  readonly findLiveSession: (input: { readonly loginAccountId: string; readonly userId: string; readonly agentPageId?: string | null; readonly now: number }) => Promise<AgentAccountRecord | null>;
  /**
   * A batch of a login's not-yet-revoked saved sign-ins (ready or not), of one person when `userId` is given (and of one
   * of their agents when `agentPageId` is given too; null = the global assistant), oldest
   * first. Callers revoke a batch and ask again until it comes back empty (`revokeSessionsOfLogin`), so no count of
   * sign-ins is ever too many to revoke.
   */
  readonly listLiveSessionsOfLogin: (input: { readonly loginAccountId: string; readonly userId?: string; readonly agentPageId?: string | null; readonly limit: number }) => Promise<readonly AgentAccountRecord[]>;
  /** Whether ONE person has a ready, unexpired saved sign-in that unattended runs they start on this agent may reuse. */
  readonly hasDelegatedLiveSession: (input: { readonly userId: string; readonly agentPageId: string; readonly now: number }) => Promise<boolean>;
  /** The first committed put: 0 → version. `false` when the row is gone or already provisioned. */
  readonly setCredentialVersion: (input: { readonly id: string; readonly version: number }) => Promise<boolean>;
  readonly remove: (id: string) => Promise<void>;
  readonly find: (id: string) => Promise<AgentAccountRecord | null>;
  /**
   * Which of these ids still have a reference row that may keep its material (the plane's orphan sweep, review
   * MED-1). A row marked `deleted` (an erase that could not be done at once) counts as gone, so the sweep erases it.
   */
  readonly existingIds: (ids: readonly string[]) => Promise<readonly string[]>;
  readonly listForUser: (userId: string) => Promise<readonly AgentAccountRecord[]>;
  /** Every row of one provider this person owns, newest first: a lookup the listing's cap must never hide a row from. */
  readonly listForUserWithProvider: (input: { readonly userId: string; readonly providerSlug: string }) => Promise<readonly AgentAccountRecord[]>;
  readonly listForAgentPage: (agentPageId: string) => Promise<readonly AgentAccountRecord[]>;
  /**
   * The refresh worker's rotation, mirrored: `from` → `to` only while the row still reads `from`
   * (so a stale mirror never moves the version backwards). `false` when it did not move.
   */
  readonly advanceCredentialVersion: (input: { readonly id: string; readonly from: number; readonly to: number }) => Promise<boolean>;
  /** Upstream grant dead (refresh revoked/rejected): `active` → `needs_reauth`; never touches a revoked or deleted row. */
  readonly markNeedsReauth: (input: { readonly id: string; readonly at: number; readonly expectedVersion?: number }) => Promise<boolean>;
  readonly restoreOAuthCredential: (input: { readonly id: string; readonly expectedVersion: number; readonly expectedPolicyVersion: number; readonly version: number; readonly at: number }) => Promise<AgentAccountRecord | null>;
  /**
   * The account's material must be erased but could not be at once: `deleted` (unusable, like `revoked`), which the
   * plane's orphan sweep reads as "erase this ref" and retries on every run until it is gone.
   */
  readonly markErasePending: (input: { readonly id: string; readonly at: number }) => Promise<void>;
  /** Broker-denied from now on; bumps policyVersion. null when the row is gone. */
  readonly markRevoked: (input: { readonly id: string; readonly at: number }) => Promise<AgentAccountRecord | null>;
  readonly touchLastUsed: (input: { readonly id: string; readonly at: number }) => Promise<void>;
  readonly boundAgentPageIds: (accountId: string) => Promise<readonly AgentPageId[]>;
  /** Unrevoked bindings, for the account's settings. */
  readonly listBindings: (accountId: string) => Promise<readonly AccountBindingSummary[]>;
  /** Bind (or re-bind after a revoke — the key is `(accountId, agentPageId)`). Written only AFTER the plane accepted the rebind. */
  readonly upsertBinding: (input: { readonly accountId: string; readonly agentPageId: string; readonly boundByUserId: string; readonly at: number }) => Promise<void>;
  readonly revokeBinding: (input: { readonly accountId: string; readonly agentPageId: string; readonly at: number }) => Promise<void>;
  /** User-owned accounts of `userId` bound to this agent page (unrevoked). */
  readonly listBoundForUserOnPage: (input: { readonly agentPageId: string; readonly userId: string }) => Promise<readonly AgentAccountRecord[]>;
  /**
   * The scope fields a rebind changed, CAS on the policy version the edit started from. `null` = the row
   * moved meanwhile (or is gone); the plane already holds `nextPolicyVersion`, and the next edit re-reads it.
   */
  readonly updateScope: (input: {
    readonly id: string;
    readonly expectedPolicyVersion: number;
    readonly nextPolicyVersion: number;
    readonly allowedOrigins: readonly string[];
    readonly approvalPolicy: AccountApprovalPolicy | null;
    readonly at: number;
  }) => Promise<AgentAccountRecord | null>;
  /** The delegation a grant names, as a fact (the verifier's F7 input); null when absent. */
  readonly findDelegation: (input: { readonly delegationId: string; readonly now: number }) => Promise<DelegationFact | null>;
  /** The newest unexpired, unrevoked delegation from THIS human for THIS account on THIS agent page. */
  readonly activeDelegation: (input: { readonly accountId: string; readonly agentPageId: string | null; readonly delegatedByUserId: string; readonly now: number }) => Promise<DelegationFact | null>;
  /** Unexpired, unrevoked delegations of the account. */
  readonly listDelegations: (input: { readonly accountId: string; readonly now: number }) => Promise<readonly AccountDelegationSummary[]>;
  readonly insertDelegation: (input: { readonly accountId: string; readonly agentPageId: string | null; readonly delegatedByUserId: string; readonly scope: ApprovalScope; readonly expiresAt: number }) => Promise<DelegationId>;
  /** Revoke every live delegation of the account for one agent page (it was detached). */
  readonly revokeDelegationsForPage: (input: { readonly accountId: string; readonly agentPageId: string; readonly at: number }) => Promise<void>;
  /** `false` when no unrevoked delegation with that id belongs to the account. */
  readonly revokeDelegation: (input: { readonly id: string; readonly accountId: string; readonly at: number }) => Promise<boolean>;
  readonly openApprovals: (input: { readonly accountId: string; readonly now: number }) => Promise<readonly ApprovalCandidate[]>;
  /**
   * Record one person's "approve once" for one exact request. While an earlier one of theirs is open (unused,
   * unexpired) it is returned as it stands, its expiry unchanged: approving again is the same decision, and never
   * lets the request run twice. One made without a step-up never answers for one made with it; the stepped-up one
   * replaces it. Atomic per account, so two clicks at once record one.
   */
  readonly recordApproval: (input: {
    readonly accountId: string;
    readonly requestDigest: RequestDigest;
    readonly approvedByUserId: string;
    readonly approvedViaSessionId: string;
    readonly stepUpChallengeId: string | null;
    readonly now: number;
    readonly expiresAt: number;
  }) => Promise<{ readonly approvalId: ApprovalId; readonly expiresAt: number }>;
  /** Stamp exactly one grant onto an unconsumed, unexpired approval. `false` = another issuance won or it expired. */
  readonly consumeApproval: (input: { readonly approvalId: ApprovalId; readonly grantId: GrantId; readonly now: number }) => Promise<boolean>;
  /** The approval row as the verifier compares it (ADR 0004 F14); null when absent. */
  readonly findApproval: (approvalId: string) => Promise<{
    readonly approvalId: ApprovalId;
    readonly accountId: string;
    readonly requestDigest: RequestDigest;
    readonly consumedByGrantId: GrantId | null;
    readonly expiresAt: number;
    /** Whether the approver stepped up (a passkey) for it; a privileged operation's approval must have. */
    readonly steppedUp: boolean;
  } | null>;
};

/** A saved sign-in's agent: one agent page, the global assistant (null), or — undefined — any. */
const sessionAgentIs = (agentPageId: string | null | undefined) =>
  agentPageId === undefined ? undefined : agentPageId === null ? eq(agentAccounts.sessionGlobalAssistant, true) : eq(agentAccounts.sessionAgentPageId, agentPageId);

export function createAgentAccountRepository({ db }: { readonly db: AgentAccountDatabase }): AgentAccountRepository {
  return {
    async insert({ draft, owner, tenantId, approvalPolicy }) {
      const [row] = await db
        .insert(agentAccounts)
        .values({
          kind: draft.kind,
          ownerKind: owner.kind,
          ownerUserId: owner.kind === 'user' ? owner.userId : null,
          ownerAgentPageId: owner.kind === 'agent_page' ? owner.agentPageId : null,
          ownerDriveId: owner.kind === 'agent_page' ? owner.driveId : null,
          tenantId,
          name: draft.name,
          providerSlug: draft.providerSlug ?? null,
          allowedOrigins: [...draft.allowedOrigins],
          approvalPolicy,
          acknowledgment: draft.acknowledgment,
          loginName: draft.kind === 'password' ? (draft.loginName ?? null) : null,
          ...(draft.kind === 'session' && draft.savedSession
            ? {
                sessionFormat: 'storage-state-v1' as const,
                loginAccountId: draft.savedSession.loginAccountId,
                sessionUserId: draft.savedSession.sessionUserId,
                sessionAgentPageId: draft.savedSession.sessionAgentPageId,
                sessionGlobalAssistant: draft.savedSession.sessionAgentPageId === null,
                sessionExpiresAt: new Date(draft.savedSession.sessionExpiresAt),
              }
            : {}),
        })
        .returning();
      return row!;
    },

    async setName({ id, name }) {
      await db.update(agentAccounts).set({ name, updatedAt: new Date() }).where(eq(agentAccounts.id, id));
    },

    async setSessionPolicy({ id, policy, at }) {
      await db.update(agentAccounts).set({ sessionPolicy: policy, updatedAt: new Date(at) }).where(and(eq(agentAccounts.id, id), eq(agentAccounts.kind, 'password')));
    },

    async findLiveSession({ loginAccountId, userId, agentPageId, now }) {
      const rows = await db
        .select()
        .from(agentAccounts)
        .where(
          and(
            eq(agentAccounts.loginAccountId, loginAccountId),
            eq(agentAccounts.sessionUserId, userId),
            sessionAgentIs(agentPageId),
            eq(agentAccounts.kind, 'session'),
            eq(agentAccounts.status, 'active'),
            gt(agentAccounts.credentialVersion, 0),
            gt(agentAccounts.sessionExpiresAt, new Date(now)),
          ),
        )
        .orderBy(desc(agentAccounts.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },

    async hasDelegatedLiveSession({ userId, agentPageId, now }) {
      const at = new Date(now);
      const rows = await db
        .select({ id: agentAccounts.id })
        .from(agentAccounts)
        .innerJoin(agentAccountDelegations, eq(agentAccountDelegations.accountId, agentAccounts.id))
        .where(
          and(
            eq(agentAccounts.kind, 'session'),
            eq(agentAccounts.sessionUserId, userId),
            sessionAgentIs(agentPageId),
            eq(agentAccounts.status, 'active'),
            gt(agentAccounts.credentialVersion, 0),
            gt(agentAccounts.sessionExpiresAt, at),
            eq(agentAccountDelegations.agentPageId, agentPageId),
            eq(agentAccountDelegations.delegatedByUserId, userId),
            isNull(agentAccountDelegations.revokedAt),
            gt(agentAccountDelegations.expiresAt, at),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },

    async listLiveSessionsOfLogin({ loginAccountId, userId, agentPageId, limit }) {
      return db
        .select()
        .from(agentAccounts)
        .where(
          and(
            eq(agentAccounts.loginAccountId, loginAccountId),
            eq(agentAccounts.kind, 'session'),
            inArray(agentAccounts.status, ['active', 'needs_reauth']),
            userId === undefined ? undefined : eq(agentAccounts.sessionUserId, userId),
            sessionAgentIs(agentPageId),
          ),
        )
        .orderBy(agentAccounts.createdAt, agentAccounts.id)
        .limit(limit);
    },

    async setPublicKey({ id, publicKey }) {
      await db.update(agentAccounts).set({ publicKey, updatedAt: new Date() }).where(eq(agentAccounts.id, id));
    },

    async setCredentialVersion({ id, version }) {
      const updated = await db
        .update(agentAccounts)
        .set({ credentialVersion: version, updatedAt: new Date() })
        .where(and(eq(agentAccounts.id, id), eq(agentAccounts.credentialVersion, 0)))
        .returning({ id: agentAccounts.id });
      return updated.length === 1;
    },

    async advanceCredentialVersion({ id, from, to }) {
      const updated = await db
        .update(agentAccounts)
        .set({ credentialVersion: to, updatedAt: new Date() })
        .where(and(eq(agentAccounts.id, id), eq(agentAccounts.credentialVersion, from)))
        .returning({ id: agentAccounts.id });
      return updated.length === 1;
    },

    async markNeedsReauth({ id, at, expectedVersion }) {
      const updated = await db
        .update(agentAccounts)
        .set({ status: 'needs_reauth', updatedAt: new Date(at) })
        .where(and(eq(agentAccounts.id, id), eq(agentAccounts.status, 'active'),
          expectedVersion === undefined ? undefined : eq(agentAccounts.credentialVersion, expectedVersion),
        ))
        .returning({ id: agentAccounts.id });
      return updated.length === 1;
    },

    async restoreOAuthCredential({ id, expectedVersion, expectedPolicyVersion, version, at }) {
      const [row] = await db.update(agentAccounts)
        .set({ status: 'active', credentialVersion: version, updatedAt: new Date(at) })
        .where(and(
          eq(agentAccounts.id, id),
          eq(agentAccounts.kind, 'oauth2'),
          eq(agentAccounts.status, 'needs_reauth'),
          eq(agentAccounts.credentialVersion, expectedVersion),
          eq(agentAccounts.policyVersion, expectedPolicyVersion),
        )).returning();
      return row ?? null;
    },

    async remove(id) {
      await db.delete(agentAccounts).where(eq(agentAccounts.id, id));
    },

    async find(id) {
      const rows = await db.select().from(agentAccounts).where(eq(agentAccounts.id, id)).limit(1);
      return rows[0] ?? null;
    },

    async existingIds(ids) {
      if (ids.length === 0) return [];
      const rows = await db
        .select({ id: agentAccounts.id })
        .from(agentAccounts)
        .where(
          and(
            inArray(agentAccounts.id, [...ids]),
            ne(agentAccounts.status, 'deleted'),
            // A saved sign-in past its end is gone for the plane's orphan sweep, which then erases its material (slice 4c).
            sql`NOT (${agentAccounts.kind} = 'session' AND ${agentAccounts.sessionExpiresAt} IS NOT NULL AND ${agentAccounts.sessionExpiresAt} <= now())`,
          ),
        )
        .limit(ids.length);
      return rows.map((row) => row.id);
    },

    async listForUser(userId) {
      return db.select().from(agentAccounts).where(eq(agentAccounts.ownerUserId, userId)).orderBy(desc(agentAccounts.createdAt)).limit(MAX_LISTED_ACCOUNTS);
    },

    async listForUserWithProvider({ userId, providerSlug }) {
      return db.select().from(agentAccounts).where(and(eq(agentAccounts.ownerUserId, userId), eq(agentAccounts.providerSlug, providerSlug))).orderBy(desc(agentAccounts.createdAt));
    },

    async listForAgentPage(agentPageId) {
      return db.select().from(agentAccounts).where(eq(agentAccounts.ownerAgentPageId, agentPageId)).orderBy(desc(agentAccounts.createdAt)).limit(MAX_LISTED_ACCOUNTS);
    },

    async markErasePending({ id, at }) {
      await db
        .update(agentAccounts)
        .set({ status: 'deleted', revokedAt: sql`coalesce(${agentAccounts.revokedAt}, ${new Date(at)})`, policyVersion: sql`${agentAccounts.policyVersion} + 1`, updatedAt: new Date(at) })
        .where(eq(agentAccounts.id, id));
    },

    async markRevoked({ id, at }) {
      const [row] = await db
        .update(agentAccounts)
        .set({
          status: 'revoked',
          revokedAt: sql`coalesce(${agentAccounts.revokedAt}, ${new Date(at)})`,
          upstreamRevocation: sql`coalesce(${agentAccounts.upstreamRevocation}, 'not_attempted')`,
          policyVersion: sql`${agentAccounts.policyVersion} + 1`,
          updatedAt: new Date(at),
        })
        .where(eq(agentAccounts.id, id))
        .returning();
      return row ?? null;
    },

    async touchLastUsed({ id, at }) {
      await db.update(agentAccounts).set({ lastUsedAt: new Date(at) }).where(eq(agentAccounts.id, id));
    },

    async boundAgentPageIds(accountId) {
      const rows = await db
        .select({ agentPageId: agentAccountBindings.agentPageId })
        .from(agentAccountBindings)
        .where(and(eq(agentAccountBindings.accountId, accountId), isNull(agentAccountBindings.revokedAt)))
        .orderBy(agentAccountBindings.agentPageId)
        .limit(MAX_BOUND_PAGES);
      return rows.map((row) => row.agentPageId as AgentPageId);
    },

    async listBindings(accountId) {
      const rows = await db
        .select()
        .from(agentAccountBindings)
        .where(and(eq(agentAccountBindings.accountId, accountId), isNull(agentAccountBindings.revokedAt)))
        .orderBy(desc(agentAccountBindings.boundAt))
        .limit(MAX_BOUND_PAGES);
      return rows.map((row) => ({ agentPageId: row.agentPageId as AgentPageId, boundByUserId: row.boundByUserId, boundAt: row.boundAt.getTime() }));
    },

    async upsertBinding({ accountId, agentPageId, boundByUserId, at }) {
      await db
        .insert(agentAccountBindings)
        .values({ accountId, agentPageId, boundByUserId, boundAt: new Date(at) })
        .onConflictDoUpdate({ target: [agentAccountBindings.accountId, agentAccountBindings.agentPageId], set: { boundByUserId, boundAt: new Date(at), revokedAt: null } });
    },

    async revokeBinding({ accountId, agentPageId, at }) {
      await db
        .update(agentAccountBindings)
        .set({ revokedAt: new Date(at) })
        .where(and(eq(agentAccountBindings.accountId, accountId), eq(agentAccountBindings.agentPageId, agentPageId), isNull(agentAccountBindings.revokedAt)));
    },

    async listBoundForUserOnPage({ agentPageId, userId }) {
      const rows = await db
        .select({ account: agentAccounts })
        .from(agentAccountBindings)
        .innerJoin(agentAccounts, eq(agentAccounts.id, agentAccountBindings.accountId))
        .where(and(eq(agentAccountBindings.agentPageId, agentPageId), isNull(agentAccountBindings.revokedAt), eq(agentAccounts.ownerUserId, userId)))
        .orderBy(desc(agentAccounts.createdAt))
        .limit(MAX_LISTED_ACCOUNTS);
      return rows.map((row) => row.account);
    },

    async updateScope({ id, expectedPolicyVersion, nextPolicyVersion, allowedOrigins, approvalPolicy, at }) {
      const [row] = await db
        .update(agentAccounts)
        .set({ allowedOrigins: [...allowedOrigins], approvalPolicy, policyVersion: nextPolicyVersion, updatedAt: new Date(at) })
        .where(and(eq(agentAccounts.id, id), eq(agentAccounts.policyVersion, expectedPolicyVersion)))
        .returning();
      return row ?? null;
    },

    async findDelegation({ delegationId, now }) {
      const rows = await db.select().from(agentAccountDelegations).where(eq(agentAccountDelegations.id, delegationId)).limit(1);
      return rows[0] === undefined ? null : delegationFactOf(rows[0], now);
    },

    async activeDelegation({ accountId, agentPageId, delegatedByUserId, now }) {
      const rows = await db
        .select()
        .from(agentAccountDelegations)
        .where(
          and(
            eq(agentAccountDelegations.accountId, accountId),
            agentPageId === null ? isNull(agentAccountDelegations.agentPageId) : eq(agentAccountDelegations.agentPageId, agentPageId),
            eq(agentAccountDelegations.delegatedByUserId, delegatedByUserId),
            isNull(agentAccountDelegations.revokedAt),
            gt(agentAccountDelegations.expiresAt, new Date(now)),
          ),
        )
        .orderBy(desc(agentAccountDelegations.createdAt))
        .limit(1);
      return rows[0] === undefined ? null : delegationFactOf(rows[0], now);
    },

    async listDelegations({ accountId, now }) {
      const rows = await db
        .select()
        .from(agentAccountDelegations)
        .where(and(eq(agentAccountDelegations.accountId, accountId), isNull(agentAccountDelegations.revokedAt), gt(agentAccountDelegations.expiresAt, new Date(now))))
        .orderBy(desc(agentAccountDelegations.createdAt))
        .limit(MAX_DELEGATIONS);
      return rows.map((row) => ({
        id: row.id as DelegationId,
        agentPageId: (row.agentPageId ?? null) as AgentPageId | null,
        delegatedByUserId: row.delegatedByUserId,
        scope: row.scope,
        expiresAt: row.expiresAt.getTime(),
        createdAt: row.createdAt.getTime(),
      }));
    },

    async insertDelegation({ accountId, agentPageId, delegatedByUserId, scope, expiresAt }) {
      const [row] = await db
        .insert(agentAccountDelegations)
        .values({ accountId, agentPageId, delegatedByUserId, scope, expiresAt: new Date(expiresAt) })
        .returning({ id: agentAccountDelegations.id });
      return row!.id as DelegationId;
    },

    async revokeDelegationsForPage({ accountId, agentPageId, at }) {
      await db
        .update(agentAccountDelegations)
        .set({ revokedAt: new Date(at) })
        .where(and(eq(agentAccountDelegations.accountId, accountId), eq(agentAccountDelegations.agentPageId, agentPageId), isNull(agentAccountDelegations.revokedAt)));
    },

    async revokeDelegation({ id, accountId, at }) {
      const updated = await db
        .update(agentAccountDelegations)
        .set({ revokedAt: new Date(at) })
        .where(and(eq(agentAccountDelegations.id, id), eq(agentAccountDelegations.accountId, accountId), isNull(agentAccountDelegations.revokedAt)))
        .returning({ id: agentAccountDelegations.id });
      return updated.length === 1;
    },

    async openApprovals({ accountId, now }) {
      const rows = await db
        .select()
        .from(agentAccountApprovals)
        .where(and(eq(agentAccountApprovals.accountId, accountId), eq(agentAccountApprovals.outcome, 'allow_once'), isNull(agentAccountApprovals.consumedAt), gte(agentAccountApprovals.expiresAt, new Date(now))))
        .orderBy(desc(agentAccountApprovals.createdAt))
        .limit(MAX_OPEN_APPROVALS);
      return rows.map((row) => ({
        approvalId: row.id as ApprovalId,
        accountId: row.accountId,
        requestDigest: row.requestDigest as RequestDigest,
        expiresAt: row.expiresAt.getTime(),
        consumed: row.consumedAt !== null,
        steppedUp: row.stepUpChallengeId !== null,
      }));
    },

    async recordApproval({ accountId, requestDigest, approvedByUserId, approvedViaSessionId, stepUpChallengeId, now, expiresAt }) {
      return db.transaction(async (tx) => {
        // Two clicks at once take turns here, so the second one sees the first one's approval.
        await tx.select({ id: agentAccounts.id }).from(agentAccounts).where(eq(agentAccounts.id, accountId)).for('no key update');
        const mineAndOpen = and(
          eq(agentAccountApprovals.accountId, accountId),
          eq(agentAccountApprovals.requestDigest, requestDigest),
          eq(agentAccountApprovals.approvedByUserId, approvedByUserId),
          eq(agentAccountApprovals.outcome, 'allow_once'),
          isNull(agentAccountApprovals.consumedAt),
          gte(agentAccountApprovals.expiresAt, new Date(now)),
        );
        const open = await tx.select().from(agentAccountApprovals).where(mineAndOpen).orderBy(desc(agentAccountApprovals.createdAt));
        const reusable = open.find((approval) => stepUpChallengeId === null || approval.stepUpChallengeId !== null);
        if (reusable !== undefined) return { approvalId: reusable.id as ApprovalId, expiresAt: reusable.expiresAt.getTime() };
        // Any still open here were made without the step-up this one has: end them, or both could be used. The epoch,
        // not `now`: an agent's request already under way compares against the slightly earlier time it began.
        if (open.length > 0) await tx.update(agentAccountApprovals).set({ expiresAt: new Date(0) }).where(mineAndOpen);
        const [row] = await tx
          .insert(agentAccountApprovals)
          .values({ accountId, requestDigest, outcome: 'allow_once', approvedByUserId, approvedViaSessionId, stepUpChallengeId, expiresAt: new Date(expiresAt) })
          .returning({ id: agentAccountApprovals.id });
        return { approvalId: row!.id as ApprovalId, expiresAt };
      });
    },

    async consumeApproval({ approvalId, grantId, now }) {
      const updated = await db
        .update(agentAccountApprovals)
        .set({ consumedAt: new Date(now), consumedByGrantId: grantId })
        .where(and(eq(agentAccountApprovals.id, approvalId), isNull(agentAccountApprovals.consumedAt), gte(agentAccountApprovals.expiresAt, new Date(now))))
        .returning({ id: agentAccountApprovals.id });
      return updated.length === 1;
    },

    async findApproval(approvalId) {
      const rows = await db.select().from(agentAccountApprovals).where(eq(agentAccountApprovals.id, approvalId)).limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        approvalId: row.id as ApprovalId,
        accountId: row.accountId,
        requestDigest: row.requestDigest as RequestDigest,
        consumedByGrantId: (row.consumedByGrantId ?? null) as GrantId | null,
        expiresAt: row.expiresAt.getTime(),
        steppedUp: row.stepUpChallengeId !== null,
      };
    },
  };
}
