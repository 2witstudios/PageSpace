/**
 * page-cross-drive-move-service — the ONE implementation of "move pages (and their
 * subtrees) into another drive".
 *
 * Extracted from POST /api/pages/bulk-move so the REST route and the AI `move_page`
 * tool share the same validation order, the same transaction, the same descendant
 * cascade, the same home-page invariant and the same activity trail. Before this
 * seam existed the tool simply could not move across drives, and any second
 * implementation would have had to re-derive a dozen ordering decisions.
 *
 * Principal-agnostic via an INJECTED authorizer rather than a pure core plus two
 * wrappers: the three authorization questions are interleaved with reads the
 * service must do anyway (you cannot ask "may you administer the destination"
 * before confirming it exists, nor "may you edit each source page" before loading
 * the rows whose `title` the 403 message embeds). Three closures at the call site
 * is the smallest interface that keeps ordering, short-circuiting and error copy
 * in one place.
 *
 * Side effects the two callers present differently — websocket broadcast and
 * `syncPublishedHomeRoot` — are NOT fired here. They are driven by the caller off
 * the returned `affectedDriveIds` / `clearedHomePageDriveIds`.
 *
 * Unpublishing IS done here, after the commit: a published page that leaves its
 * drive is taken off that drive's site (artifact, root mirror, custom-domain
 * copies, `published_pages` row). Left alone, the row would keep pointing at the
 * old drive and the page would stay served there as a frozen copy that the new
 * drive can neither update nor (if it is a Home drive) ever publish again. The
 * author republishes from the new drive if they want it on the web there.
 */

import { db } from '@pagespace/db/db';
import { and, eq, ne, inArray, desc, isNull } from '@pagespace/db/operators';
import { PageType } from '@pagespace/lib/utils/enums';
import { pages, drives } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { unpublishPage } from '@/lib/canvas/unpublish-page';
import { regeneratePublishedSiteFiles } from '@/lib/canvas/publish-page';
import { audit } from '@pagespace/lib/audit/audit-log';
import { validatePageMove } from '@pagespace/lib/pages/circular-reference-guard';
import { IMAGO_PAGE_MOVE_ERROR, wouldTakeImagoOutOfHome } from '@pagespace/lib/agents/imago-page-care';
import {
  findProtectedMemoryPages,
  MEMORY_PAGE_MOVE_ERROR,
} from '@pagespace/lib/memory/memory-pages';
import { getActorInfo, logPageActivity, logPermissionActivity } from '@pagespace/lib/monitoring/activity-logger';
import { createChangeGroupId } from '@pagespace/lib/monitoring/change-group';
import { syncTaskItemOnMove, scrubDriveScopedTaskAssociations } from '@/services/api/task-sync-service';
import { holdOrgGuestsUnderPolicy, kickSuspendedGuests, type GuestHoldItem } from '@pagespace/lib/permissions/guest-holds';
import { switchOffWorkflowsLeftBy, type LeftWorkflow } from '@pagespace/lib/agents/agent-workflows';
import { agentsCanBeAddedTo, lockAgentsAmong, moveAgentReach, type AgentPlace, type EndedReach } from '@pagespace/lib/agents/agent-drive-reach';
import { isEmptyAccess, liveAccess, removeOthersAccess, type OthersAccess } from '@pagespace/lib/permissions/others-access';
import { recheckDriveRooms } from '@pagespace/lib/realtime/recheck-client';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { waitBriefly } from '@/services/api/wait-briefly';
import { broadcastAgentGrantChanged } from '@/lib/websocket/socket-utils';
import type { MovedAgents } from '@/lib/pages/moved-agents-note';
import { OrgLapsedError, checkDriveMayLoosen, isOrgLapsedError } from '@pagespace/lib/permissions/org-lapse-guard';
import { OrgModelPolicyError } from './page-mutation-service';
import { getOrgPolicies } from '@pagespace/lib/organizations/policy-reader';
import { agentModelSaveDecision } from '@pagespace/lib/organizations/org-action-decisions';

/** Pages per POL-2 guest check: bounds each statement's bind list. */
const GUEST_PAGE_CHUNK = 500;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Depth ceiling for the descendant cascade — the number of descendant LEVELS
 * below the moved roots that will be rewritten. Chosen to match MAX_DEPTH in
 * circular-reference-guard, which bounds the ancestor walk the same way.
 *
 * The guard exists to stop a parentId cycle, not to reject deep trees: it fires
 * only when a level beyond the ceiling still has unvisited nodes, so a subtree
 * exactly MAX_SUBTREE_DEPTH levels deep migrates in full rather than being
 * rolled back after every one of its nodes was already written.
 */
export const MAX_SUBTREE_DEPTH = 100;

/**
 * The authorization questions a cross-drive move asks, in the order the
 * service asks them. Callers supply the primitives: the REST route closes over
 * `canPrincipalEditPage` / its drive owner-admin block, the AI tool over
 * `canActorEditPage` / `canActorManageDrive`. The service owns the ORDER, the
 * failure codes and the user-facing copy — that is the drift this seam prevents.
 */
export interface CrossDriveMoveAuthorizer {
  /** Deny-only MCP/app-token drive-scope ceiling. A no-op for unscoped callers. */
  isDriveInScope(driveId: string): boolean | Promise<boolean>;
  /** Owner/admin on the DESTINATION drive. Never asked about a source drive. */
  canAdministerDrive(driveId: string): Promise<boolean>;
  /** Edit access on ONE source page, asked in order. */
  canEditPage(pageId: string): Promise<boolean>;
  /**
   * Delete access on ONE source page that is a channel and leaves its drive: every member may edit an open channel,
   * so they can post in it, and that is not enough to take it elsewhere.
   */
  canDeletePage(pageId: string): Promise<boolean>;
  /**
   * The same two answers for all the pages below the moved ones at once, those in the trash included. A page it
   * leaves out may not be moved.
   */
  treePermissions(pageIds: string[]): Promise<ReadonlyMap<string, { canEdit: boolean; canDelete: boolean }>>;
}

export interface CrossDriveMoveActivity {
  isAiGenerated?: boolean;
  aiProvider?: string;
  aiModel?: string;
  aiConversationId?: string;
  changeGroupType?: 'user' | 'ai' | 'automation' | 'system';
  /** Merged into each activity row's metadata. */
  metadata?: Record<string, unknown>;
}

export interface CrossDriveMoveParams {
  pageIds: string[];
  targetDriveId: string;
  targetParentId: string | null;
  /** The human behind the action, agent or not — used for activity attribution. */
  userId: string;
  authorize: CrossDriveMoveAuthorizer;
  activity?: CrossDriveMoveActivity;
}

export type CrossDriveMoveFailureCode =
  | 'TARGET_DRIVE_NOT_FOUND'
  | 'TARGET_DRIVE_OUT_OF_SCOPE'
  | 'TARGET_DRIVE_FORBIDDEN'
  | 'TARGET_PARENT_NOT_FOUND'
  | 'SOURCE_PAGES_NOT_FOUND'
  | 'SOURCE_DRIVE_OUT_OF_SCOPE'
  | 'SOURCE_PAGE_FORBIDDEN'
  | 'DESCENDANT_FORBIDDEN'
  | 'CIRCULAR_REFERENCE'
  | 'MEMORY_PAGE_PROTECTED'
  | 'IMAGO_PAGE_PROTECTED'
  | 'SUBTREE_TOO_DEEP'
  // [D-OW-33] ruling P2-4: a page leaving a lapsed org's drive widens its audience (and writes read-only content).
  | 'ORG_LAPSED'
  // POL-8: an agent page among the moved pages stores a provider/model the target drive's org does not allow.
  | 'ORG_POLICY';

export interface MovedPageSummary {
  id: string;
  title: string | null;
  previousDriveId: string;
  previousParentId: string | null;
  position: number;
}

export type CrossDriveMoveResult =
  | {
      success: true;
      moved: MovedPageSummary[];
      /** How many DESCENDANT rows had their driveId rewritten. */
      descendantCount: number;
      /** Every drive needing a `moved` broadcast — the target plus all sources. */
      affectedDriveIds: string[];
      /** Drives whose homePageId was nulled; caller fires syncPublishedHomeRoot. */
      clearedHomePageDriveIds: string[];
      /**
       * Moved pages (roots or descendants) that were published under the drive
       * they left and have been unpublished from it.
       */
      unpublishedPageIds: string[];
      /** The pages went into a Home drive, and live grants, invites or share links of others were removed from them. */
      othersLostAccess: boolean;
      /** The agent pages that changed drive, trash included, and how many workflows of the drives they left were switched off. */
      movedAgents: MovedAgents;
    }
  | {
      success: false;
      code: CrossDriveMoveFailureCode;
      status: 400 | 402 | 403 | 404;
      message: string;
      /** Set on an ORG_POLICY refusal: the org policy key that refused (POL-8). */
      policy?: string;
    };

/** Internal signal: the cascade hit MAX_SUBTREE_DEPTH (almost certainly a parentId cycle). */
class PageSubtreeTooDeepError extends Error {}

/** Internal signal: the caller may not edit every page below the moved ones. The whole move rolls back. */
class DescendantForbiddenError extends Error {}

/** Internal signal: Imago is among the pages below the moved ones and would leave Home. The whole move rolls back. */
class ImagoLeavesHomeError extends Error {}

/**
 * The pages below a moved page change drive with it, trash included, so the caller needs edit on each, and delete on a
 * channel. Asked twice inside the transaction: before the first write, so a refused move locks no page, and again of
 * the pages it moved. The authorizer reads on another connection, which still sees them in their old drive, so a page
 * moved in, or one whose access changed, before this point counts.
 */
async function assertMayMoveDescendants(tx: Tx, authorize: CrossDriveMoveAuthorizer, pageIds: string[], targetDriveId: string): Promise<void> {
  if (pageIds.length === 0) return;
  const permissions = await authorize.treePermissions(pageIds);
  if (pageIds.some((id) => !permissions.get(id)?.canEdit)) throw new DescendantForbiddenError();
  const channels = await tx.select({ id: pages.id }).from(pages).where(and(inArray(pages.id, pageIds), eq(pages.type, PageType.CHANNEL)));
  if (channels.some(({ id }) => !permissions.get(id)?.canDelete)) throw new DescendantForbiddenError();
  if (await wouldTakeImagoOutOfHome(pageIds, targetDriveId, tx)) throw new ImagoLeavesHomeError();
}

function fail(
  code: CrossDriveMoveFailureCode,
  status: 400 | 402 | 403 | 404,
  message: string,
): CrossDriveMoveResult {
  return { success: false, code, status, message };
}

/**
 * Every descendant of `rootIds`, level by level, handing each level to `onLevel` before the walk reads the next.
 *
 * Iterative with a visited set and a depth cap, NOT recursive: `pages.parentId`
 * carries no self-FK, so a cycle is representable — and the previous recursive
 * version would have looped forever holding an open transaction. The visited set
 * is seeded with the roots so a root that is itself a descendant of another root
 * is never re-driven.
 *
 * Trashed descendants are deliberately included: a trashed child left behind
 * would restore into a drive its parent has already left.
 */
async function walkDescendants(
  tx: Tx,
  rootIds: string[],
  onLevel?: (pageIds: string[]) => Promise<unknown>,
): Promise<string[]> {
  const visited = new Set(rootIds);
  let frontier = rootIds;
  const found: string[] = [];

  for (let depth = 0; frontier.length > 0; depth++) {
    // eslint-disable-next-line no-restricted-syntax -- level-wise tree walk, bounded by MAX_SUBTREE_DEPTH; a LIMIT would silently drop descendants and split the subtree across drives
    const children = await tx.query.pages.findMany({
      where: inArray(pages.parentId, frontier),
      // ids only: this runs inside the open write transaction, and `pages`
      // carries unbounded `content` plus several jsonb columns. Selecting whole
      // rows would drag a whole subtree's document bodies through the wire and
      // the heap while holding locks on the level above.
      columns: { id: true },
    });

    const next = children.map((child) => child.id).filter((id) => !visited.has(id));
    if (next.length === 0) break;

    // Checked only once a level actually HAS unvisited nodes, so a tree exactly
    // MAX_SUBTREE_DEPTH levels deep completes instead of being rolled back with
    // every node already rewritten.
    if (depth >= MAX_SUBTREE_DEPTH) {
      throw new PageSubtreeTooDeepError(
        `Page subtree exceeds ${MAX_SUBTREE_DEPTH} levels — possible circular reference`,
      );
    }

    next.forEach((id) => visited.add(id));
    await onLevel?.(next);
    found.push(...next);
    frontier = next;
  }

  return found;
}

export async function movePagesToDrive(
  params: CrossDriveMoveParams,
): Promise<CrossDriveMoveResult> {
  const { pageIds, targetDriveId, targetParentId, userId, authorize, activity } = params;

  const targetDrive = await db.query.drives.findFirst({
    where: eq(drives.id, targetDriveId),
    // Not the full row: it carries drivePrompt.
    columns: { id: true, kind: true, ownerId: true },
  });
  if (!targetDrive) {
    return fail('TARGET_DRIVE_NOT_FOUND', 404, 'Target drive not found');
  }

  if (!(await authorize.isDriveInScope(targetDriveId))) {
    return fail(
      'TARGET_DRIVE_OUT_OF_SCOPE',
      403,
      'This token does not have access to the target drive',
    );
  }

  if (!(await authorize.canAdministerDrive(targetDriveId))) {
    return fail(
      'TARGET_DRIVE_FORBIDDEN',
      403,
      'You do not have permission to move pages to this drive',
    );
  }

  if (targetParentId) {
    const targetParent = await db.query.pages.findFirst({
      where: and(
        eq(pages.id, targetParentId),
        eq(pages.driveId, targetDriveId),
        eq(pages.isTrashed, false),
      ),
      columns: { id: true },
    });
    if (!targetParent) {
      return fail('TARGET_PARENT_NOT_FOUND', 404, 'Target folder not found');
    }
  }

  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const sourcePages = await db.query.pages.findMany({
    where: inArray(pages.id, pageIds),
    columns: { id: true, driveId: true, parentId: true, title: true, type: true },
  });
  if (sourcePages.length !== pageIds.length) {
    return fail('SOURCE_PAGES_NOT_FOUND', 404, 'Some pages not found');
  }

  for (const page of sourcePages) {
    if (!(await authorize.isDriveInScope(page.driveId))) {
      return fail(
        'SOURCE_DRIVE_OUT_OF_SCOPE',
        403,
        'This token does not have access to one or more source pages',
      );
    }
  }

  for (const page of sourcePages) {
    const takesChannelAway = page.type === PageType.CHANNEL && page.driveId !== targetDriveId;
    if (!(await authorize.canEditPage(page.id)) || (takesChannelAway && !(await authorize.canDeletePage(page.id)))) {
      // The id the caller sent, never the title: a caller refused the edit may
      // not be able to view the page either (an Imago kept out of its drive).
      return fail(
        'SOURCE_PAGE_FORBIDDEN',
        403,
        `You do not have permission to move page: ${page.id}`,
      );
    }
  }

  // Memory pages are addressed by pointer and assumed to live in the user's Home
  // drive; moving one to another drive breaks that and puts the user's profile
  // inside a drive they may later delete. Guarded HERE rather than at each
  // caller because this service is the only cross-drive move path, shared by
  // /api/pages/bulk-move and the AI move_page tool — pageService.updatePage's
  // guard never sees either. After the permission loops above, so a caller who
  // cannot move the page is not told what it is.
  const protectedIds = await findProtectedMemoryPages(pageIds);
  if (protectedIds.size > 0) {
    return fail('MEMORY_PAGE_PROTECTED', 403, MEMORY_PAGE_MOVE_ERROR);
  }
  // Imago may move within Home, or back into it, but not out.
  if (await wouldTakeImagoOutOfHome(pageIds, targetDriveId)) {
    return fail('IMAGO_PAGE_PROTECTED', 403, IMAGO_PAGE_MOVE_ERROR);
  }

  if (targetParentId) {
    for (const pageId of pageIds) {
      const validation = await validatePageMove(pageId, targetParentId);
      if (!validation.valid) {
        return fail('CIRCULAR_REFERENCE', 400, validation.error);
      }
    }
  }

  const lastPage = await db.query.pages.findFirst({
    where: and(
      eq(pages.driveId, targetDriveId),
      targetParentId ? eq(pages.parentId, targetParentId) : isNull(pages.parentId),
      eq(pages.isTrashed, false),
    ),
    orderBy: [desc(pages.position)],
    columns: { position: true },
  });

  let nextPosition = (lastPage?.position || 0) + 1;

  const affectedDriveIds = new Set<string>([targetDriveId]);
  const clearedHomePageDriveIds: string[] = [];
  /** Every page whose driveId this move changed (roots and descendants). */
  let crossedPageIds: string[] = [];
  const moved: MovedPageSummary[] = [];
  let descendantCount = 0;
  const heldGuests: GuestHoldItem[] = [];
  const intoHome = isHomeDrive(targetDrive);
  let removedAccess: OthersAccess = { grants: [], invites: [], shareLinks: [] };
  /** The agent pages among them, each with the drive it left. */
  const agents: AgentPlace[] = [];
  let endedReach: EndedReach = { memberships: [], grants: [] };
  let leftWorkflows: LeftWorkflow[] = [];

  try {
    await db.transaction(async (tx) => {
      // [D-OW-33] ruling P2-4: moving pages OUT of a lapsed org's drive puts its content where another drive's members
      // read it: refused (checked against each SOURCE drive, in this transaction). A move within one drive, or into a
      // lapsed org's drive from elsewhere, is not this. Exporting data (account / GDPR export) stays available.
      for (const sourceDriveId of new Set(sourcePages.map((p) => p.driveId))) {
        if (sourceDriveId !== targetDriveId && (await checkDriveMayLoosen(tx, sourceDriveId, true))) throw new OrgLapsedError();
      }
      const cascadeRoots = sourcePages.filter((page) => page.driveId !== targetDriveId).map((page) => page.id);
      if (cascadeRoots.length > 0) await assertMayMoveDescendants(tx, authorize, await walkDescendants(tx, cascadeRoots), targetDriveId);

      agents.push(...await lockAgentsAmong(tx, cascadeRoots));

      for (const page of sourcePages) {
        affectedDriveIds.add(page.driveId);

        await tx
          .update(pages)
          .set({
            driveId: targetDriveId,
            parentId: targetParentId,
            position: nextPosition,
            updatedAt: new Date(),
            // Same reasoning as the descendant cascade below: an env is
            // drive-scoped, so a moved root's default (if any) belonged to
            // the drive it just left.
            ...(page.driveId !== targetDriveId ? { defaultEnvId: null } : {}),
          })
          .where(eq(pages.id, page.id));

        await syncTaskItemOnMove(tx, {
          movedPageId: page.id,
          movedPageType: page.type,
          oldParentId: page.parentId,
          newParentId: targetParentId,
          userId,
        });

        moved.push({
          id: page.id,
          title: page.title,
          previousDriveId: page.driveId,
          previousParentId: page.parentId,
          position: nextPosition,
        });

        nextPosition += 1;
      }

      let movedDescendants: string[] = [];
      if (cascadeRoots.length > 0) {
        // defaultEnvId is drive-scoped (FK'd to that drive's own drive_envs row) —
        // carrying it across a drive move would point a descendant AI_CHAT agent
        // at an environment it can no longer reach, silently 404ing every spawn
        // that relies on the default until someone notices and resets it by hand.
        movedDescendants = await walkDescendants(tx, cascadeRoots, async (pageIds) => {
          agents.push(...await lockAgentsAmong(tx, pageIds));
          await tx.update(pages).set({ driveId: targetDriveId, defaultEnvId: null }).where(inArray(pages.id, pageIds));
        });
        descendantCount = movedDescendants.length;
        await assertMayMoveDescendants(tx, authorize, movedDescendants, targetDriveId);

        endedReach = await moveAgentReach(tx, agents, { driveId: targetDriveId, addedBy: userId });

        // Home is not shared: what let others into these pages stays behind. Pages that were in it already are left alone.
        if (intoHome) removedAccess = await removeOthersAccess(tx, [...cascadeRoots, ...movedDescendants], targetDrive.ownerId);

        // The roots' membership change is handled by syncTaskItemOnMove above, but a
        // descendant's parentId never changes, so no membership event fires for it even
        // though its drive just did. Both need their drive-scoped task associations
        // dropped, or an agent assignee / workflow trigger from the old drive survives
        // the boundary.
        await scrubDriveScopedTaskAssociations(tx, {
          pageIds: [...cascadeRoots, ...movedDescendants],
          targetDriveId,
        });

        // After the tasks that moved took their own workflows along: what still names the old drive stays behind.
        leftWorkflows = await switchOffWorkflowsLeftBy(tx, agents, targetDriveId);
      }

      // POL-2 (independent review of #2762, P1-2): page grants travel with their pages, so pages moved INTO an org
      // drive bring the outsiders they were shared with. The org's guests policy decides them here, under the org
      // row's share lock: off parks those grants, approve queues them for an Owner or Admin, on keeps them. An
      // admitted guest of the drive (a member row there) keeps what the move brought.
      const crossed = [...cascadeRoots, ...movedDescendants];
      crossedPageIds = crossed;
      if (crossed.length > 0) {
        const target = await tx.query.drives.findFirst({ where: eq(drives.id, targetDriveId), columns: { orgId: true } });
        if (target?.orgId) {
          // POL-8: an agent page that crosses into an org drive brings its stored provider/model, which is a save
          // there: refused (the whole move rolled back) when the org does not allow it, as a bulk copy is.
          const policies = await getOrgPolicies(target.orgId, tx);
          for (let i = 0; i < crossed.length; i += GUEST_PAGE_CHUNK) {
            const agents = await tx.query.pages.findMany({
              where: and(inArray(pages.id, crossed.slice(i, i + GUEST_PAGE_CHUNK)), eq(pages.type, PageType.AI_CHAT)),
              columns: { aiProvider: true, aiModel: true },
              // Bounded by the id chunk: at most one row per id.
              limit: GUEST_PAGE_CHUNK,
            });
            for (const agent of agents) {
              const decision = agentModelSaveDecision(policies, { provider: agent.aiProvider, modelId: agent.aiModel });
              if (!decision.ok) throw new OrgModelPolicyError(decision);
            }
          }
          for (let i = 0; i < crossed.length; i += GUEST_PAGE_CHUNK) {
            heldGuests.push(...await holdOrgGuestsUnderPolicy(tx, { orgId: target.orgId, driveId: targetDriveId, pageIds: crossed.slice(i, i + GUEST_PAGE_CHUNK) }));
          }
        }
      }

      // A drive's home page must live in that drive. Clearing here (after the
      // moves, same transaction) also covers home pages that left as
      // descendants of a moved subtree via the cascade above.
      const sourceDriveIds = [...affectedDriveIds].filter((id) => id !== targetDriveId);
      for (const sourceDriveId of sourceDriveIds) {
        const sourceDrive = await tx.query.drives.findFirst({
          where: eq(drives.id, sourceDriveId),
          columns: { homePageId: true },
        });
        if (!sourceDrive?.homePageId) continue;

        const homePageStillInDrive = await tx.query.pages.findFirst({
          where: and(eq(pages.id, sourceDrive.homePageId), eq(pages.driveId, sourceDriveId)),
          columns: { id: true },
        });
        if (!homePageStillInDrive) {
          await tx.update(drives).set({ homePageId: null }).where(eq(drives.id, sourceDriveId));
          clearedHomePageDriveIds.push(sourceDriveId);
        }
      }
    });
  } catch (error) {
    if (error instanceof PageSubtreeTooDeepError) {
      return fail('SUBTREE_TOO_DEEP', 400, error.message);
    }
    if (error instanceof DescendantForbiddenError) {
      return fail('DESCENDANT_FORBIDDEN', 403, 'Some pages below this one can only be moved by a drive admin');
    }
    if (error instanceof ImagoLeavesHomeError) return fail('IMAGO_PAGE_PROTECTED', 403, IMAGO_PAGE_MOVE_ERROR);
    if (isOrgLapsedError(error)) return fail('ORG_LAPSED', 402, error.message);
    if (error instanceof OrgModelPolicyError) return { success: false, code: 'ORG_POLICY', status: error.refusal.status, message: error.message, policy: error.refusal.policy };
    throw error;
  }

  await kickSuspendedGuests(heldGuests);
  if (intoHome && crossedPageIds.length > 0) {
    // Whoever has one of the pages open leaves it, members of the old drive included.
    await waitBriefly(recheckDriveRooms(targetDriveId));
  }

  const unpublishedPageIds = await unpublishFromDepartedDrives(crossedPageIds, targetDriveId, userId);

  const actorInfo = await getActorInfo(userId);
  recordEndedReach(endedReach, leftWorkflows, { userId, targetDriveId, agents });
  void recordRemovedAccess(removedAccess, { userId, targetDriveId, pageIds: moved.map(({ id }) => id), actorInfo });
  const changeGroupId = createChangeGroupId();
  for (const page of moved) {
    logPageActivity(
      userId,
      'move',
      {
        id: page.id,
        title: page.title ?? undefined,
        driveId: targetDriveId,
      },
      {
        ...actorInfo,
        changeGroupId,
        changeGroupType: activity?.changeGroupType ?? 'user',
        isAiGenerated: activity?.isAiGenerated,
        aiProvider: activity?.aiProvider,
        aiModel: activity?.aiModel,
        aiConversationId: activity?.aiConversationId,
        updatedFields: ['driveId', 'parentId', 'position'],
        previousValues: { driveId: page.previousDriveId, parentId: page.previousParentId },
        newValues: { driveId: targetDriveId, parentId: targetParentId },
        metadata: { ...activity?.metadata },
      },
    );
  }

  return {
    success: true,
    moved,
    descendantCount,
    affectedDriveIds: [...affectedDriveIds],
    clearedHomePageDriveIds,
    unpublishedPageIds,
    othersLostAccess: !isEmptyAccess(liveAccess(removedAccess)),
    movedAgents: { count: agents.length, canReturn: await canReturn(agents), workflows: leftWorkflows.filter(({ wouldRun }) => wouldRun).length },
  };
}

/** Said after the move has committed, so a failed read answers no and never fails the move. */
async function canReturn(agents: readonly AgentPlace[]): Promise<boolean> {
  try {
    return await agentsCanBeAddedTo(agents.map(({ driveId }) => driveId));
  } catch (error) {
    loggers.api.error('Failed to look up whether moved agents can be added to the drive they left', error as Error);
    return false;
  }
}

/** Record, for each agent, the membership, connection grants and workflows it had in the drive it left, and tell open settings. */
function recordEndedReach(
  { memberships, grants }: EndedReach,
  leftWorkflows: readonly LeftWorkflow[],
  { userId, targetDriveId, agents }: { userId: string; targetDriveId: string; agents: readonly AgentPlace[] },
): void {
  for (const { id, driveId: previousDriveId } of agents) {
    const membership = memberships.find(({ agentPageId }) => agentPageId === id) ?? null;
    const endedGrants = grants.filter(({ agentId }) => agentId === id);
    const workflowsSwitchedOff = leftWorkflows.filter(({ agentIds, wouldRun }) => wouldRun && agentIds.includes(id)).map((left) => left.id);
    if (!membership && endedGrants.length === 0 && workflowsSwitchedOff.length === 0) continue;
    audit({
      eventType: 'authz.permission.revoked',
      userId,
      resourceType: 'agent',
      resourceId: id,
      details: { reason: 'agent_moved', previousDriveId, targetDriveId, membership, connectionGrants: endedGrants, workflowsSwitchedOff },
    });
    if (endedGrants.length > 0) void broadcastAgentGrantChanged({ agentId: id, triggeredBy: { userId } });
  }
}

/**
 * Record the access a move into Home removed, so that the sharing can be rebuilt: one audit event for the move, which
 * counts what still let somebody in, and what each page lost. Not awaited by the move, which has committed.
 */
async function recordRemovedAccess(
  removed: OthersAccess,
  { userId, targetDriveId, pageIds, actorInfo }: { userId: string; targetDriveId: string; pageIds: string[]; actorInfo: Awaited<ReturnType<typeof getActorInfo>> },
): Promise<void> {
  const reason = 'moved_to_home';
  const live = liveAccess(removed);
  if (!isEmptyAccess(live)) {
    audit({
      eventType: 'authz.permission.revoked',
      userId,
      resourceType: 'drive',
      resourceId: targetDriveId,
      details: {
        reason, movedPageIds: pageIds, targetUserIds: [...new Set(live.grants.map((grant) => grant.userId))],
        grants: live.grants.length, invites: live.invites.length, shareLinks: live.shareLinks.length,
      },
    });
  }
  const sharedBy = new Map<string, Pick<OthersAccess, 'invites' | 'shareLinks'>>();
  const of = (pageId: string) => sharedBy.get(pageId) ?? sharedBy.set(pageId, { invites: [], shareLinks: [] }).get(pageId)!;
  for (const invite of removed.invites) of(invite.pageId).invites.push(invite);
  for (const link of removed.shareLinks) of(link.pageId).shareLinks.push(link);
  for (const [pageId, { invites, shareLinks }] of sharedBy) {
    audit({
      eventType: 'authz.permission.revoked',
      userId,
      resourceType: 'page',
      resourceId: pageId,
      details: {
        reason,
        invites: invites.map(({ pageId: _, ...invite }) => invite),
        shareLinks: shareLinks.map(({ pageId: _, ...link }) => link),
      },
    });
  }
  // One after another: each entry waits for the one before it in the log's chain.
  for (const { pageId, userId: targetUserId, ...previousValues } of removed.grants) {
    await logPermissionActivity(userId, 'permission_revoke', { pageId, driveId: targetDriveId, targetUserId }, { ...actorInfo, previousValues, reason });
  }
}

/**
 * Take every moved page that is still published under a drive other than the
 * destination off that drive's site, auditing each unpublish.
 *
 * Runs after the move has committed, so nothing here may fail the move: the
 * lookup and each unpublish are caught and logged. A page whose unpublish
 * fails keeps its `published_pages` row (unpublishPage deletes it last), so the
 * author can still unpublish it from the page in its new drive, and that later
 * unpublish still clears the old drive's root (see unpublishPage).
 *
 * Whether each page served its old drive's root is decided by unpublishPage
 * from the drive as it stands now, not from this move: the move has already
 * cleared `homePageId` for a home page that left, and a replacement home page
 * set since keeps its root.
 */
async function unpublishFromDepartedDrives(
  crossedPageIds: string[],
  targetDriveId: string,
  userId: string,
): Promise<string[]> {
  const stale: string[] = [];
  try {
    for (let i = 0; i < crossedPageIds.length; i += GUEST_PAGE_CHUNK) {
      const rows = await db.query.publishedPages.findMany({
        where: and(
          inArray(publishedPages.pageId, crossedPageIds.slice(i, i + GUEST_PAGE_CHUNK)),
          ne(publishedPages.driveId, targetDriveId),
        ),
        columns: { pageId: true },
        // Bounded by the id chunk: page_id is unique, so at most one row per id.
        limit: GUEST_PAGE_CHUNK,
      });
      stale.push(...rows.map((row) => row.pageId));
    }
  } catch (error) {
    loggers.api.error('Failed to look up published pages moved out of their drive', {
      targetDriveId,
      pageCount: crossedPageIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }

  const unpublished: string[] = [];
  const touchedDriveIds = new Set<string>();
  for (const pageId of stale) {
    try {
      const result = await unpublishPage(pageId, { regenerateSiteFiles: false });
      if (!result.unpublished) continue;
      unpublished.push(pageId);
      touchedDriveIds.add(result.driveId);
      audit({
        eventType: 'data.delete',
        userId,
        resourceType: 'page',
        resourceId: pageId,
        details: { operation: 'unpublish', reason: 'cross_drive_move', previousDriveId: result.driveId, targetDriveId },
      });
    } catch (error) {
      loggers.api.error('Failed to unpublish a page moved out of its published drive', {
        pageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Once per old drive, not once per page: the sitemap stops advertising the
  // removed routes. Best-effort — regeneratePublishedSiteFiles swallows errors.
  for (const driveId of touchedDriveIds) {
    await regeneratePublishedSiteFiles(driveId);
  }
  return unpublished;
}
