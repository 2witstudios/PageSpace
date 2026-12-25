/**
 * Imago agent provisioning.
 *
 * Puts the registry's agent (`builtin-agents.ts` — one, `imago`, since owner
 * decision 2026-10-06) at the root of the user's Home drive as an ordinary
 * AI_CHAT page, and records which page is which key in
 * `user_builtin_agents`. Safe to call on every sign-in: a key whose page is
 * alive is left alone; a key whose page was deleted (the pointer cascaded
 * away) or trashed gets a fresh page and its pointer repointed. A trashed page's
 * chats come along to the fresh one (`carryImagoChats`). A live page that is
 * outside Home is brought back to it (`bringHome`) when its owner may edit it
 * there, and otherwise left behind and replaced like a trashed one.
 *
 * Every call also brings an existing user up to the current model, idempotently
 * (IMG-10.10): the live Imago page acts with the user's reach
 * (`userScopedAccess`), the retired Planner and Researcher pages are trashed
 * with their pointers dropped, and the drive grants the earlier model made for
 * any of the user's Imago pages are removed (`removeImagoDriveGrants`).
 *
 * Pages are created with the same invariants as the page service's
 * `createPage` (apps/web `pageService.createPage`): revision 0 with a state
 * hash, `createdBy`, the user's provider/model pair (else the product
 * default), the agent's MEMBER membership in its own drive (the native
 * membership every agent page has) and a `create` activity entry. That service lives in apps/web and opens its own transaction, so it
 * cannot run inside the provisioning transaction that holds the user-row lock;
 * this module mirrors its insert path instead. Page content is the AI_CHAT
 * default (no messages), so no page version is written, as with the other
 * provisioned pages (memory pages, starter skills, drive seeding).
 *
 * Activity entries are returned, not written: the activity hash chain has one
 * global advisory lock held until commit, so the caller writes them with
 * `writeImagoAgentActivity` as its transaction's last step. Written here, the
 * lock would cover the rest of the caller's work and serialise every
 * concurrent first sign-in behind it (and every other activity write).
 *
 * Race safety: the `FOR UPDATE` on the user row (the same row
 * `provisionHomeDriveIfNeeded`, `installStarterSkills` and
 * `provisionMemoryPages` lock) serialises concurrent provisioners; the unique
 * (userId, key) index is the backstop.
 */

import { db } from '@pagespace/db/db';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { integrationToolGrants } from '@pagespace/db/schema/integrations';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { pendingPageInvites } from '@pagespace/db/schema/pending-page-invites';
import { pageShareLinks } from '@pagespace/db/schema/share-links';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { createId } from '@paralleldrive/cuid2';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '../ai/model-defaults';
import { detectPageContentFormat } from '../content/page-content-format';
import { getDefaultContent } from '../content/page-types.config';
import { createChangeGroupId } from '../monitoring/change-group';
import {
  getActorInfo,
  logActivityWithTx,
  type ActivityLogInput,
  type DeferredWorkflowTrigger,
} from '../monitoring/activity-logger';
import { automationActor, inDrives } from '../permissions/access-actor';
import { checkDriveMayLoosen } from '../permissions/org-lapse-guard';
import { getUserAccessLevel } from '../permissions/permissions';
import { computePageStateHash } from '../services/page-version-service';
import { hashWithPrefix } from '../utils/hash-utils';
import { PageType } from '../utils/enums';
import { retryOnDeadlock } from '../utils/pg-errors';
import {
  BUILTIN_AGENTS,
  DREAMS_FOLDER_TITLE,
  MEMORY_PAGE_TITLE,
  RETIRED_BUILTIN_AGENT_KEYS,
  builtinAgentToolsAddedSince,
  builtinAgentToolsVersion,
  type BuiltinAgentDefinition,
  type BuiltinAgentKey,
} from './builtin-agents';
import { carryImagoChats } from './imago-page-care';
import { lockImagoUser, removeImagoDriveGrants } from './imago-reach';

export const IMAGO_FOLDER_TITLE = 'Imago';

type DatabaseType = typeof db;
/** An OPEN transaction: the user-row lock only serialises while one is held. */
type TransactionType = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ProvisionImagoAgentsResult {
  homeDriveId: string;
  /** Live agent pages this call put at the root of Home: out of their provisioned folder, a retired page or another drive. */
  movedToRootPageIds: string[];
  /** Live page id per key after provisioning. */
  agents: Record<BuiltinAgentKey, string>;
  /** Keys whose page this call created (empty when everything was already there). */
  created: BuiltinAgentKey[];
  /** The pages the created ones replace, trashed or left behind in another drive (their pointers were repointed). */
  replacedPageIds: string[];
  /** Chats this call brought from replaced Imago pages to the live one. */
  carriedChats: number;
  /** Retired agents' pages (Planner, Researcher) this call trashed; their pointers are gone. */
  retiredPageIds: string[];
  /** Live agent pages this call switched to the user's reach (`userScopedAccess`). */
  reconciledPageIds: string[];
  /** Drive grants of the user's Imago pages this call removed. */
  removedGrants: number;
  /** Live agent pages whose stored tool allowlist this call brought to the registry's tool version (SLP-3.6). */
  toolsReconciledPageIds: string[];
}

export interface ProvisionImagoAgentsInTransactionResult extends ProvisionImagoAgentsResult {
  /**
   * The created pages' `create` activity, not yet written. Write it with
   * `writeImagoAgentActivity` as the transaction's last step.
   */
  pendingActivity: ActivityLogInput[];
}

/** Whether the owner may edit their Imago page in the drive outside Home where it was when this was asked. */
export interface ImagoPageOutsideHome {
  readonly pageId: string;
  readonly driveId: string;
  readonly ownerMayEdit: boolean;
}

/**
 * The user's live Imago page outside their Home, if it is there, and whether they may edit it now: what moving a page
 * takes. Asked before provisioning's transaction, because the permission check reads on its own connection. A check
 * that fails throws, so it is never taken for "may not".
 */
async function findImagoPageOutsideHome(userId: string, client: DatabaseType): Promise<ImagoPageOutsideHome | null> {
  const [page] = await client
    .select({ pageId: pages.id, driveId: pages.driveId })
    .from(userBuiltinAgents)
    .innerJoin(pages, and(eq(pages.id, userBuiltinAgents.pageId), eq(pages.isTrashed, false)))
    .innerJoin(drives, and(eq(drives.ownerId, userBuiltinAgents.userId), eq(drives.kind, 'HOME'), ne(drives.id, pages.driveId)))
    .where(and(eq(userBuiltinAgents.userId, userId), eq(userBuiltinAgents.key, 'imago')))
    .limit(1);
  if (!page) return null;
  const owner = automationActor(userId, 'imago-provisioning', inDrives(page.driveId));
  const access = await getUserAccessLevel(owner, page.pageId, { throwOnError: true });
  return { ...page, ownerMayEdit: access?.canEdit ?? false };
}

/**
 * Provision the Imago agents in the user's existing Home drive, in its own
 * transaction. Throws when the user has no Home drive: provisioning the drive
 * is `provisionHomeDriveIfNeeded`'s job, which calls this after its own
 * transaction commits, so Home never depends on the agents.
 *
 * A running chat turn locks its chat and then the user row, this the user row
 * and then the chats, so Postgres may stop one of them: run again once.
 */
export async function provisionImagoAgents(
  userId: string,
  client: DatabaseType = db,
): Promise<ProvisionImagoAgentsResult> {
  const outsideHome = await findImagoPageOutsideHome(userId, client);
  const { deferredTriggers, ...result } = await retryOnDeadlock(() => client.transaction(async (tx: TransactionType) => {
    await lockImagoUser(tx, userId);
    const [home] = await tx
      .select({ id: drives.id })
      .from(drives)
      .where(and(eq(drives.ownerId, userId), eq(drives.kind, 'HOME')))
      .limit(1);
    if (!home) throw new Error(`Cannot provision Imago agents: user ${userId} has no Home drive`);
    const { pendingActivity, ...provisioned } = await provisionImagoAgentsInTransaction(tx, userId, home.id, outsideHome);
    return { ...provisioned, deferredTriggers: await writeImagoAgentActivity(tx, pendingActivity) };
  }), 2);
  for (const trigger of deferredTriggers) trigger();
  return result;
}

/**
 * Provision the Imago agents inside a caller's transaction
 * (`provisionImagoAgents`, the backfill). Takes the user-row lock itself, so it is correct
 * even when the caller has not; re-taking a lock the transaction holds is free.
 * A page outside Home stays as it is unless `outsideHome` tells what its owner
 * may do there.
 */
export async function provisionImagoAgentsInTransaction(
  tx: TransactionType,
  userId: string,
  homeDriveId: string,
  outsideHome: ImagoPageOutsideHome | null = null,
): Promise<ProvisionImagoAgentsInTransactionResult> {
  await lockImagoUser(tx, userId);

  const allPointers = await tx
    .select({ key: userBuiltinAgents.key, pageId: userBuiltinAgents.pageId, toolsVersion: userBuiltinAgents.toolsVersion })
    .from(userBuiltinAgents)
    .where(eq(userBuiltinAgents.userId, userId));
  const retiredKeys: readonly string[] = RETIRED_BUILTIN_AGENT_KEYS;
  const retiredPointers = allPointers.filter((pointer) => retiredKeys.includes(pointer.key));
  const pointers = allPointers.filter((pointer) => !retiredKeys.includes(pointer.key));

  const pointerIds = pointers.map((pointer) => pointer.pageId);
  const livePages = pointerIds.length === 0
    ? []
    : await tx
      .select({ id: pages.id })
      .from(pages)
      .where(and(inArray(pages.id, pointerIds), eq(pages.isTrashed, false)));
  const liveIds = new Set(livePages.map((page) => page.id));

  const agents: Partial<Record<BuiltinAgentKey, string>> = {};
  const missing: BuiltinAgentDefinition[] = [];
  const replacedPageIds: string[] = [];
  for (const definition of BUILTIN_AGENTS) {
    const pointer = pointers.find((candidate) => candidate.key === definition.key);
    if (pointer && liveIds.has(pointer.pageId)) agents[definition.key] = pointer.pageId;
    else {
      missing.push(definition);
      // A pointer still here means its page is trashed, not gone (deleting the
      // page cascades the pointer away).
      if (pointer) replacedPageIds.push(pointer.pageId);
    }
  }

  const creator = new PageCreator(tx, userId, homeDriveId);
  const movedToRootPageIds: string[] = [];
  let leftBehindId: string | undefined;
  if (agents.imago) {
    const outcome = await creator.bringHome(agents.imago, outsideHome);
    if (outcome === 'left') {
      leftBehindId = agents.imago;
      delete agents.imago;
      missing.push(...BUILTIN_AGENTS.filter((definition) => definition.key === 'imago'));
      replacedPageIds.push(leftBehindId);
    } else if (outcome === 'moved' || await creator.moveOutOfProvisionedFolder(agents.imago)) {
      movedToRootPageIds.push(agents.imago);
    }
  }

  // Bring the live agents to the registry's reach: an agent provisioned before
  // IMG-10.10 still acts through drive memberships.
  const reconciledPageIds: string[] = [];
  for (const definition of BUILTIN_AGENTS) {
    const pageId = agents[definition.key];
    if (pageId && await creator.setUserScopedAccess(pageId, definition.userScopedAccess)) {
      reconciledPageIds.push(pageId);
    }
  }

  // Bring each live agent's stored tool allowlist to the registry's tool version (SLP-3.6), once per version.
  const toolsReconciledPageIds: string[] = [];
  for (const definition of BUILTIN_AGENTS) {
    const pageId = agents[definition.key];
    const pointer = pointers.find((candidate) => candidate.key === definition.key);
    if (!pageId || !pointer) continue;
    if (await reconcileAgentTools(tx, userId, creator, definition, pageId, pointer.toolsVersion)) {
      toolsReconciledPageIds.push(pageId);
    }
  }

  // The retired agents: trash what is still live (with everything under it,
  // but never the live Imago page and what is under that) and drop the
  // pointers, so nothing reads them as built-in agents again.
  const retiredPageIds: string[] = [];
  for (const pointer of retiredPointers) retiredPageIds.push(...await creator.trashSubtree(pointer.pageId, agents.imago ?? leftBehindId));
  if (agents.imago && await creator.moveOutOfTrashed(agents.imago, retiredPageIds)) movedToRootPageIds.push(agents.imago);
  if (retiredPointers.length > 0) {
    await tx
      .delete(userBuiltinAgents)
      .where(and(
        eq(userBuiltinAgents.userId, userId),
        inArray(userBuiltinAgents.key, retiredPointers.map((pointer) => pointer.key)),
      ));
  }
  for (const definition of missing) {
    const pageId = await creator.create(definition);
    const now = new Date();
    await tx
      .insert(userBuiltinAgents)
      // A new page carries the registry's full allowlist, so it is already at the latest tool version.
      .values({ userId, key: definition.key, pageId, toolsVersion: builtinAgentToolsVersion(definition), createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [userBuiltinAgents.userId, userBuiltinAgents.key],
        set: { pageId, toolsVersion: builtinAgentToolsVersion(definition), updatedAt: now },
      });
    agents[definition.key] = pageId;
  }
  const carriedChats = agents.imago ? await carryImagoChats(tx, userId, agents.imago, replacedPageIds) : 0;

  // Imago acts with the user's reach, so a drive grant is moot — and one left
  // on a page no pointer names (replaced or retired) is a way into a drive.
  const removedGrants = await removeImagoDriveGrants(tx, [
    ...allPointers.map((pointer) => pointer.pageId),
    ...Object.values(agents),
  ]);

  return {
    homeDriveId,
    movedToRootPageIds,
    agents: agents as Record<BuiltinAgentKey, string>,
    created: missing.map((definition) => definition.key),
    replacedPageIds,
    carriedChats,
    retiredPageIds,
    reconciledPageIds,
    removedGrants,
    toolsReconciledPageIds,
    pendingActivity: creator.pendingActivity,
  };
}

/**
 * Append the tools `definition` added after `fromVersion` to the page's stored `enabledTools`, and record the
 * registry's tool version on the pointer (SLP-3.6). Additive only: the owner's tools and their order are kept, a tool
 * already there is not repeated, and an unrestricted page (`enabledTools` null) needs nothing. Because the version is
 * recorded, the tools are added once: one the owner removes later is not added back. Returns whether the allowlist
 * changed.
 */
async function reconcileAgentTools(
  tx: TransactionType,
  userId: string,
  creator: PageCreator,
  definition: BuiltinAgentDefinition,
  pageId: string,
  fromVersion: number,
): Promise<boolean> {
  const latest = builtinAgentToolsVersion(definition);
  if (fromVersion >= latest) return false;
  const changed = await creator.addTools(pageId, builtinAgentToolsAddedSince(definition, fromVersion));
  await tx
    .update(userBuiltinAgents)
    .set({ toolsVersion: latest, updatedAt: new Date() })
    .where(and(eq(userBuiltinAgents.userId, userId), eq(userBuiltinAgents.key, definition.key)));
  return changed;
}

export interface ReconcileImagoAgentToolsResult {
  /** Pages whose allowlist gained tools. */
  pageIds: string[];
  /** Pointers stamped with the registry's tool version (including pages that needed no new tool). */
  stamped: number;
}

/**
 * Only the tool reconcile, in its own transaction under the user-row lock, for the backfill
 * (`scripts/backfill-imago-dreams.ts`): sign-in runs the same step inside `provisionImagoAgentsInTransaction`.
 * Never creates, trashes or regrants anything.
 */
export async function reconcileImagoAgentTools(
  userId: string,
  client: DatabaseType = db,
): Promise<ReconcileImagoAgentToolsResult> {
  const { deferredTriggers, ...result } = await client.transaction(async (tx: TransactionType) => {
    await lockImagoUser(tx, userId);
    const pointers = await tx
      .select({ key: userBuiltinAgents.key, pageId: userBuiltinAgents.pageId, toolsVersion: userBuiltinAgents.toolsVersion, driveId: pages.driveId })
      .from(userBuiltinAgents)
      .innerJoin(pages, and(eq(pages.id, userBuiltinAgents.pageId), eq(pages.isTrashed, false)))
      .where(eq(userBuiltinAgents.userId, userId));
    const pageIds: string[] = [];
    let stamped = 0;
    let creator: PageCreator | null = null;
    for (const pointer of pointers) {
      const definition = BUILTIN_AGENTS.find((candidate) => candidate.key === pointer.key);
      if (!definition || pointer.toolsVersion >= builtinAgentToolsVersion(definition)) continue;
      creator ??= new PageCreator(tx, userId, pointer.driveId);
      if (await reconcileAgentTools(tx, userId, creator, definition, pointer.pageId, pointer.toolsVersion)) pageIds.push(pointer.pageId);
      stamped++;
    }
    return { pageIds, stamped, deferredTriggers: creator ? await writeImagoAgentActivity(tx, creator.pendingActivity) : [] };
  });
  for (const trigger of deferredTriggers) trigger();
  return result;
}

/**
 * Write provisioning's pending activity inside `tx`. This takes the global
 * activity-chain lock until commit, so call it as the transaction's last step.
 * Returns the workflow triggers to fire once the transaction has committed.
 */
export async function writeImagoAgentActivity(
  tx: TransactionType,
  pendingActivity: ActivityLogInput[],
): Promise<DeferredWorkflowTrigger[]> {
  const triggers: DeferredWorkflowTrigger[] = [];
  for (const input of pendingActivity) {
    const trigger = await logActivityWithTx(input, tx);
    if (trigger) triggers.push(trigger);
  }
  return triggers;
}

/**
 * Inserts pages the way the page service's `createPage` does, inside `tx`,
 * collecting their activity in `pendingActivity` for the caller to write last.
 */
class PageCreator {
  readonly pendingActivity: ActivityLogInput[] = [];
  private actor: Promise<{ actorEmail: string; actorDisplayName?: string }> | null = null;
  private model: Promise<{ aiProvider: string; aiModel: string }> | null = null;
  private readonly changeGroupId = createChangeGroupId();

  constructor(
    private readonly tx: TransactionType,
    private readonly userId: string,
    private readonly driveId: string,
  ) {}

  private async nextRootPosition(): Promise<number> {
    const [last] = await this.tx
      .select({ position: pages.position })
      .from(pages)
      .where(and(eq(pages.driveId, this.driveId), isNull(pages.parentId)))
      .orderBy(desc(pages.position))
      .limit(1);
    return (last?.position ?? 0) + 1;
  }

  async create(agent: BuiltinAgentDefinition): Promise<string> {
    const { tx, userId, driveId } = this;
    const type = PageType.AI_CHAT;
    const position = await this.nextRootPosition();
    const content = getDefaultContent(type);
    const contentFormat = detectPageContentFormat(content);
    const contentRef = hashWithPrefix(contentFormat, content);
    const model = await this.resolveModel();
    const enabledTools = [...agent.enabledTools];

    const id = createId();
    const stateHash = computePageStateHash({
      title: agent.title,
      contentRef,
      parentId: null,
      position,
      isTrashed: false,
      type,
      driveId,
      ...model,
      systemPrompt: agent.systemPrompt,
      enabledTools,
      userScopedAccess: agent.userScopedAccess,
    });

    const now = new Date();
    await tx.insert(pages).values({
      id,
      title: agent.title,
      type,
      parentId: null,
      driveId,
      content,
      contentMode: 'html',
      position,
      isTrashed: false,
      revision: 0,
      stateHash,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
      ...model,
      systemPrompt: agent.systemPrompt,
      agentDefinition: agent.agentDefinition,
      enabledTools,
      includePageTree: agent.includePageTree,
      userScopedAccess: agent.userScopedAccess,
      dreamEnabled: agent.dreamEnabled,
    });

    await tx.insert(driveAgentMembers).values({
      driveId,
      agentPageId: id,
      role: 'MEMBER',
      addedBy: userId,
    });

    const actor = await this.resolveActor();
    this.pendingActivity.push({
      userId,
      actorEmail: actor.actorEmail,
      actorDisplayName: actor.actorDisplayName,
      operation: 'create',
      resourceType: 'page',
      resourceId: id,
      resourceTitle: agent.title,
      driveId,
      pageId: id,
      contentRef,
      contentSize: Buffer.byteLength(content, 'utf8'),
      contentFormat,
      streamId: id,
      streamSeq: 0,
      changeGroupId: this.changeGroupId,
      changeGroupType: 'system',
      stateHashAfter: stateHash,
    });

    return id;
  }

  /**
   * Bring a live agent page that sits in another drive to the root of Home,
   * with its own memory and dream journals (`moveOwnTree`). Everything else
   * under it belongs to that drive and the people there, so it moves up to
   * where the page was, trash included.
   *
   * `moved`: it is in Home. `left`: its owner may not edit it there, so it
   * stays with all that is under it, without the owner's reach or dreams, and
   * is to be replaced. `stays`: nothing to do, or nothing may leave the drive of a
   * lapsed org, or the owner's access was not asked for where the page is now;
   * the next run asks again.
   */
  async bringHome(pageId: string, outsideHome: ImagoPageOutsideHome | null): Promise<'moved' | 'left' | 'stays'> {
    const { tx, driveId, userId } = this;
    const [page] = await tx.select().from(pages)
      .where(and(eq(pages.id, pageId), ne(pages.driveId, driveId), eq(pages.isTrashed, false)))
      .for('update');
    if (!page || await checkDriveMayLoosen(tx, page.driveId, true)) return 'stays';
    if (outsideHome?.pageId !== page.id || outsideHome.driveId !== page.driveId) return 'stays';

    // A timed wakeup and a delivery name the agent's own drive, and would be deleted with the old one. A watch names the drive it watches.
    await tx.update(agentWakeups).set({ driveId })
      .where(and(eq(agentWakeups.agentPageId, page.id), eq(agentWakeups.userId, userId), eq(agentWakeups.kind, 'at')));
    await tx.update(agentMessageDeliveries).set({ driveId })
      .where(and(eq(agentMessageDeliveries.agentPageId, page.id), eq(agentMessageDeliveries.userId, userId)));

    if (!outsideHome.ownerMayEdit) {
      await this.mutate(page, 'update', { userScopedAccess: false, dreamEnabled: false });
      // Ignored while the page was the owner's Imago; on an ordinary agent they would start to work.
      await tx.delete(integrationToolGrants).where(eq(integrationToolGrants.agentId, page.id));
      return 'left';
    }

    const children = await this.lockedChildren([page.id], page.driveId);
    const live = children.filter((child) => !child.isTrashed);
    // A private memory page that is not the owner's was closed by somebody else, and stays with them.
    const titled = live.filter((child) => child.title === MEMORY_PAGE_TITLE);
    const ownTitled = await this.ownPageIds(titled);
    const memories = titled.filter((child) => !child.isPrivate || ownTitled.has(child.id));
    const own = [
      memories.find((child) => child.type === 'DOCUMENT') ?? memories[0],
      live.find((child) => child.title === DREAMS_FOLDER_TITLE && child.type === 'FOLDER'),
    ].filter((child) => child !== undefined);
    for (const child of children) {
      if (!own.includes(child)) await this.mutate(child, 'move', { parentId: page.parentId });
    }
    const movedIds = [page.id, ...await this.moveOwnTree(own, page.driveId, page.parentId)];
    await this.mutate(page, 'move', { driveId, parentId: null, position: await this.nextRootPosition(), defaultEnvId: null });

    // What let others in or tied these pages to the old drive does not come: Home is not shared.
    await tx.update(drives).set({ homePageId: null }).where(and(eq(drives.id, page.driveId), inArray(drives.homePageId, movedIds)));
    await tx.delete(pagePermissions).where(inArray(pagePermissions.pageId, movedIds));
    await tx.delete(pendingPageInvites).where(inArray(pendingPageInvites.pageId, movedIds));
    await tx.delete(pageShareLinks).where(inArray(pageShareLinks.pageId, movedIds));
    // Its membership of the old drive goes with the other grants (`removeImagoDriveGrants`).
    await tx.insert(driveAgentMembers).values({ driveId, agentPageId: page.id, role: 'MEMBER', addedBy: userId }).onConflictDoNothing();
    return 'moved';
  }

  /** The pages directly under `parentIds` in `driveId`, trash included, oldest first. */
  private lockedChildren(parentIds: string[], driveId: string) {
    return this.tx.select().from(pages)
      .where(and(inArray(pages.parentId, parentIds), eq(pages.driveId, driveId)))
      .orderBy(asc(pages.createdAt), asc(pages.id))
      .for('update');
  }

  /**
   * Take `roots` and what is under them, trash included, from `fromDriveId` to Home, each still under its own parent.
   * A page below them that is not the owner's (`ownPageIds`) stays in the old drive with what is under it, moved up to
   * `stayParentId`. Returns the ids that moved.
   */
  private async moveOwnTree(roots: (typeof pages.$inferSelect)[], fromDriveId: string, stayParentId: string | null): Promise<string[]> {
    const moved: string[] = [];
    let level = roots;
    while (level.length > 0) {
      const ids = level.map((page) => page.id);
      const below = await this.lockedChildren(ids, fromDriveId);
      for (const page of level) await this.mutate(page, 'move', { driveId: this.driveId, defaultEnvId: null });
      moved.push(...ids);
      level = [];
      const own = await this.ownPageIds(below);
      for (const page of below) {
        if (own.has(page.id)) level.push(page);
        else await this.mutate(page, 'move', { parentId: stayParentId });
      }
    }
    return moved;
  }

  /**
   * Which of `candidates` are the owner's. A dream runs as the owner of the drive its agent is in, who may be somebody
   * else, so a page dreams wrote belongs to the person whose dreams they were, whoever created it; if they were not
   * all one person's, it is not the owner's. Any other page belongs to its creator.
   */
  private async ownPageIds(candidates: (typeof pages.$inferSelect)[]): Promise<Set<string>> {
    const ids = candidates.map((page) => page.id);
    if (ids.length === 0) return new Set();
    const dreams = await this.tx
      .select({ userId: agentDreams.userId, journalPageId: agentDreams.journalPageId, memoryPageId: agentDreams.memoryPageId })
      .from(agentDreams)
      .where(or(inArray(agentDreams.journalPageId, ids), inArray(agentDreams.memoryPageId, ids)));
    return new Set(candidates.filter((page) => {
      const wrote = dreams.filter((dream) => dream.journalPageId === page.id || dream.memoryPageId === page.id);
      return wrote.length > 0 ? wrote.every((dream) => dream.userId === this.userId) : page.createdBy === this.userId;
    }).map((page) => page.id));
  }

  /** Put a live page at the root when the page it was in is one of `trashedIds`. Returns whether it moved. */
  async moveOutOfTrashed(pageId: string, trashedIds: readonly string[]): Promise<boolean> {
    const [page] = await this.tx.select().from(pages).where(eq(pages.id, pageId)).limit(1);
    if (!page?.parentId || !trashedIds.includes(page.parentId)) return false;
    await this.mutate(page, 'move', { parentId: null, position: await this.nextRootPosition() });
    return true;
  }

  async moveOutOfProvisionedFolder(pageId: string): Promise<boolean> {
    const { tx, driveId, userId } = this;
    const [page] = await tx.select().from(pages)
      .where(and(
        eq(pages.id, pageId), eq(pages.driveId, driveId),
        eq(pages.isTrashed, false), isNotNull(pages.parentId),
      ))
      .for('update');
    if (!page?.parentId) return false;

    // The old provisioner recorded the folder and agent creates in the same
    // system change group. A title match alone could move a user's own page.
    const [folder] = await tx.select({ id: pages.id }).from(pages).where(and(
      eq(pages.id, page.parentId), eq(pages.driveId, driveId), eq(pages.title, IMAGO_FOLDER_TITLE),
      eq(pages.type, 'FOLDER'), isNull(pages.parentId), eq(pages.isTrashed, false),
    ));
    if (!folder) return false;

    const history = await tx.select({
      pageId: activityLogs.pageId,
      operation: activityLogs.operation,
      changeGroupId: activityLogs.changeGroupId,
      userId: activityLogs.userId,
      updatedFields: activityLogs.updatedFields,
    }).from(activityLogs).where(and(
      inArray(activityLogs.pageId, [page.id, folder.id]),
      sql`(${activityLogs.operation} = 'move'
        OR ${activityLogs.updatedFields} ? 'parentId'
        OR (${activityLogs.operation} = 'create' AND ${activityLogs.changeGroupType} = 'system'))`,
    ));
    if (history.some((event) => event.operation === 'move' || event.updatedFields?.includes('parentId'))) return false;
    const creation = history.find((event) => event.pageId === page.id && event.userId === userId);
    if (!creation?.changeGroupId || !history.some((event) =>
      event.pageId === folder.id && event.userId === userId && event.changeGroupId === creation.changeGroupId,
    )) return false;

    await this.mutate(page, 'move', { parentId: null, position: await this.nextRootPosition() });
    return true;
  }

  /**
   * Append `tools` the page's stored `enabledTools` lacks, the way the page service's mutation path does. Returns
   * whether the page changed: not for an unrestricted page (null) or one that already has them all.
   */
  async addTools(pageId: string, tools: readonly string[]): Promise<boolean> {
    const [page] = await this.tx.select().from(pages).where(eq(pages.id, pageId)).limit(1);
    if (!page || !Array.isArray(page.enabledTools)) return false;
    const current = page.enabledTools.filter((tool): tool is string => typeof tool === 'string');
    const missing = tools.filter((tool) => !current.includes(tool));
    if (missing.length === 0) return false;
    await this.mutate(page, 'update', { enabledTools: [...current, ...missing] });
    return true;
  }

  /**
   * Set `userScopedAccess` on a live agent page, the way the page service's
   * mutation path does (revision + 1, state hash, an `update` activity entry).
   * Returns whether the page changed.
   */
  async setUserScopedAccess(pageId: string, userScopedAccess: boolean): Promise<boolean> {
    const [page] = await this.tx.select().from(pages).where(eq(pages.id, pageId)).limit(1);
    if (!page || page.userScopedAccess === userScopedAccess) return false;
    await this.mutate(page, 'update', { userScopedAccess });
    return true;
  }

  /**
   * Trash `rootId` and every live page under it, deepest first, the way the
   * page service's trash does per page. Returns the ids trashed (none when the
   * root is already trashed or gone). `keepId` stays, with what is under it.
   */
  async trashSubtree(rootId: string, keepId: string | undefined): Promise<string[]> {
    const { rows } = await this.tx.execute<{ id: string; depth: number }>(sql`
      WITH RECURSIVE subtree AS (
        SELECT ${pages.id} AS id, 0 AS depth FROM ${pages}
        WHERE ${pages.id} = ${rootId} AND ${pages.isTrashed} = false
        UNION ALL
        SELECT child."id", subtree.depth + 1 FROM "pages" child
        INNER JOIN subtree ON child."parentId" = subtree.id
        WHERE child."isTrashed" = false AND subtree.depth < 64
          AND child."id" IS DISTINCT FROM ${keepId ?? null}
      )
      SELECT id, depth FROM subtree ORDER BY depth DESC`);
    const trashed: string[] = [];
    for (const { id } of rows) {
      const [page] = await this.tx.select().from(pages).where(eq(pages.id, id)).limit(1);
      if (!page) continue;
      await this.mutate(page, 'trash', { isTrashed: true, trashedAt: new Date() });
      trashed.push(id);
    }
    return trashed;
  }

  private async mutate(
    page: typeof pages.$inferSelect,
    operation: 'update' | 'trash' | 'move',
    updates: Partial<Pick<typeof pages.$inferSelect, 'userScopedAccess' | 'dreamEnabled' | 'isTrashed' | 'trashedAt' | 'enabledTools' | 'parentId' | 'position' | 'driveId' | 'defaultEnvId'>>,
  ): Promise<void> {
    const content = page.content ?? '';
    const contentFormat = detectPageContentFormat(content);
    const contentRef = hashWithPrefix(contentFormat, content);
    const stateOf = (row: typeof pages.$inferSelect) => computePageStateHash({
      title: row.title,
      contentRef,
      parentId: row.parentId,
      position: row.position,
      isTrashed: row.isTrashed,
      type: row.type,
      driveId: row.driveId,
      aiProvider: row.aiProvider,
      aiModel: row.aiModel,
      systemPrompt: row.systemPrompt,
      enabledTools: row.enabledTools,
      isPaginated: row.isPaginated,
      includeDrivePrompt: row.includeDrivePrompt,
      agentDefinition: row.agentDefinition,
      visibleToGlobalAssistant: row.visibleToGlobalAssistant,
      includePageTree: row.includePageTree,
      pageTreeScope: row.pageTreeScope,
      toolExposureMode: row.toolExposureMode,
      userScopedAccess: row.userScopedAccess,
    });
    const stateHashBefore = stateOf(page);
    const stateHashAfter = stateOf({ ...page, ...updates });
    const revision = page.revision + 1;
    await this.tx
      .update(pages)
      .set({ ...updates, revision, stateHash: stateHashAfter, updatedAt: new Date() })
      .where(eq(pages.id, page.id));

    const fields = Object.keys(updates) as (keyof typeof updates)[];
    const actor = await this.resolveActor();
    this.pendingActivity.push({
      userId: this.userId,
      actorEmail: actor.actorEmail,
      actorDisplayName: actor.actorDisplayName,
      operation,
      resourceType: 'page',
      resourceId: page.id,
      resourceTitle: page.title,
      driveId: updates.driveId ?? page.driveId,
      pageId: page.id,
      updatedFields: fields,
      previousValues: Object.fromEntries(fields.map((field) => [field, page[field]])),
      newValues: Object.fromEntries(fields.map((field) => [field, updates[field]])),
      streamId: page.id,
      streamSeq: revision,
      changeGroupId: this.changeGroupId,
      changeGroupType: 'system',
      stateHashBefore,
      stateHashAfter,
    });
  }

  private resolveActor() {
    // Through the transaction, never the global pool: this runs while the
    // transaction holds a connection and the user-row lock (see getActorInfo).
    this.actor ??= getActorInfo(this.userId, this.tx);
    return this.actor;
  }

  /** The user's provider+model as one pair, else the product default — never a mix. */
  private resolveModel() {
    this.model ??= this.tx
      .select({ provider: users.currentAiProvider, model: users.currentAiModel })
      .from(users)
      .where(eq(users.id, this.userId))
      .limit(1)
      .then(([user]) => (user?.provider && user.model
        ? { aiProvider: user.provider, aiModel: user.model }
        : { aiProvider: DEFAULT_AI_PROVIDER, aiModel: DEFAULT_AI_MODEL }));
    return this.model;
  }
}
