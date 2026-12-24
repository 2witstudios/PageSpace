/**
 * drive-wallet-service — the imperative shell behind the wallet routes (Spec SPEND-2,
 * SPEND-3, SPEND-9, SPEND-10, UI-9, UI-10, WAL-3, WAL-4, WAL-7; X-1 through the CLI and MCP,
 * which call the same routes).
 *
 * Every entry point decides access the same way: the person's standing in the drive is loaded
 * through the permissions module (`loadDriveWalletStanding`: the one org-aware membership
 * model, audited org power, the ACCEPTED org role) and judged by `wallet-access`; what a viewer
 * sees is picked by `wallet-views`' per-role allowlist; money moves are planned by
 * `wallet-admin` and written here under row locks. A person with no access to the drive gets
 * 404 (whether a drive or its wallet exists is itself drive data); a person with access but
 * not the action gets 403.
 */

import { db } from '@pagespace/db/db';
import { and, eq, gt, gte, inArray, isNull, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { orgMembers } from '@pagespace/db/schema/organizations';
import { workflows } from '@pagespace/db/schema/workflows';
import {
  wallets,
  walletConsumerCaps,
  driveSpendOverrides,
  walletFundingLegs,
  personalRootWalletOf,
  type SpendSourceKindValue,
} from '@pagespace/db/schema/wallets';
import { isBillingEnabled } from '../deployment-mode';
import { explainSignInRefusal, getDriveIdsForUser, getUserDriveAccess, holdsDriveAccess } from '../permissions/permissions';
import { canAccessConversation } from '../permissions/conversation-access';
import { conversationSession } from '../billing/conversation-session';
import { checkActorDriveAuthentication, checkActorOrgAuthentication, filterDrivesForActor } from '../permissions/actor-authentication';
import { loadDriveWalletStanding, type DriveWalletStanding } from '../permissions/spend-standing';
import { holdsOrgRole } from '../organizations/authorize-core';
import {
  credentialRefusalFor,
  decideSeatCapWrite,
  mayTakeWalletAction,
  viewerForCredential,
  walletActionsFor,
  walletViewerRole,
  type WalletAction,
  type WalletCredential,
  type WalletViewer,
  type WalletWrite,
} from '../permissions/wallet-access';
import { ensurePersonalRootWalletId } from '../billing/personal-wallet';
import { resolveOwnCreditsPayer } from '../billing/agent-billing-owner';
import { listSpendChoices, resolveCallSpend, seatAllowanceFor, seatAllowancesFor, type SpendChoice } from '../billing/spend-resolution';
import { conversationSpend, driveSpend, type CallSpendDecision } from '../billing/spend-target';
import { formatCreditCount } from '../billing/money-model';
import { toPersonalSubscriptionTier } from '../billing/subscription-tiers';
import { capChangeOnlyRestricts, planDeleteWallet, planOrgPoolPause, planTopUp, planWalletPatch, walletPatchOnlyRestricts, type DeleteBlocker, type WalletPatchInput } from '../billing/wallet-admin';
import { donateToDriveWallet } from '../billing/wallet-funding-shell';
import { isGuestOnDriveWallet, readEffectiveConsumerCaps } from '../billing/consumer-caps';
import { checkOrgActive } from '../organizations/status';
import { findMembershipRole, findOrganizationNames, listOrgMembers } from '../organizations/repository';
import { loadSeatCapFactsForUsers } from '../billing/seat-allowance';
import { planConsumerCapWrite, seatCapCheck, seatSpentCents, userConsumerKey, utcDayStartMs, utcMonthStartMs, type ConsumerCapWriteInput, type ConsumerCaps, type SpendSourceKind, type WalletStatus } from '../billing/wallet-core';
import { getOrgPolicies, readOrgSpendPolicy } from '../organizations/policy-reader';
import {
  capRemainingCents,
  consumerSpendRows,
  workflowIdsToName,
  displayedWalletStatus,
  driveWalletListEntry,
  projectDriveWallet,
  poolUnallocatedCents,
  walletRemainingCents,
  type ConsumerSpend,
  type DriveWalletFacts,
  type DriveWalletListEntry,
  type DriveWalletView,
  type PoolFacts,
} from '../billing/wallet-views';
import { transactionWithOrgAudit, type OrgAuditEvent } from '../audit/org-audit';
import { decryptUserRow } from '../auth/user-repository';
import type { OrgApiErrorCode } from '../organizations/api-error-codes';
import { announceDriveWalletChange, announceSpendPreferenceChange, announceWalletChange } from '../billing/wallet-change-events';
import { announceOrgChange } from '../organizations/org-change-events';
import type { AccessActor, OrgAuthenticationDenialCode } from '../permissions/access-actor';

export interface WalletServiceError {
  ok: false;
  status: 400 | 402 | 403 | 404 | 409;
  /** One of the org/wallet API codes (organizations/api-error-codes): a compile error otherwise. */
  code: OrgApiErrorCode;
  message: string;
  blockers?: DeleteBlocker[];
}

const notFound = (message = 'Drive not found'): WalletServiceError => ({ ok: false, status: 404, code: 'not_found', message });
const signInRequired = (code: OrgAuthenticationDenialCode): WalletServiceError => ({
  ok: false,
  status: 403,
  code,
  message: code === 'org_strong_sign_in_required'
    ? 'This organization requires you to sign in with a passkey to open its content.'
    : 'Sign in again to open this organization’s content.',
});
const forbidden = (action: WalletAction): WalletServiceError => ({
  ok: false,
  status: 403,
  code: 'insufficient_role',
  message: `You cannot ${action.replace(/_/g, ' ')} this drive's wallet`,
});

/**
 * [D-OW-26] Refuse a write made with a delegated token, by name, before anything is read or
 * written. Every write entry point below calls this first.
 */
function refuseCredential(credential: WalletCredential, write: WalletWrite): WalletServiceError | null {
  const refusal = credentialRefusalFor(credential, write);
  return refusal ? { ok: false, status: 403, code: refusal.code, message: refusal.message } : null;
}

/** The consumer key a person's cap is stored under on a wallet (WAL-7); defined once in wallet-core. */
export { userConsumerKey };

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

interface WalletAccess {
  ok: true;
  standing: DriveWalletStanding;
  viewer: Exclude<WalletViewer, 'none'>;
  orgDrive: boolean;
  homeDrive: boolean;
  actions: WalletAction[];
}

async function walletAccess(actor: AccessActor, driveId: string, credential: WalletCredential): Promise<WalletAccess | WalletServiceError> {
  const standing = await loadDriveWalletStanding(actor.userId, driveId);
  if (!standing) return notFound();
  // SEC-2/3 (D-OW-45): reading or spending an org drive's wallet is org content, so a credential the drive's org
  // refuses is refused here — with the code that lets the person sign in again, since they hold standing on it.
  const signIn = await checkActorDriveAuthentication(actor, driveId);
  if (!signIn.allowed) return signIn.code === 'automation_out_of_scope' ? notFound() : signInRequired(signIn.code);
  const role = walletViewerRole(standing);
  if (role === 'none') return notFound();
  // [D-OW-26] a token reads as a consumer and may take no write, whatever the person's role.
  const viewer = viewerForCredential(role, credential);
  const orgDrive = standing.orgId !== null;
  const homeDrive = standing.isHome === true;
  const actions = walletActionsFor(viewer, { orgDrive, homeDrive }).filter((a) => credential === 'session' || a === 'view');
  return { ok: true, standing, viewer, orgDrive, homeDrive, actions };
}

function requireAction(access: WalletAccess, action: WalletAction): WalletServiceError | null {
  return mayTakeWalletAction(access.viewer, action, { orgDrive: access.orgDrive, homeDrive: access.homeDrive }) ? null : forbidden(action);
}

/**
 * SEAT-9: the org pool and its allocations are an org-only capability. While the drive's
 * org is lapsed every wallet WRITE on an org drive is refused (allocate, rules, resume,
 * delete, top up, donate) — nothing moves, so no credit is deleted or reallocated; reads
 * stay open. A personal drive's wallet has no org and is never affected. [D-OW-33] billing
 * never blocks security: a write that only RESTRICTS (the kill switch, a refuse fallback,
 * closing donations, a lower cap) still applies — the callers ask walletPatchOnlyRestricts
 * and capChangeOnlyRestricts before refusing.
 */
async function requireOrgActiveForWrite(access: WalletAccess): Promise<WalletServiceError | null> {
  if (access.standing.orgId === null) return null;
  const active = await checkOrgActive(access.standing.orgId);
  return active.ok ? null : { ok: false, status: active.status, code: active.code, message: active.message };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const WALLET_ROW = {
  id: wallets.id,
  subjectId: wallets.subjectId,
  parentWalletId: wallets.parentWalletId,
  status: wallets.status,
  monthlyAllowanceCents: wallets.monthlyAllowanceCents,
  spentCents: wallets.spentCents,
  topupRemainingCents: wallets.topupRemainingCents,
  debtCents: wallets.debtCents,
  monthlyPeriodStart: wallets.monthlyPeriodStart,
  monthlyPeriodEnd: wallets.monthlyPeriodEnd,
  fallbackRule: wallets.fallbackRule,
  donationsEnabled: wallets.donationsEnabled,
  defaultSpendSource: wallets.defaultSpendSource,
  overshootChoice: wallets.overshootChoice,
  guestSpendEnabled: wallets.guestSpendEnabled,
} as const;

/** A wallet's own status (WAL-7: a drive wallet's parent's kill switch pauses it), or null when there is none. */
async function walletStatusById(walletId: string | null): Promise<WalletStatus | null> {
  if (walletId === null) return null;
  const [row] = await db.select({ status: wallets.status }).from(wallets).where(eq(wallets.id, walletId)).limit(1);
  return row?.status ?? null;
}

async function driveWalletRow(executor: Pick<typeof db, 'select'>, driveId: string) {
  const [row] = await executor
    .select(WALLET_ROW)
    .from(wallets)
    .where(and(eq(wallets.subjectType, 'drive'), eq(wallets.subjectId, driveId)))
    .limit(1);
  return row ?? null;
}

async function orgPoolRow(executor: Pick<typeof db, 'select'>, orgId: string) {
  const [row] = await executor
    .select({
      id: wallets.id,
      status: wallets.status,
      monthlyRemainingCents: wallets.monthlyRemainingCents,
      topupRemainingCents: wallets.topupRemainingCents,
      debtCents: wallets.debtCents,
      monthlyPeriodStart: wallets.monthlyPeriodStart,
      monthlyPeriodEnd: wallets.monthlyPeriodEnd,
    })
    .from(wallets)
    .where(and(eq(wallets.ownerType, 'org'), eq(wallets.orgId, orgId), isNull(wallets.subjectType), isNull(wallets.parentWalletId)))
    .limit(1);
  return row ?? null;
}

async function liveHeldCents(
  executor: Pick<typeof db, 'select'>,
  walletIds: string[],
  includeChildrenOf: string[] = [],
): Promise<number> {
  if (walletIds.length === 0 && includeChildrenOf.length === 0) return 0;
  const now = new Date();
  const [row] = await executor
    .select({ cents: sql<number>`coalesce(sum(${creditHolds.estCents}), 0)::int` })
    .from(creditHolds)
    .innerJoin(wallets, eq(wallets.id, creditHolds.walletId))
    .where(and(
      gt(creditHolds.expiresAt, now),
      includeChildrenOf.length > 0
        ? sql`(${inArray(wallets.id, [...walletIds, ...includeChildrenOf])} OR ${inArray(wallets.parentWalletId, includeChildrenOf)})`
        : inArray(wallets.id, walletIds),
    ));
  return Number(row?.cents ?? 0);
}

/** A person's usage on one wallet since `since` (usage rows carry the negative applied cents). */
async function usageCentsSince(walletId: string, userId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ cents: sql<number>`coalesce(-sum(${creditLedger.appliedCents}), 0)::int` })
    .from(creditLedger)
    .where(and(
      eq(creditLedger.walletId, walletId),
      eq(creditLedger.userId, userId),
      eq(creditLedger.entryType, 'usage'),
      gte(creditLedger.createdAt, since),
    ));
  return Math.max(0, Number(row?.cents ?? 0));
}

/** The viewer's own caps here as the gate applies them (a guest is always capped, D-OW-4), and their spend. */
async function myCapFacts(walletId: string, userId: string): Promise<DriveWalletFacts['myCap']> {
  const cap = await readEffectiveConsumerCaps(db, walletId, userId, { isGuest: await isGuestOnDriveWallet(db, walletId, userId) });
  if (!cap) return null;
  const nowMs = Date.now();
  return {
    dailyCapCents: cap.dailyCents,
    monthlyCapCents: cap.monthlyCents,
    spentTodayCents: await usageCentsSince(walletId, userId, new Date(utcDayStartMs(nowMs))),
    spentThisMonthCents: await usageCentsSince(walletId, userId, new Date(utcMonthStartMs(nowMs))),
  };
}

/** At most this many (person, automation, today) groups are read, largest first; the wallet's spent total is the whole. */
const SPEND_GROUPS_LISTED = 2000;

/**
 * Spend on the wallet this period (UI-9, SPEND-10, D-OW-67): the ledger grouped by who each usage row is recorded as,
 * the automation it ran for, and whether it falls since today's UTC start; consumerSpendRows folds it into one row
 * per member (a deleted account's spend one unnamed row) with their automations nested, named by the shell.
 */
async function spendByConsumer(walletId: string, since: Date | null, now: Date = new Date()): Promise<ConsumerSpend[]> {
  const dayStart = new Date(utcDayStartMs(now.getTime()));
  const today = sql<boolean>`(${creditLedger.createdAt} >= ${dayStart})`;
  const cents = sql<number>`coalesce(-sum(${creditLedger.appliedCents}), 0)::int`;
  const groups = await db
    .select({ userId: creditLedger.userId, automationRef: creditLedger.automationRef, today, cents })
    .from(creditLedger)
    .where(and(
      eq(creditLedger.walletId, walletId),
      eq(creditLedger.entryType, 'usage'),
      since ? gte(creditLedger.createdAt, since) : undefined,
    ))
    // By position: the today flag carries a bound parameter, which Postgres cannot match to the select list.
    .groupBy(sql`1`, sql`2`, sql`3`)
    .orderBy(sql`${cents} DESC`)
    .limit(SPEND_GROUPS_LISTED);
  const spent = groups.map((g) => ({ userId: g.userId, automationRef: g.automationRef, today: g.today === true, spentCents: Number(g.cents) }));
  const workflowIds = workflowIdsToName(spent);
  const flows = workflowIds.length === 0
    ? []
    : await db.select({ id: workflows.id, name: workflows.name, createdBy: workflows.createdBy }).from(workflows).where(inArray(workflows.id, workflowIds));
  const people = await userNamesById([
    ...groups.flatMap((g) => (g.userId === null ? [] : [g.userId])),
    ...flows.flatMap((f) => (f.createdBy === null ? [] : [f.createdBy])),
  ]);
  return consumerSpendRows(
    spent,
    { people, automations: new Map(flows.map((f) => [f.id, { name: f.name, createdBy: f.createdBy }])) },
  );
}

/** People's display names by id (decrypted), so no wallet surface hands the UI a raw id alone (UI-9, UI-10). */
async function userNamesById(userIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  const out = new Map<string, string>();
  for (const row of rows) {
    const name = (await decryptUserRow({ name: row.name })).name;
    if (name) out.set(row.id, name);
  }
  return out;
}

/** Drive names by id, for wallet lists (UI-10). */
async function driveNamesById(driveIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(driveIds)];
  if (unique.length === 0) return new Map();
  const rows = await db.select({ id: drives.id, name: drives.name }).from(drives).where(inArray(drives.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Org names by id, for wallet lists (UI-10): through the org repository (POL-1 seam). */
async function orgNamesById(orgIds: string[]): Promise<Map<string, string>> {
  return findOrganizationNames(orgIds);
}

async function poolFacts(orgId: string): Promise<PoolFacts | null> {
  const pool = await orgPoolRow(db, orgId);
  if (!pool) return null;
  // [D-OW-60] what a child may still draw of its allocation is net of its debt.
  const [children] = await db
    .select({ outstanding: sql<number>`coalesce(sum(greatest(${wallets.monthlyAllowanceCents} - ${wallets.spentCents} - ${wallets.debtCents}, 0)), 0)::int` })
    .from(wallets)
    .where(eq(wallets.parentWalletId, pool.id));
  const held = await liveHeldCents(db, [], [pool.id]);
  return {
    walletId: pool.id,
    availableCents: pool.monthlyRemainingCents + pool.topupRemainingCents - pool.debtCents - held,
    outstandingChildAllocationsCents: Number(children?.outstanding ?? 0),
  };
}

export interface DriveWalletRead {
  ok: true;
  viewer: Exclude<WalletViewer, 'none'>;
  actions: WalletAction[];
  /** Null when the drive has no wallet yet. */
  wallet: DriveWalletView | null;
}

async function readView(userId: string, access: WalletAccess): Promise<DriveWalletRead> {
  const row = await driveWalletRow(db, access.standing.driveId);
  if (!row) return { ok: true, viewer: access.viewer, actions: access.actions, wallet: null };
  // Only what this viewer may see is even loaded: spend by consumer for the lead and org
  // admins, the pool for org admins.
  const seesSpend = mayTakeWalletAction(access.viewer, 'view_spend_by_member', { orgDrive: access.orgDrive });
  const facts: DriveWalletFacts = {
    wallet: {
      id: row.id,
      driveId: access.standing.driveId,
      status: row.status,
      monthlyAllowanceCents: row.monthlyAllowanceCents,
      spentCents: row.spentCents,
      topupRemainingCents: row.topupRemainingCents,
      debtCents: row.debtCents,
      monthlyPeriodStart: row.monthlyPeriodStart,
      monthlyPeriodEnd: row.monthlyPeriodEnd,
      fallbackRule: row.fallbackRule,
      donationsEnabled: row.donationsEnabled,
      defaultSpendSource: row.defaultSpendSource,
      overshootChoice: row.overshootChoice,
      guestSpendEnabled: row.guestSpendEnabled,
      parentStatus: await walletStatusById(row.parentWalletId),
    },
    myCap: await myCapFacts(row.id, userId),
    spendByConsumer: seesSpend ? await spendByConsumer(row.id, row.monthlyPeriodStart) : [],
    pool: access.viewer === 'org_admin' && access.standing.orgId ? await poolFacts(access.standing.orgId) : null,
  };
  return { ok: true, viewer: access.viewer, actions: access.actions, wallet: projectDriveWallet(access.viewer, facts) };
}

/** GET a drive's wallet as this person may see it (SPEND-9, SPEND-10, UI-9). */
export async function getDriveWallet(actor: AccessActor, driveId: string, credential: WalletCredential): Promise<DriveWalletRead | WalletServiceError> {
  const userId = actor.userId;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  return readView(userId, access);
}

// ---------------------------------------------------------------------------
// Create, change, delete (UI-9)
// ---------------------------------------------------------------------------

/**
 * Seams for the concurrency tests only: `afterAccess` runs between the access decision and the write's
 * transaction (where a drive move can land), `afterDriveLock` inside the transaction once the drive row is
 * held. Production passes neither.
 */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface WalletWriteHooks {
  afterAccess?: () => Promise<void>;
  afterDriveLock?: () => Promise<void>;
}

const driveMoved = (): WalletServiceError => ({
  ok: false,
  status: 409,
  code: 'drive_moved',
  message: 'This drive moved into or out of an organization while the change was being made; try again',
});

/**
 * Inside a wallet write's transaction, FIRST (before any wallet row, so the lock order is drive then
 * wallets, as a move takes it): share-lock the drive row, which a move into or out of an org holds FOR
 * UPDATE, and confirm its org is still the one access was decided on. So the write, its funder and its
 * org audit event all belong to the drive's org at commit, never to the org it just left.
 */
async function lockDriveOrgStanding(tx: Tx, driveId: string, expectedOrgId: string | null): Promise<WalletServiceError | null> {
  const [drive] = await tx.select({ orgId: drives.orgId }).from(drives).where(eq(drives.id, driveId)).for('share');
  if (!drive) return notFound();
  return drive.orgId === expectedOrgId ? null : driveMoved();
}

/** AUD-1: a change to an ORG drive's wallet, staged with the change. A personal drive's wallet is no org's business. */
function orgWalletEvents(
  standing: { orgId: string | null; driveId: string },
  userId: string,
  eventType: 'org.wallet.allocation_changed' | 'org.wallet.topped_up' | 'org.wallet.donated',
  details: Record<string, unknown>,
): OrgAuditEvent[] {
  if (standing.orgId === null) return [];
  return [{ orgId: standing.orgId, driveId: standing.driveId, eventType, actorId: userId, resourceType: 'drive_wallet', resourceId: standing.driveId, details }];
}

/**
 * Create the drive's wallet under its parent (WAL-2): the org pool for an org drive, the
 * lead's personal wallet for a personal drive. Its allocation period follows the parent's
 * (D-OW-12); the reset sweep keeps it there.
 */
export async function createDriveWallet(
  actor: AccessActor,
  driveId: string,
  input: { allocationCents: number },
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<DriveWalletRead | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'create');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const denied = requireAction(access, 'create') ?? (await requireOrgActiveForWrite(access));
  if (denied) return denied;
  const plan = planWalletPatch({ allocationCents: input.allocationCents }, { status: 'active', debtCents: 0 });
  if (plan.kind === 'refuse') return { ok: false, status: 400, code: plan.reason, message: 'The allocation must be a whole, non-negative number of cents' };

  const { standing } = access;
  await hooks.afterAccess?.();
  const created = await transactionWithOrgAudit(async (tx, audit) => {
    const moved = await lockDriveOrgStanding(tx, driveId, standing.orgId);
    if (moved) return moved;
    await hooks.afterDriveLock?.();
    let parent: { id: string; monthlyPeriodStart: Date | null; monthlyPeriodEnd: Date | null } | null;
    if (standing.orgId !== null) {
      parent = await orgPoolRow(tx, standing.orgId);
    } else {
      const parentId = await ensurePersonalRootWalletId(tx, standing.ownerId);
      const [row] = await tx
        .select({ id: wallets.id, monthlyPeriodStart: wallets.monthlyPeriodStart, monthlyPeriodEnd: wallets.monthlyPeriodEnd })
        .from(wallets)
        .where(eq(wallets.id, parentId));
      parent = row ?? null;
    }
    if (!parent) return 'no_parent' as const;
    const inserted = await tx
      .insert(wallets)
      .values({
        ownerType: standing.orgId !== null ? 'org' : 'user',
        orgId: standing.orgId,
        userId: standing.orgId !== null ? null : standing.ownerId,
        subjectType: 'drive',
        subjectId: standing.driveId,
        parentWalletId: parent.id,
        monthlyAllowanceCents: input.allocationCents,
        monthlyPeriodStart: parent.monthlyPeriodStart,
        monthlyPeriodEnd: parent.monthlyPeriodEnd,
      })
      .onConflictDoNothing({ target: [wallets.subjectType, wallets.subjectId], where: sql`"subjectId" IS NOT NULL` })
      .returning({ id: wallets.id });
    if (inserted.length === 0) return 'exists' as const;
    await audit(...orgWalletEvents(standing, userId, 'org.wallet.allocation_changed', { operation: 'create', allocationCents: input.allocationCents }));
    return 'created' as const;
  });
  if (typeof created === 'object') return created;
  if (created === 'no_parent') {
    return { ok: false, status: 409, code: 'no_org_pool', message: 'This organization has no pool to allocate from yet' };
  }
  if (created === 'exists') return { ok: false, status: 409, code: 'wallet_exists', message: 'This drive already has a wallet' };
  void announceDriveWalletChange(driveId, 'allocation');
  return readView(userId, access);
}

/** Change a drive wallet's allocation, pause state, rules or default source; each field is its own action. */
export async function updateDriveWallet(
  actor: AccessActor,
  driveId: string,
  input: WalletPatchInput,
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<DriveWalletRead | WalletServiceError> {
  const userId = actor.userId;
  // Every field of a change is a write (allocate, pause, rules): a token may make none of them.
  const refused = refuseCredential(credential, input.allocationCents !== undefined || input.overshootChoice !== undefined || input.guestSpendEnabled !== undefined ? 'allocate' : input.paused !== undefined ? 'pause' : 'set_rules');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const lapsed = walletPatchOnlyRestricts(input) ? null : await requireOrgActiveForWrite(access);
  if (lapsed) return lapsed;

  await hooks.afterAccess?.();
  const outcome = await transactionWithOrgAudit(async (tx, audit): Promise<WalletServiceError | null> => {
    const moved = await lockDriveOrgStanding(tx, driveId, access.standing.orgId);
    if (moved) return moved;
    await hooks.afterDriveLock?.();
    const [row] = await tx
      .select({ id: wallets.id, status: wallets.status, debtCents: wallets.debtCents })
      .from(wallets)
      .where(and(eq(wallets.subjectType, 'drive'), eq(wallets.subjectId, driveId)))
      .for('update');
    if (!row) return { ok: false, status: 404, code: 'no_wallet', message: 'This drive has no wallet' };
    const plan = planWalletPatch(input, row);
    if (plan.kind === 'refuse') {
      return { ok: false, status: 400, code: plan.reason, message: plan.reason === 'invalid_amount' ? 'The allocation must be a whole, non-negative number of cents' : 'Nothing to change' };
    }
    for (const action of plan.actions) {
      const denied = requireAction(access, action);
      if (denied) return denied;
    }
    // A Home drive is never funded: its old wallet may only be run down, so its allocation can only go to 0.
    if (access.homeDrive && input.allocationCents !== undefined && input.allocationCents > 0) {
      return { ok: false, status: 403, code: 'home_drive_unfunded', message: 'Your Home drive cannot be funded. Its wallet can only be run down, paused or deleted.' };
    }
    await tx.update(wallets).set(plan.set).where(eq(wallets.id, row.id));
    await audit(...orgWalletEvents(access.standing, userId, 'org.wallet.allocation_changed', { operation: 'update', changes: { ...plan.set } }));
    return null;
  });
  if (outcome) return outcome;
  void announceDriveWalletChange(driveId, input.allocationCents !== undefined ? 'allocation' : input.paused !== undefined ? 'status' : 'rules');
  return readView(userId, access);
}

/** Delete a drive wallet that never moved money; anything else is paused instead (wallet-admin). */
export async function deleteDriveWallet(
  actor: AccessActor,
  driveId: string,
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<{ ok: true } | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'delete');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const denied = requireAction(access, 'delete') ?? (await requireOrgActiveForWrite(access));
  if (denied) return denied;

  await hooks.afterAccess?.();
  return transactionWithOrgAudit(async (tx, audit): Promise<{ ok: true } | WalletServiceError> => {
    const moved = await lockDriveOrgStanding(tx, driveId, access.standing.orgId);
    if (moved) return moved;
    await hooks.afterDriveLock?.();
    const [row] = await tx
      .select({ id: wallets.id, topupRemainingCents: wallets.topupRemainingCents, debtCents: wallets.debtCents })
      .from(wallets)
      .where(and(eq(wallets.subjectType, 'drive'), eq(wallets.subjectId, driveId)))
      .for('update');
    if (!row) return { ok: false, status: 404, code: 'no_wallet', message: 'This drive has no wallet' };
    const [holds] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(creditHolds)
      .where(and(eq(creditHolds.walletId, row.id), gt(creditHolds.expiresAt, new Date())));
    const [ledger] = await tx.select({ n: sql<number>`count(*)::int` }).from(creditLedger).where(eq(creditLedger.walletId, row.id));
    const [legs] = await tx
      .select({ cents: sql<number>`coalesce(sum(${walletFundingLegs.remainingCents}), 0)::int` })
      .from(walletFundingLegs)
      .where(eq(walletFundingLegs.walletId, row.id));
    const plan = planDeleteWallet({
      liveHoldCount: Number(holds?.n ?? 0),
      ledgerEntryCount: Number(ledger?.n ?? 0),
      legsRemainingCents: Math.max(Number(legs?.cents ?? 0), row.topupRemainingCents),
      debtCents: row.debtCents,
    });
    if (plan.kind === 'refuse') {
      return { ok: false, status: 409, code: plan.reason, message: 'This wallet has moved money; pause it instead of deleting it', blockers: plan.blockers };
    }
    await tx.delete(wallets).where(eq(wallets.id, row.id));
    await audit(...orgWalletEvents(access.standing, userId, 'org.wallet.allocation_changed', { operation: 'delete' }));
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Money in: top-up (WAL-3) and donation (WAL-4)
// ---------------------------------------------------------------------------

/**
 * Top up a drive wallet from its funder: the org pool for an org drive (org admins only), the
 * lead's own personal wallet for a personal drive. One owner funding leg per `idempotencyKey`.
 */
export async function topUpDriveWallet(
  actor: AccessActor,
  driveId: string,
  input: { amountCents: number; idempotencyKey: string },
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<{ ok: true; legId: string; amountCents: number; paidDebtCents: number; duplicate: boolean } | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'top_up');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const denied = requireAction(access, 'top_up') ?? (await requireOrgActiveForWrite(access));
  if (denied) return denied;
  if (!isBillingEnabled()) return { ok: false, status: 409, code: 'billing_disabled', message: 'Billing is not enabled on this deployment' };

  const { standing } = access;
  const sourceRef = `topup:${input.idempotencyKey}`;
  const target = await driveWalletRow(db, driveId);
  if (!target) return { ok: false, status: 404, code: 'no_wallet', message: 'This drive has no wallet' };
  const payerId = standing.orgId !== null
    ? (await orgPoolRow(db, standing.orgId))?.id ?? null
    : await ensurePersonalRootWalletId(db, standing.ownerId);
  if (!payerId) return { ok: false, status: 409, code: 'no_org_pool', message: 'This organization has no pool to pay from' };

  await hooks.afterAccess?.();
  const result = await transactionWithOrgAudit(async (tx, audit) => {
    // The payer was chosen from the drive's org; a move since then would fund it from the wrong one.
    const moved = await lockDriveOrgStanding(tx, driveId, standing.orgId);
    if (moved) return moved;
    await hooks.afterDriveLock?.();
    // The global wallet lock order (billing/wallet-legs): the drive (child) wallet, then its
    // parent — here the payer, the org pool or the lead's personal root. An id sort could take
    // the parent first and deadlock against a settle or a donation into the same wallet.
    const locked = new Map<string, typeof wallets.$inferSelect>();
    for (const id of [target.id, payerId]) {
      const [row] = await tx.select().from(wallets).where(eq(wallets.id, id)).for('update');
      if (row) locked.set(id, row);
    }
    const payer = locked.get(payerId);
    const drive = locked.get(target.id);
    if (!payer || !drive) return { ok: false as const, status: 404 as const, code: 'no_wallet' as const, message: 'The wallet was removed' };
    // A replay is a duplicate, checked AFTER the drive wallet's lock: a request racing the same
    // key waits on that lock and then sees the other's committed leg (the insert's ON CONFLICT
    // below stays as the backstop), so a retry never fails and never moves money twice.
    const duplicate = async () => {
      const [prior] = await tx.select({ id: walletFundingLegs.id }).from(walletFundingLegs).where(eq(walletFundingLegs.sourceRef, sourceRef)).limit(1);
      return prior ? { ok: true as const, legId: prior.id, amountCents: input.amountCents, paidDebtCents: 0, duplicate: true } : null;
    };
    const replay = await duplicate();
    if (replay) return replay;
    // What in-flight calls reserve against the payer, read AFTER the locks so a hold placed
    // meanwhile is counted: its own holds and its children's, since a child wallet's
    // allocation draws on its parent (the org pool, or the lead's personal wallet) — the
    // same rule the gate uses (spend-resolution: includeChildren on the root).
    const held = await liveHeldCents(tx, [payerId], [payerId]);

    const plan = planTopUp({
      amountCents: input.amountCents,
      payer: { walletId: payer.id, balance: { monthlyCents: payer.monthlyRemainingCents, topupCents: payer.topupRemainingCents, debtCents: payer.debtCents }, heldCents: held },
      target: { walletId: drive.id, legsRemainingCents: drive.topupRemainingCents, debtCents: drive.debtCents },
    });
    if (plan.kind === 'refuse') {
      return plan.reason === 'insufficient_funds'
        ? { ok: false as const, status: 402 as const, code: plan.reason, message: 'The funding wallet cannot cover this top-up' }
        : { ok: false as const, status: 400 as const, code: plan.reason, message: 'The amount must be a positive whole number of cents' };
    }
    const [leg] = await tx
      .insert(walletFundingLegs)
      .values({
        walletId: drive.id,
        funderKind: 'owner',
        funderUserId: standing.orgId === null ? standing.ownerId : null,
        funderOrgId: standing.orgId,
        originalCents: plan.leg.originalCents,
        remainingCents: plan.leg.remainingCents,
        nonRefundable: plan.leg.nonRefundable,
        sourceRef,
      })
      .onConflictDoNothing({ target: walletFundingLegs.sourceRef, where: sql`"sourceRef" IS NOT NULL` })
      .returning({ id: walletFundingLegs.id });
    if (!leg) {
      const raced = await duplicate();
      if (raced) return raced;
      throw new Error(`top-up ${sourceRef}: the leg neither inserted nor exists`);
    }
    await tx
      .update(wallets)
      .set({ monthlyRemainingCents: plan.payer.monthlyRemainingCents, topupRemainingCents: plan.payer.topupRemainingCents })
      .where(eq(wallets.id, payer.id));
    await tx
      .update(wallets)
      .set({
        topupRemainingCents: plan.target.topupRemainingCents,
        debtCents: plan.target.debtCents,
        ...(drive.status === 'over' && plan.target.debtCents === 0 ? { status: 'active' as const } : {}),
      })
      .where(eq(wallets.id, drive.id));
    await tx.insert(creditLedger).values([
      {
        userId,
        walletId: payer.id,
        entryType: 'wallet_topup',
        bucket: plan.payer.spentTopup > plan.payer.spentMonthly ? 'topup' : 'monthly',
        amountCents: -plan.amountCents,
        appliedCents: -plan.amountCents,
        stripeRef: `topup-out:${input.idempotencyKey}`,
        consumeStatus: 'applied',
      },
      {
        userId,
        walletId: drive.id,
        entryType: 'wallet_topup',
        bucket: 'topup',
        amountCents: plan.amountCents,
        appliedCents: plan.amountCents,
        stripeRef: `topup-in:${input.idempotencyKey}`,
        consumeStatus: 'applied',
      },
    ]);
    await audit(...orgWalletEvents(standing, userId, 'org.wallet.topped_up', { amountCents: plan.amountCents, paidDebtCents: plan.target.paidDebtCents, legId: leg.id }));
    return { ok: true as const, legId: leg.id, amountCents: plan.amountCents, paidDebtCents: plan.target.paidDebtCents, duplicate: false };
  });
  if (result.ok && !result.duplicate) void announceDriveWalletChange(driveId, 'balance');
  return result;
}

// ---------------------------------------------------------------------------
// Per-consumer caps (WAL-7)
// ---------------------------------------------------------------------------

/** One consumer's caps on a leg, as the wallet surfaces show them: cents plus credit counts, and their name. */
export interface ConsumerCapView {
  userId: string;
  displayName: string;
  dailyCapCents: number | null;
  monthlyCapCents: number | null;
  dailyCapCredits: string | null;
  monthlyCapCredits: string | null;
}

export interface WalletCapsRead {
  ok: true;
  walletId: string;
  caps: ConsumerCapView[];
}

function capView(row: { userId: string; name: string | null; dailyCapCents: number | null; monthlyCapCents: number | null }): ConsumerCapView {
  return {
    userId: row.userId,
    displayName: row.name ?? 'Unknown user',
    dailyCapCents: row.dailyCapCents,
    monthlyCapCents: row.monthlyCapCents,
    dailyCapCredits: row.dailyCapCents === null ? null : formatCreditCount(row.dailyCapCents),
    monthlyCapCredits: row.monthlyCapCents === null ? null : formatCreditCount(row.monthlyCapCents),
  };
}

/** Every person's caps on `walletId`, by name. */
async function capsOnWallet(walletId: string): Promise<ConsumerCapView[]> {
  const rows = await db
    .select({
      consumerKey: walletConsumerCaps.consumerKey,
      dailyCapCents: walletConsumerCaps.dailyCapCents,
      monthlyCapCents: walletConsumerCaps.monthlyCapCents,
      name: users.name,
    })
    .from(walletConsumerCaps)
    .leftJoin(users, sql`${walletConsumerCaps.consumerKey} = 'user:' || ${users.id}`)
    .where(eq(walletConsumerCaps.walletId, walletId));
  const people = rows.filter((r) => r.consumerKey.startsWith('user:'));
  const views = await Promise.all(people.map(async (r) => capView({
    userId: r.consumerKey.slice('user:'.length),
    name: (await decryptUserRow({ name: r.name })).name ?? null,
    dailyCapCents: r.dailyCapCents,
    monthlyCapCents: r.monthlyCapCents,
  })));
  return views
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

const noWallet = (): WalletServiceError => ({ ok: false, status: 404, code: 'no_wallet', message: 'This drive has no wallet' });
const invalidCap = (): WalletServiceError => ({ ok: false, status: 400, code: 'invalid_amount', message: 'A cap must be a whole, non-negative number of cents, or null for no cap' });
const notAConsumer = (): WalletServiceError => ({ ok: false, status: 404, code: 'not_a_consumer', message: 'That person cannot spend in this drive' });

/** The caps set on a drive's wallet, per person (WAL-7). For whoever may set them, and the lead. */
export async function listDriveWalletCaps(actor: AccessActor, driveId: string, credential: WalletCredential): Promise<WalletCapsRead | WalletServiceError> {
  const userId = actor.userId;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  if (!access.actions.includes('set_caps') && !access.actions.includes('view_spend_by_member')) return forbidden('set_caps');
  const row = await driveWalletRow(db, driveId);
  if (!row) return noWallet();
  return { ok: true, walletId: row.id, caps: await capsOnWallet(row.id) };
}

/**
 * Write one person's caps on a drive's wallet (WAL-7): org admins on an org drive, the lead (the
 * wallet's owner) on a personal drive — wallet-access `set_caps`. Enabling with nothing named
 * takes the D20.5 defaults; null in a window is no cap there. The person must be able to spend
 * in the drive. `null` input clears the row (unlimited within the wallet).
 */
export async function setDriveWalletCap(
  actor: AccessActor,
  driveId: string,
  consumerId: string,
  input: ConsumerCapWriteInput | null,
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<WalletCapsRead | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'set_caps');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const denied = requireAction(access, 'set_caps');
  if (denied) return denied;
  const lapsed = await requireOrgActiveForWrite(access);
  const consumer = await loadDriveWalletStanding(consumerId, driveId);
  if (!consumer || walletViewerRole(consumer) === 'none') return notAConsumer();
  const row = await driveWalletRow(db, driveId);
  if (!row) return noWallet();
  await hooks.afterAccess?.();
  // The drive must still have the org standing access was decided on, share-locked for the
  // write, like every other wallet write: a personal lead's cap must not land on a leg that
  // became an org's mid-request (drive_moved).
  // A drive-wallet leg with no cap row (or a null window) has no cap there.
  const restrictOnly = lapsed ? async (): Promise<RestrictOnly> => ({ refusal: lapsed, effective: (caps: ConsumerCaps | null): ConsumerCaps => caps ?? { dailyCents: null, monthlyCents: null } }) : undefined;
  const written = await writeConsumerCap(
    row.id,
    consumerId,
    input,
    orgWalletEvents(access.standing, userId, 'org.wallet.allocation_changed', { operation: input === null ? 'clear_consumer_cap' : 'set_consumer_cap', consumerId }),
    (tx) => lockDriveOrgStanding(tx, driveId, access.standing.orgId),
    restrictOnly,
  );
  if (written) return written;
  void announceWalletChange(row.id, 'caps');
  return { ok: true, walletId: row.id, caps: await capsOnWallet(row.id) };
}

/**
 * While the org is lapsed ([D-OW-33]): the write applies only if it lowers no window's effective limit, judged
 * against the row read under its lock; otherwise `refusal`. `effective` maps a stored row (or none) to its limits.
 */
interface RestrictOnly {
  refusal: WalletServiceError;
  effective: (caps: ConsumerCaps | null) => ConsumerCaps;
}

/** Upsert (or, for null, delete) one consumer's caps on a leg, under the row's lock. */
async function writeConsumerCap(
  walletId: string,
  consumerId: string,
  input: ConsumerCapWriteInput | null,
  /** AUD-1: the org events of a write that applies, staged with it. */
  auditEvents: readonly OrgAuditEvent[],
  guard?: (tx: Tx) => Promise<WalletServiceError | null>,
  /** Resolved inside the write's transaction (after `guard`), so what it reads is read under that transaction's locks. */
  restrictOnlyIn?: (tx: Tx) => Promise<RestrictOnly>,
): Promise<WalletServiceError | null> {
  const consumerKey = userConsumerKey(consumerId);
  return transactionWithOrgAudit(async (tx, audit): Promise<WalletServiceError | null> => {
    const blocked = guard ? await guard(tx) : null;
    if (blocked) return blocked;
    const restrictOnly = restrictOnlyIn ? await restrictOnlyIn(tx) : undefined;
    const [existing] = await tx
      .select({ dailyCents: walletConsumerCaps.dailyCapCents, monthlyCents: walletConsumerCaps.monthlyCapCents })
      .from(walletConsumerCaps)
      .where(and(eq(walletConsumerCaps.walletId, walletId), eq(walletConsumerCaps.consumerKey, consumerKey)))
      .for('update');
    if (input === null) {
      if (restrictOnly && !capChangeOnlyRestricts(restrictOnly.effective(existing ?? null), restrictOnly.effective(null))) return restrictOnly.refusal;
      await tx.delete(walletConsumerCaps).where(and(eq(walletConsumerCaps.walletId, walletId), eq(walletConsumerCaps.consumerKey, consumerKey)));
      await audit(...auditEvents);
      return null;
    }
    const plan = planConsumerCapWrite(input, existing ?? null);
    if (plan.kind === 'refuse') return invalidCap();
    if (restrictOnly && !capChangeOnlyRestricts(restrictOnly.effective(existing ?? null), restrictOnly.effective(plan.caps))) return restrictOnly.refusal;
    await tx
      .insert(walletConsumerCaps)
      .values({ walletId, consumerKey, dailyCapCents: plan.caps.dailyCents, monthlyCapCents: plan.caps.monthlyCents })
      .onConflictDoUpdate({
        target: [walletConsumerCaps.walletId, walletConsumerCaps.consumerKey],
        set: { dailyCapCents: plan.caps.dailyCents, monthlyCapCents: plan.caps.monthlyCents, updatedAt: new Date() },
      });
    await audit(...auditEvents);
    return null;
  });
}

/**
 * Write one member's caps on the org pool leg — their seat (WAL-7): the org's Owner or an Admin,
 * for an accepted member (wallet-access `decideSeatCapWrite`). The monthly window is the seat
 * allowance for that member (WAL-2); null clears the row back to the org's allowance.
 */
export async function setSeatCap(
  userId: string,
  orgId: string,
  consumerId: string,
  input: ConsumerCapWriteInput | null,
): Promise<WalletCapsRead | WalletServiceError> {
  const decision = decideSeatCapWrite({
    actorRole: await findMembershipRole(orgId, userId),
    consumerRole: await findMembershipRole(orgId, consumerId),
  });
  if (!decision.ok) {
    return { ok: false, status: decision.status, code: decision.code, message: decision.code === 'insufficient_role' ? 'Only the organization Owner or an Admin can set a seat cap' : decision.code === 'not_org_member' ? 'That person is not a member of this organization' : 'Organization not found' };
  }
  const active = await checkOrgActive(orgId);
  const pool = await orgPoolRow(db, orgId);
  if (!pool) return active.ok ? { ok: false, status: 409, code: 'no_org_pool', message: 'This organization has no pool yet' } : { ok: false, status: active.status, code: active.code, message: active.message };
  // A seat with no row, or no monthly window of its own, draws the org's seat allowance (WAL-2): that is its monthly
  // limit. It is read FOR SHARE on the org row inside the cap write's transaction, so a policy change cutting it
  // (which holds that row FOR UPDATE) is waited for, never judged against a stale value (review #2817 P3-2).
  const restrictOnly = active.ok
    ? undefined
    : async (tx: Tx): Promise<RestrictOnly> => {
        const allowance = (await getOrgPolicies(orgId, tx, { forShare: true })).seatAllowanceCents;
        return {
          refusal: { ok: false, status: active.status, code: active.code, message: active.message },
          effective: (caps: ConsumerCaps | null): ConsumerCaps => ({ dailyCents: caps?.dailyCents ?? null, monthlyCents: caps?.monthlyCents ?? allowance }),
        };
      };
  const written = await writeConsumerCap(
    pool.id,
    consumerId,
    input,
    [{
      orgId,
      eventType: 'org.wallet.allocation_changed',
      actorId: userId,
      resourceType: 'org_pool',
      resourceId: pool.id,
      details: { operation: input === null ? 'clear_seat_cap' : 'set_seat_cap', consumerId },
    }],
    undefined,
    restrictOnly,
  );
  if (written) return written;
  void announceOrgChange(orgId, 'seat_caps');
  return { ok: true, walletId: pool.id, caps: await capsOnWallet(pool.id) };
}

/**
 * The org pool's kill switch (WAL-7): pause or resume the pool. Callers authorize (PATCH
 * /api/orgs/[orgId]/pool: Owner and Admins, session only). A paused pool funds nothing — no seat,
 * no drive wallet under it, no org compute — so every gate refuses source_paused until it resumes.
 * Pausing applies even while the org is lapsed ([D-OW-33]); resuming does not (SEAT-9). Decided on
 * the pool row locked FOR UPDATE, so it cannot race a refill or a settle into a stale status.
 */
export async function setOrgPoolPaused(
  userId: string,
  orgId: string,
  paused: boolean,
): Promise<{ ok: true; walletId: string; status: WalletStatus } | WalletServiceError> {
  const active = await checkOrgActive(orgId);
  // AUD-1: a status change's event commits with it (the outbox).
  const outcome = await transactionWithOrgAudit(async (tx, audit): Promise<{ ok: true; walletId: string; status: WalletStatus; from: WalletStatus } | WalletServiceError> => {
    const [pool] = await tx
      .select({ id: wallets.id, status: wallets.status, debtCents: wallets.debtCents })
      .from(wallets)
      .where(and(eq(wallets.ownerType, 'org'), eq(wallets.orgId, orgId), isNull(wallets.subjectType), isNull(wallets.parentWalletId)))
      .for('update');
    if (!pool) return { ok: false, status: 409, code: 'no_org_pool', message: 'This organization has no pool yet' };
    const plan = planOrgPoolPause({ paused, debtCents: pool.debtCents, orgActive: active.ok });
    // Only a lapsed org is refused (SEAT-9: it may pause, never resume).
    if (plan.kind === 'refuse' && !active.ok) return { ok: false, status: active.status, code: active.code, message: active.message };
    if (plan.kind === 'refuse') return { ok: false, status: 409, code: 'org_lapsed', message: 'This organization is lapsed' };
    if (plan.status !== pool.status) {
      await tx.update(wallets).set({ status: plan.status }).where(eq(wallets.id, pool.id));
      await audit({
        orgId,
        eventType: 'org.wallet.allocation_changed',
        actorId: userId,
        resourceType: 'org_pool',
        resourceId: pool.id,
        details: { operation: paused ? 'pause_pool' : 'resume_pool', from: pool.status, to: plan.status },
      });
    }
    return { ok: true, walletId: pool.id, status: plan.status, from: pool.status };
  });
  if (!outcome.ok) return outcome;
  if (outcome.from !== outcome.status) void announceOrgChange(orgId, 'wallet');
  return { ok: true, walletId: outcome.walletId, status: outcome.status };
}

/** One member's seat as Members & seats shows it (WAL-7, D-OW-38 "seat allowance remaining"). */
export interface OrgSeatCapView {
  userId: string;
  displayName: string;
  /** The member's own caps on their seat; null = none set. */
  dailyCapCents: number | null;
  monthlyCapCents: number | null;
  /** The monthly limit in force: their monthly cap, else the org's seat allowance (WAL-2: never unlimited). */
  monthlyLimitCents: number;
  /** What is left this period and today, after settled spend and holds in flight; daily null = no daily limit. */
  monthlyRemainingCents: number;
  dailyRemainingCents: number | null;
}

export interface OrgSeatCapsRead {
  /** The org pool, or null before the org has one. */
  walletId: string | null;
  seatAllowanceCents: number;
  seats: OrgSeatCapView[];
}

/** Each accepted member's seat facts on the org pool, read exactly as the credit gate reads them (one batch, no query per member). */
async function memberSeatFacts(orgId: string, pool: NonNullable<Awaited<ReturnType<typeof orgPoolRow>>>, seatAllowanceCents: number, now: Date) {
  const members = await listOrgMembers(orgId);
  const facts = await loadSeatCapFactsForUsers(db, {
    poolId: pool.id,
    poolPeriodStart: pool.monthlyPeriodStart,
    userIds: members.map((m) => m.userId),
    policySeatAllowanceCents: seatAllowanceCents,
    now,
  });
  return members.flatMap((member) => {
    const f = facts.get(member.userId);
    return f ? [{ member, facts: f }] : [];
  });
}

/**
 * Every member's seat caps and what is left of them, through the ONE seat-remaining computation
 * (seatAllowancesFor: the gate's facts and cap check, the policy through readOrgSpendPolicy), so this page,
 * GET /api/wallets, the spending-from popover and the gate agree on one figure. Fixed cost: the members, the
 * pool, the policy and four seat-fact queries, whatever the member count.
 * Callers authorize (Owner or Admin: the org gate on GET /api/orgs/[orgId]/seat-caps).
 */
export async function listOrgSeatCaps(orgId: string, now: Date = new Date()): Promise<OrgSeatCapsRead> {
  const pool = await orgPoolRow(db, orgId);
  if (!pool) return { walletId: null, seatAllowanceCents: (await readOrgSpendPolicy(db, orgId)).seatAllowanceCents, seats: [] };
  const members = await listOrgMembers(orgId);
  const read = await seatAllowancesFor(db, { orgId, poolId: pool.id, poolPeriodStart: pool.monthlyPeriodStart, userIds: members.map((m) => m.userId), now });
  const seats: OrgSeatCapView[] = members.flatMap((member) => {
    const seat = read.seats.get(member.userId);
    if (!seat) return [];
    return [{
      userId: member.userId,
      displayName: member.name || member.email,
      dailyCapCents: seat.dailyCapCents,
      monthlyCapCents: seat.monthlyCapCents,
      monthlyLimitCents: seat.allowanceCents,
      monthlyRemainingCents: seat.monthlyRemainingCents,
      dailyRemainingCents: seat.dailyRemainingCents,
    }];
  });
  return { walletId: pool.id, seatAllowanceCents: read.seatAllowanceCents, seats };
}

/** The org pool and where it goes (D-OW-38 "pool split"; SPEND-10; canvas Plan & seats "Credits pool"). */
export interface OrgPoolSplit {
  /** The org pool, or null before the first payment funds one. */
  walletId: string | null;
  /** The pool's status as shown (WAL-7: `paused` is its kill switch, `over` its debt); null without a pool. */
  status: WalletStatus | null;
  /** What the pool can still spend this period (refill + top-ups − debt − holds). */
  availableCents: number;
  /** Of that, what no drive wallet's allocation still claims (poolUnallocatedCents). May be negative. */
  unallocatedCents: number;
  /** When the pool refills (its period end), ISO. */
  periodEnd: string | null;
  /** Seat allowances: members, each one's monthly allowance (POL-7), and what seats drew this period. */
  /** allocatedCents = members × allowance; spentCents = each member's gross seat spend this period, as the gate reads it. */
  seats: { memberCount: number; allowanceCents: number; allocatedCents: number; spentCents: number };
  /** Every drive wallet the pool funds, by drive name. */
  driveWallets: { driveId: string; driveName: string; walletId: string; allocationCents: number; spentCents: number; status: 'active' | 'over' | 'paused' }[];
  /** Live org drives without a wallet: they spend seat allowances only. */
  drivesWithoutWallet: { id: string; name: string }[];
}

/** The pool split for Owner and Admins (callers authorize: GET /api/orgs/[orgId]/pool, Admin+). */
export async function getOrgPoolSplit(orgId: string, now: Date = new Date()): Promise<OrgPoolSplit> {
  const policies = await getOrgPolicies(orgId);
  const [{ memberCount }] = await db.select({ memberCount: sql<number>`count(*)::int` }).from(orgMembers).where(eq(orgMembers.orgId, orgId));
  const pool = await orgPoolRow(db, orgId);
  const facts = await poolFacts(orgId);
  if (!pool || !facts) {
    return { walletId: null, status: null, availableCents: 0, unallocatedCents: 0, periodEnd: null, seats: { memberCount: Number(memberCount), allowanceCents: policies.seatAllowanceCents, allocatedCents: Number(memberCount) * policies.seatAllowanceCents, spentCents: 0 }, driveWallets: [], drivesWithoutWallet: [] };
  }
  // The gate's own seat facts per member (windowed by the seat period, each call netted to >= 0): never a
  // second ledger sum (review P2-4).
  const seatFacts = await memberSeatFacts(orgId, pool, policies.seatAllowanceCents, now);
  const seatSpentTotal = seatFacts.reduce((sum, { facts }) => sum + seatSpentCents(facts.windows.period.grossMillicents), 0);
  const children = await db
    .select({ id: wallets.id, driveId: wallets.subjectId, allocationCents: wallets.monthlyAllowanceCents, spentCents: wallets.spentCents, status: wallets.status, debtCents: wallets.debtCents })
    .from(wallets)
    .where(and(eq(wallets.parentWalletId, pool.id), eq(wallets.subjectType, 'drive')));
  const orgDrives = await db
    .select({ id: drives.id, name: drives.name })
    .from(drives)
    .where(and(eq(drives.orgId, orgId), eq(drives.isTrashed, false)))
    .limit(5000);
  const names = new Map(orgDrives.map((d) => [d.id, d.name]));
  const withWallet = new Set(children.flatMap((c) => (c.driveId ? [c.driveId] : [])));
  const driveWallets = children
    .flatMap((c) => (c.driveId && names.has(c.driveId)
      ? [{ driveId: c.driveId, driveName: names.get(c.driveId) as string, walletId: c.id, allocationCents: c.allocationCents, spentCents: c.spentCents, status: displayedWalletStatus({ ...c, parentStatus: pool.status }) }]
      : []))
    .sort((a, b) => a.driveName.localeCompare(b.driveName));
  return {
    walletId: pool.id,
    status: displayedWalletStatus(pool),
    availableCents: facts.availableCents,
    unallocatedCents: poolUnallocatedCents(facts),
    periodEnd: pool.monthlyPeriodEnd?.toISOString() ?? null,
    seats: { memberCount: Number(memberCount), allowanceCents: policies.seatAllowanceCents, allocatedCents: Number(memberCount) * policies.seatAllowanceCents, spentCents: seatSpentTotal },
    driveWallets,
    drivesWithoutWallet: orgDrives.filter((d) => !withWallet.has(d.id)).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Donate from the caller's own balance to the drive's wallet (WAL-4); the donation shell re-checks visibility. */
export async function donateToDrive(
  actor: AccessActor,
  driveId: string,
  input: { amountCents: number; idempotencyKey: string },
  credential: WalletCredential,
  hooks: WalletWriteHooks = {},
): Promise<{ ok: true; legId: string | null; amountCents: number; duplicate: boolean } | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'donate');
  if (refused) return refused;
  const access = await walletAccess(actor, driveId, credential);
  if (!access.ok) return access;
  const denied = requireAction(access, 'donate') ?? (await requireOrgActiveForWrite(access));
  if (denied) return denied;
  const target = await driveWalletRow(db, driveId);
  if (!target) return { ok: false, status: 404, code: 'no_wallet', message: 'This drive has no wallet' };

  await hooks.afterAccess?.();
  const outcome = await donateToDriveWallet({
    donorUserId: userId,
    targetWalletId: target.id,
    amountCents: input.amountCents,
    donationId: input.idempotencyKey,
    // Re-checked under the drive row's lock inside the donation's transaction (see lockDriveOrgStanding).
    expectedDrive: { driveId, orgId: access.standing.orgId },
    afterDriveLock: hooks.afterDriveLock,
    auditEvents: (donated) => orgWalletEvents(access.standing, userId, 'org.wallet.donated', donated),
  });
  if (outcome.kind === 'donated') {
    void announceDriveWalletChange(driveId, 'balance');
    return { ok: true, legId: outcome.legId, amountCents: outcome.amountCents, duplicate: false };
  }
  if (outcome.kind === 'duplicate') return { ok: true, legId: outcome.legId, amountCents: input.amountCents, duplicate: true };
  switch (outcome.reason) {
    case 'insufficient_funds':
      return { ok: false, status: 402, code: outcome.reason, message: 'Your balance cannot cover this donation' };
    case 'drive_moved':
      return driveMoved();
    case 'donations_disabled':
      return { ok: false, status: 409, code: outcome.reason, message: 'This drive does not accept donations' };
    case 'billing_disabled':
      return { ok: false, status: 409, code: outcome.reason, message: 'Billing is not enabled on this deployment' };
    case 'cannot_see_drive':
    case 'wallet_not_found':
      return notFound();
    default:
      return { ok: false, status: 400, code: outcome.reason, message: 'This donation cannot be made' };
  }
}

// ---------------------------------------------------------------------------
// Settings › Usage › Wallets (UI-10): what I spend from, what I fund, my default
// ---------------------------------------------------------------------------

/**
 * Every amount is cents of credit value with its credit count beside it (`…Credits`, the money
 * model's formatter), so a client displays credits without converting (MON-5).
 */
export interface MyWallets {
  personal: { walletId: string; remainingCents: number; remainingCredits: string; defaultSpendSource: SpendSourceKind | null };
  /** Drive wallets of drives I can open: the consumer amount and my own spend only (SPEND-9, UI-10), by drive name. */
  driveWallets: DriveWalletListEntry[];
  /**
   * A seat on each org I belong to: my own allowance only, never the pool (SPEND-9), by org name.
   * The allowance, what I spent of it and what is left (D-OW-38 read model, seatAllowanceFor).
   */
  seats: {
    orgId: string;
    orgName: string | null;
    walletId: string;
    allowanceCents: number;
    allowanceCredits: string;
    spentCents: number;
    spentCredits: string;
    remainingCents: number;
    remainingCredits: string;
  }[];
  /** What I fund: drive wallets my personal wallet parents, pools I administer (SPEND-10), my donations. */
  funds: {
    driveWallets: DriveWalletListEntry[];
    pools: { orgId: string; orgName: string | null; walletId: string; availableCents: number; unallocatedCents: number; availableCredits: string; unallocatedCredits: string }[];
    donations: {
      walletId: string;
      driveId: string | null;
      driveName: string | null;
      originalCents: number;
      originalCredits: string;
      remainingCents: number;
      remainingCredits: string;
      createdAt: string;
    }[];
  };
}

/**
 * What one person spent from each of these wallets in its current period (UI-10 "you spent N"): their
 * own usage rows only, since each wallet's period start (all time for a wallet with none yet).
 */
async function mySpendByWallet(userId: string, walletIds: string[]): Promise<Map<string, number>> {
  if (walletIds.length === 0) return new Map();
  const rows = await db
    .select({ walletId: creditLedger.walletId, cents: sql<number>`coalesce(-sum(${creditLedger.appliedCents}), 0)::int` })
    .from(creditLedger)
    .innerJoin(wallets, eq(wallets.id, creditLedger.walletId))
    .where(and(
      eq(creditLedger.userId, userId),
      eq(creditLedger.entryType, 'usage'),
      inArray(creditLedger.walletId, walletIds),
      sql`(${wallets.monthlyPeriodStart} IS NULL OR ${creditLedger.createdAt} >= ${wallets.monthlyPeriodStart})`,
    ))
    .groupBy(creditLedger.walletId);
  return new Map(rows.map((r) => [r.walletId, Number(r.cents)]));
}

export async function listMyWallets(actor: AccessActor, credential: WalletCredential): Promise<MyWallets> {
  const userId = actor.userId;
  const personalId = await ensurePersonalRootWalletId(db, userId);
  const [personal] = await db
    .select({ monthlyRemainingCents: wallets.monthlyRemainingCents, topupRemainingCents: wallets.topupRemainingCents, debtCents: wallets.debtCents, defaultSpendSource: wallets.defaultSpendSource })
    .from(wallets)
    .where(eq(wallets.id, personalId));
  const personalRemaining = Math.max(0, (personal?.monthlyRemainingCents ?? 0) + (personal?.topupRemainingCents ?? 0) - (personal?.debtCents ?? 0));
  const result: MyWallets = {
    personal: {
      walletId: personalId,
      remainingCents: personalRemaining,
      remainingCredits: formatCreditCount(personalRemaining),
      defaultSpendSource: personal?.defaultSpendSource ?? null,
    },
    driveWallets: [],
    seats: [],
    funds: { driveWallets: [], pools: [], donations: [] },
  };

  const orgAdmissions = new Map<string, Promise<boolean>>();
  const admitsOrg = (orgId: string): Promise<boolean> => {
    const existing = orgAdmissions.get(orgId);
    if (existing) return existing;
    const decision = checkActorOrgAuthentication(actor, orgId).then(result => result.allowed);
    orgAdmissions.set(orgId, decision);
    return decision;
  };

  // Funding history still contains org content (drive names and balances).
  // Read only its resource references until the credential admits those orgs.
  const donationRefs = await db
    .select({ id: walletFundingLegs.id, subjectId: wallets.subjectId, orgId: wallets.orgId })
    .from(walletFundingLegs)
    .innerJoin(wallets, eq(wallets.id, walletFundingLegs.walletId))
    .where(and(eq(walletFundingLegs.funderUserId, userId), eq(walletFundingLegs.funderKind, 'donation')))
    .limit(500);
  const donationDriveIds = await filterDrivesForActor(actor, [...new Set(donationRefs.flatMap(ref => ref.subjectId ? [ref.subjectId] : []))]);
  const admittedDonationIds: string[] = [];
  for (const ref of donationRefs) {
    if (ref.orgId && !(await admitsOrg(ref.orgId))) continue;
    if (ref.subjectId && !donationDriveIds.has(ref.subjectId)) continue;
    admittedDonationIds.push(ref.id);
  }
  const donations = admittedDonationIds.length === 0 ? [] : await db
    .select({ walletId: walletFundingLegs.walletId, subjectId: wallets.subjectId, originalCents: walletFundingLegs.originalCents, remainingCents: walletFundingLegs.remainingCents, createdAt: walletFundingLegs.createdAt })
    .from(walletFundingLegs)
    .innerJoin(wallets, eq(wallets.id, walletFundingLegs.walletId))
    .where(and(eq(walletFundingLegs.funderUserId, userId), inArray(walletFundingLegs.id, admittedDonationIds)));
  const donationDriveNames = await driveNamesById(donations.flatMap((d) => (d.subjectId ? [d.subjectId] : [])));
  result.funds.donations = donations.map((d) => ({
    walletId: d.walletId,
    driveId: d.subjectId,
    driveName: d.subjectId ? donationDriveNames.get(d.subjectId) ?? null : null,
    originalCents: d.originalCents,
    originalCredits: formatCreditCount(d.originalCents),
    remainingCents: d.remainingCents,
    remainingCredits: formatCreditCount(d.remainingCents),
    createdAt: d.createdAt.toISOString(),
  }));

  // The drives this credential can open, through the one access model (sign-in policy included); nothing else is listed.
  const driveIds = await getDriveIdsForUser(actor);
  if (driveIds.length > 0) {
    const rows = await db
      .select({ id: wallets.id, subjectId: wallets.subjectId, parentWalletId: wallets.parentWalletId, status: wallets.status, monthlyAllowanceCents: wallets.monthlyAllowanceCents, spentCents: wallets.spentCents, topupRemainingCents: wallets.topupRemainingCents, debtCents: wallets.debtCents })
      .from(wallets)
      .where(and(eq(wallets.subjectType, 'drive'), inArray(wallets.subjectId, driveIds)))
      .limit(1000);
    const driveNames = await driveNamesById(rows.flatMap((r) => (r.subjectId ? [r.subjectId] : [])));
    const mySpent = await mySpendByWallet(userId, rows.map((r) => r.id));
    for (const row of rows) {
      if (!row.subjectId) continue;
      const entry = driveWalletListEntry({ ...row, subjectId: row.subjectId }, driveNames.get(row.subjectId) ?? null, mySpent.get(row.id) ?? 0);
      result.driveWallets.push(entry);
      // The funder sees the balance of what they fund (UI-10), as its consumers do.
      if (row.parentWalletId === personalId) result.funds.driveWallets.push(entry);
    }
  }

  const memberships = await db
    .select({ orgId: orgMembers.orgId, role: orgMembers.role })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId))
    .limit(200);
  const admittedMemberships: typeof memberships = [];
  for (const membership of memberships) {
    if (await admitsOrg(membership.orgId)) admittedMemberships.push(membership);
  }
  const orgNames = await orgNamesById(admittedMemberships.map((m) => m.orgId));
  for (const m of admittedMemberships) {
    const pool = await orgPoolRow(db, m.orgId);
    if (!pool) continue;
    const orgName = orgNames.get(m.orgId) ?? null;
    const seat = await seatAllowanceFor(db, { orgId: m.orgId, poolId: pool.id, poolPeriodStart: pool.monthlyPeriodStart, userId, now: new Date() });
    result.seats.push({
      orgId: m.orgId,
      orgName,
      walletId: pool.id,
      allowanceCents: seat.allowanceCents,
      allowanceCredits: formatCreditCount(seat.allowanceCents),
      spentCents: seat.spentCents,
      spentCredits: formatCreditCount(seat.spentCents),
      remainingCents: seat.remainingCents,
      remainingCredits: formatCreditCount(seat.remainingCents),
    });
    if (credential === 'session' && holdsOrgRole(m.role, 'ADMIN')) {
      const facts = await poolFacts(m.orgId);
      if (facts) {
        const unallocatedCents = facts.availableCents - facts.outstandingChildAllocationsCents;
        result.funds.pools.push({
          orgId: m.orgId,
          orgName,
          walletId: facts.walletId,
          availableCents: facts.availableCents,
          unallocatedCents,
          availableCredits: formatCreditCount(facts.availableCents),
          unallocatedCredits: formatCreditCount(unallocatedCents),
        });
      }
    }
  }
  return result;
}

/** Set (or clear, with null) the person's own default source (SPEND-3, UI-10). */
export async function setPersonalDefaultSource(
  userId: string,
  source: SpendSourceKindValue | null,
  credential: WalletCredential,
): Promise<{ ok: true; defaultSpendSource: SpendSourceKind | null } | WalletServiceError> {
  const refused = refuseCredential(credential, 'set_default_source');
  if (refused) return refused;
  const walletId = await ensurePersonalRootWalletId(db, userId);
  await db.update(wallets).set({ defaultSpendSource: source }).where(and(eq(wallets.id, walletId), personalRootWalletOf(userId)));
  // JOURNEYS-3: the person's other windows refetch their previews, so what they display
  // stays the source the next send will actually spend.
  void announceSpendPreferenceChange(userId);
  return { ok: true, defaultSpendSource: source };
}

// ---------------------------------------------------------------------------
// "Always my own credits" (SPEND-5)
// ---------------------------------------------------------------------------

/** The person's two switches as the gate reads them: global, and for `driveId`. */
export async function getAlwaysOwnCredits(
  userId: string,
  driveId: string | null,
): Promise<{ ok: true; alwaysOwnCredits: boolean; alwaysOwnCreditsInDrive: boolean }> {
  const [root] = await db.select({ on: wallets.alwaysOwnCredits }).from(wallets).where(personalRootWalletOf(userId)).limit(1);
  const [inDrive] = driveId
    ? await db
        .select({ userId: driveSpendOverrides.userId })
        .from(driveSpendOverrides)
        .where(and(eq(driveSpendOverrides.userId, userId), eq(driveSpendOverrides.driveId, driveId)))
        .limit(1)
    : [];
  return { ok: true, alwaysOwnCredits: root?.on ?? false, alwaysOwnCreditsInDrive: inDrive !== undefined };
}

/**
 * Turn "Always my own credits" on or off (SPEND-5): the one global switch (`driveId` null, on
 * the person's own root wallet) or the switch for one drive. It only ever narrows what a call
 * spends, but a per-drive switch is still set only for a drive the person can open (the
 * permissions module decides), so the table never names a drive to someone outside it.
 * Session only ([D-OW-26]): a token cannot change what an account spends from.
 */
export async function setAlwaysOwnCredits(
  actor: AccessActor,
  input: { driveId: string | null; enabled: boolean },
  credential: WalletCredential,
): Promise<{ ok: true; driveId: string | null; enabled: boolean } | WalletServiceError> {
  const userId = actor.userId;
  const refused = refuseCredential(credential, 'set_spend_override');
  if (refused) return refused;
  if (input.driveId === null) {
    const walletId = await ensurePersonalRootWalletId(db, userId);
    await db.update(wallets).set({ alwaysOwnCredits: input.enabled }).where(and(eq(wallets.id, walletId), personalRootWalletOf(userId)));
    void announceSpendPreferenceChange(userId);
    return { ok: true, driveId: null, enabled: input.enabled };
  }
  if (!(await getUserDriveAccess(actor, input.driveId))) return notFound();
  if (input.enabled) {
    await db.insert(driveSpendOverrides).values({ userId, driveId: input.driveId }).onConflictDoNothing();
  } else {
    await db.delete(driveSpendOverrides).where(and(eq(driveSpendOverrides.userId, userId), eq(driveSpendOverrides.driveId, input.driveId)));
  }
  void announceSpendPreferenceChange(userId);
  return { ok: true, driveId: input.driveId, enabled: input.enabled };
}

// ---------------------------------------------------------------------------
// Per-conversation source (SPEND-2, SPEND-3)
// ---------------------------------------------------------------------------

export interface ConversationSpendRead {
  ok: true;
  conversationId: string;
  driveId: string | null;
  /** The stored choice; always null for anyone but the conversation's owner, whose choice it is. */
  chosenWalletId: string | null;
  /** Whether this person may store a choice here: only the owner of the conversation can. */
  canChoose: boolean;
  /** What this person may pick here, by wallet. */
  options: SpendChoice[];
  /** What the next call would spend, as the gate would decide it now (the chip and strip). */
  resolved: CallSpendDecision;
}

/**
 * The caller's own conversation and the drive of its session (SPEND-7), resolved on the
 * server: a drive conversation's drive, a page conversation's page's drive, and for an API client
 * thread the drive of the agent's page it is opened and sent in on. A global
 * conversation has no drive of its own — the assistant spends in whatever drive the person is
 * in — so `globalDriveId` (the drive the person is choosing for) is used for it, and only as
 * the context the options are listed in: the options are opened by the permissions module, so
 * a drive the person cannot open offers nothing but their own credits, and the gate re-resolves
 * the stored wallet against the real session drive on every call.
 */
async function ownConversation(userId: string, conversationId: string, globalDriveId: string | null) {
  const row = await conversationRow(conversationId);
  return row && row.userId === userId ? withSessionDrive(row, globalDriveId) : null;
}

/**
 * The conversation as its owner, or as someone it is shared with, who sends in it from their own sources. The stored
 * choice is the owner's alone: the gate ignores it for anyone else (spend-resolution `chosenWalletOf`), and it is
 * never told to them.
 */
async function readableConversation(actor: AccessActor, conversationId: string, globalDriveId: string | null) {
  const row = await conversationRow(conversationId);
  if (!row) return null;
  if (row.userId === actor.userId) return { ...(await withSessionDrive(row, globalDriveId)), canChoose: true };
  if (!row.isActive) return null;
  if (!(await canAccessConversation(actor, row))) return sharedPageRefusal(actor, row);
  return { ...(await withSessionDrive(row, null)), chosenWalletId: null, canChoose: false };
}

/**
 * Why someone may not read a shared conversation, when the answer is a sign-in the page's org does not accept: the
 * code the client asks them to sign in again from, as the owner gets. Null, a plain 404, for anyone else: the code is
 * named only for a person who can otherwise open the page (explainSignInRefusal).
 */
async function sharedPageRefusal(
  actor: AccessActor,
  row: { isShared: boolean; type: string; contextId: string | null },
): Promise<WalletServiceError | null> {
  if (!row.isShared || row.type !== 'page' || !row.contextId) return null;
  const code = await explainSignInRefusal(actor, row.contextId);
  return code && signInRequired(code);
}

/** An API client thread reads as a conversation on its agent's page, where it is opened and sent in, and where the turn spends. */
async function conversationRow(conversationId: string) {
  const [row] = await db
    .select({
      id: conversations.id,
      userId: conversations.userId,
      isShared: conversations.isShared,
      isActive: conversations.isActive,
      chosenWalletId: conversations.chosenWalletId,
      type: conversations.type,
      contextId: conversations.contextId,
      agentPageId: conversations.agentPageId,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) return null;
  return row.type === 'client' && row.agentPageId ? { ...row, type: 'page', contextId: row.agentPageId } : row;
}

async function withSessionDrive(row: NonNullable<Awaited<ReturnType<typeof conversationRow>>>, globalDriveId: string | null) {
  const session = await conversationSession(row, async (pageId) => {
    const [page] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)).limit(1);
    return page?.driveId;
  });
  const ownDriveId = session.kind === 'drive' ? session.driveId : null;
  return { id: row.id, chosenWalletId: row.chosenWalletId, sessionDriveId: row.type === 'global' ? globalDriveId : ownDriveId };
}

async function conversationDriveRefusal(actor: AccessActor, driveId: string | null): Promise<WalletServiceError | null> {
  if (!driveId) return null;
  // Standing precedes the policy explanation: someone who cannot reach the
  // drive learns nothing about its sign-in policy. Page grantees retain their
  // own-credit options, even when they hold no drive-wallet membership.
  if (!(await holdsDriveAccess(actor.userId, driveId))) return notFound();
  const signIn = await checkActorDriveAuthentication(actor, driveId);
  if (signIn.allowed) return null;
  return signIn.code === 'automation_out_of_scope' ? notFound() : signInRequired(signIn.code);
}

/**
 * The conversation's source as the person will see it before sending (SPEND-2): the stored
 * choice, the options, and the gate's own decision for a zero-cost preview (nothing reserved,
 * no refusal logged). `globalDriveId` is read only for a global conversation (see
 * ownConversation).
 *
 * For a GLOBAL conversation the preview is only as good as the drive the client names: the
 * turn itself spends in the drive the server resolved from its contextRef (none: personal
 * credits, SPEND-8). A client must therefore preview with the same drive its turns will carry
 * in their contextRef.
 *
 * Someone the conversation is shared with reads what THEIR next message would spend.
 */
export async function getConversationSpend(actor: AccessActor, conversationId: string, globalDriveId: string | null = null): Promise<ConversationSpendRead | WalletServiceError> {
  const userId = actor.userId;
  const conversation = await readableConversation(actor, conversationId, globalDriveId);
  if (!conversation) return notFound('Conversation not found');
  if ('ok' in conversation) return conversation;
  const { sessionDriveId, chosenWalletId, canChoose } = conversation;
  const refusal = await conversationDriveRefusal(actor, sessionDriveId);
  if (refusal) return refusal;
  const [user] = await db.select({ tier: users.subscriptionTier }).from(users).where(eq(users.id, userId)).limit(1);
  const options = await listSpendChoices(userId, sessionDriveId);
  const consumerTier = toPersonalSubscriptionTier(user?.tier);
  const resolved = await resolveCallSpend({
    userId,
    consumerTier,
    target: conversationSpend(sessionDriveId, conversationId),
    reservationCents: 0,
    recordRefusal: false,
    // The preview the gate would decide: a claimed agent's own credits are its owner's (ADR 0008 D8).
    ownCredits: await resolveOwnCreditsPayer({ userId, tier: consumerTier }),
  });
  return { ok: true, conversationId, driveId: sessionDriveId, chosenWalletId, canChoose, options, resolved };
}

export interface DriveSpendRead {
  ok: true;
  driveId: string;
  /** What this person may pick in the drive, by wallet. */
  options: SpendChoice[];
  /** What a NEW conversation here would spend, as the gate would decide it now. */
  resolved: CallSpendDecision;
}

/**
 * The drive's source as the header chip shows it while the person is inside the drive with no
 * conversation in view (SPEND-2: "in the header chip while inside a drive"): the options and what
 * a new conversation's first call would preselect (the drive's default, then the person's), from
 * the same resolver the gate uses — a zero-cost preview, nothing reserved, no refusal logged,
 * nothing pinned. A drive the person cannot open is 404, so its existence is not revealed.
 */
export async function getDriveSpend(actor: AccessActor, driveId: string): Promise<DriveSpendRead | WalletServiceError> {
  const userId = actor.userId;
  if (!(await getUserDriveAccess(actor, driveId))) return notFound();
  const [user] = await db.select({ tier: users.subscriptionTier }).from(users).where(eq(users.id, userId)).limit(1);
  const options = await listSpendChoices(userId, driveId);
  const consumerTier = toPersonalSubscriptionTier(user?.tier);
  const resolved = await resolveCallSpend({
    userId,
    consumerTier,
    target: driveSpend(driveId),
    reservationCents: 0,
    recordRefusal: false,
    // The preview the gate would decide: a claimed agent's own credits are its owner's (ADR 0008 D8).
    ownCredits: await resolveOwnCreditsPayer({ userId, tier: consumerTier }),
  });
  return { ok: true, driveId, options, resolved };
}

/**
 * Choose (or clear, with null) the wallet a conversation spends from (SPEND-3). The person's
 * explicit switch, and the only writer that may REPLACE conversations.chosenWalletId: the gate
 * only fills it once, while empty, with the source the first call preselected. The wallet must
 * be one of this person's options in the conversation's drive now; the gate re-resolves it on
 * every call anyway, and refuses it if it stops being one.
 */
export async function setConversationSpend(
  actor: AccessActor,
  conversationId: string,
  walletId: string | null,
  credential: WalletCredential,
  globalDriveId: string | null = null,
): Promise<ConversationSpendRead | WalletServiceError> {
  const refused = refuseCredential(credential, 'set_conversation_source');
  if (refused) return refused;
  const userId = actor.userId;
  const conversation = await ownConversation(userId, conversationId, globalDriveId);
  if (!conversation) return notFound('Conversation not found');
  const refusal = await conversationDriveRefusal(actor, conversation.sessionDriveId);
  if (refusal) return refusal;
  if (walletId !== null) {
    const options = await listSpendChoices(userId, conversation.sessionDriveId);
    if (!options.some((o) => o.walletId === walletId)) {
      return { ok: false, status: 400, code: 'wallet_not_available', message: 'That wallet is not one you can spend from in this conversation' };
    }
  }
  await db
    .update(conversations)
    .set({ chosenWalletId: walletId })
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)));
  // JOURNEYS-3: the person's other windows refetch this conversation's preview.
  void announceSpendPreferenceChange(userId);
  return getConversationSpend(actor, conversationId, globalDriveId);
}
