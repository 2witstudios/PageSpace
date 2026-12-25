import { normalizeEmptyDocumentContent as sanitizeEmptyContent } from '@pagespace/lib/documents/page-save';
import { db } from '@pagespace/db/db'
import { DEFAULT_PROVIDER, DEFAULT_MODEL } from '@/lib/ai/core/ai-providers-config';
import { eq, and, asc, desc, isNull } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { pages, drives } from '@pagespace/db/schema/core';
import { conversations, messages as unifiedMessages } from '@pagespace/db/schema/conversations';
import { unifiedPageScope, derivedPageId } from '@/lib/repositories/unified-message-scope';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { canUserViewPage, canUserEditPage, canUserDeletePage, getBatchPagePermissions } from '@pagespace/lib/permissions/permissions'
import { getActorInfo } from '@pagespace/lib/monitoring/activity-logger'
import { detectPageContentFormat } from '@pagespace/lib/content/page-content-format'
import { hashWithPrefix } from '@pagespace/lib/utils/hash-utils'
import type { PageTypeValue } from '@pagespace/lib/utils/enums'
import { computePageStateHash, createPageVersion, type PageVersionSource } from '@pagespace/lib/services/page-version-service';
import { validatePageMove } from '@pagespace/lib/pages/circular-reference-guard';
import { validatePageCreation, validateAIChatTools } from '@pagespace/lib/content/page-type-validators'
import { getDefaultContent, isAIChatPage } from '@pagespace/lib/content/page-types.config'
import { PageType as PageTypeEnum } from '@pagespace/lib/utils/enums'
import { isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { createChangeGroupId, inferChangeGroupType } from '@pagespace/lib/monitoring/change-group';
import { logActivityWithTx, type DeferredWorkflowTrigger } from '@pagespace/lib/monitoring/activity-logger';
import { createId } from '@paralleldrive/cuid2';
import { applyPageMutation, OrgModelPolicyError, PageRevisionMismatchError, type PageMutationContext } from './page-mutation-service';
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { readSheetDocument } from '@pagespace/lib/sheets/store';
import { ensureTaskItemForPage, ensureTaskListForPage, syncTaskItemOnMove } from './task-sync-service';
import { PLACEMENT_REFUSED, isLivePlaceInDrive, mayPlacePage } from './page-placement';
import { DescendantDeleteForbiddenError, approveTrashTree, approvedTrashTree, type DeletablePages, type TrashTreeApproval } from './page-trash-tree';
import {
  isProtectedMemoryPage,
  MEMORY_PAGE_DELETE_ERROR,
  MEMORY_PAGE_MOVE_ERROR,
} from '@pagespace/lib/memory/memory-pages';
import { OrgLapsedError, checkPageMayLoosen } from '@pagespace/lib/permissions/org-lapse-guard';
import { validateAgentModelSelection } from '@/lib/ai/core/ai-providers-config';
import { agentModelSaveRefusal } from '@/lib/ai/core/org-model-policy';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

/**
 * Helper to convert DB page result to PageData type
 */
function toPageData(dbPage: {
  id: string;
  title: string | null;
  type: string;
  content: string | null;
  contentMode: string;
  parentId: string | null;
  driveId: string;
  position: number;
  createdAt: Date;
  updatedAt: Date;
  revision: number;
  contentRevision: number;
  stateHash: string | null;
  isTrashed: boolean;
  trashedAt: Date | null;
  aiProvider: string | null;
  aiModel: string | null;
  systemPrompt: string | null;
  enabledTools: unknown;
  isPaginated: boolean | null;
}): PageData {
  return {
    id: dbPage.id,
    title: dbPage.title,
    type: dbPage.type as PageType,
    content: dbPage.content,
    contentMode: (dbPage.contentMode as 'html' | 'markdown') || 'html',
    parentId: dbPage.parentId,
    driveId: dbPage.driveId,
    position: dbPage.position,
    createdAt: dbPage.createdAt,
    updatedAt: dbPage.updatedAt,
    revision: dbPage.revision,
    contentRevision: dbPage.contentRevision,
    stateHash: dbPage.stateHash,
    isTrashed: dbPage.isTrashed,
    trashedAt: dbPage.trashedAt,
    aiProvider: dbPage.aiProvider,
    aiModel: dbPage.aiModel,
    systemPrompt: dbPage.systemPrompt,
    enabledTools: dbPage.enabledTools as string[] | null,
    isPaginated: dbPage.isPaginated,
  };
}

/**
 * Page types. Derived from the canonical enum — the hand-written union this
 * replaced had drifted and omitted FILE, so FILE pages did not fit the type
 * used for API page data (#2150). Guarded by
 * `__tests__/page-type-drift-guard.test.ts`.
 */
export type PageType = PageTypeValue;

/**
 * Message with user info for page details
 */
export interface MessageWithUser {
  id: string;
  content: string;
  createdAt: Date;
  user: {
    id: string;
    name: string | null;
    email: string;
    image: string | null;
    /** `agent` marks a self-named AI agent account wherever the name is shown (Phase 2b). */
    accountType?: 'human' | 'agent';
  } | null;
}

/**
 * Page data structure
 */
export interface PageData {
  id: string;
  title: string | null;
  type: PageType;
  content: string | null;
  contentMode: 'html' | 'markdown';
  parentId: string | null;
  driveId: string;
  position: number;
  createdAt: Date;
  updatedAt: Date;
  revision: number;
  contentRevision: number;
  stateHash: string | null;
  isTrashed: boolean;
  trashedAt: Date | null;
  aiProvider: string | null;
  aiModel: string | null;
  systemPrompt: string | null;
  enabledTools: string[] | null;
  isPaginated: boolean | null;
}

/**
 * Extended page data with children and messages
 */
export interface PageWithDetails extends PageData {
  children: PageData[];
  messages: MessageWithUser[];
}

/**
 * Result types for page operations
 */
export interface GetPageSuccess {
  success: true;
  page: PageWithDetails;
  driveId: string;
}

export interface GetPageError {
  success: false;
  error: string;
  status: number;
}

export type GetPageResult = GetPageSuccess | GetPageError;

export interface UpdatePageSuccess {
  success: true;
  page: PageWithDetails;
  driveId: string;
  updatedFields: string[];
  isAIChatPage: boolean;
}

export interface UpdatePageError {
  success: false;
  error: string;
  status: number;
  currentRevision?: number;
  expectedRevision?: number;
  currentContentRevision?: number;
  expectedContentRevision?: number;
}

export type UpdatePageResult = UpdatePageSuccess | UpdatePageError;

export interface TrashPageSuccess {
  success: true;
  driveId: string;
  pageTitle: string | null;
  pageType: PageType;
  parentId: string | null;
  isAIChatPage: boolean;
}

export interface TrashPageError {
  success: false;
  error: string;
  status: number;
}

export type TrashPageResult = TrashPageSuccess | TrashPageError;

export interface CreatePageSuccess {
  success: true;
  page: PageData;
  driveId: string;
  isAIChatPage: boolean;
}

export interface CreatePageError {
  success: false;
  error: string;
  status: number;
}

export type CreatePageResult = CreatePageSuccess | CreatePageError;

/**
 * Create page input parameters
 */
export interface CreatePageParams {
  title: string;
  type: PageType;
  driveId: string;
  parentId?: string | null;
  content?: string;
  contentMode?: 'html' | 'markdown';
  systemPrompt?: string;
  enabledTools?: string[];
  /**
   * The per-agent sandbox switch, for an AI_CHAT page. Accepted at creation for
   * the same reason the dedicated agent-create route accepts it: `enabledTools`
   * without it can only ever store a sandbox allowlist that grants nothing
   * (issue #2460).
   */
  sandboxEnabled?: boolean;
  aiProvider?: string;
  aiModel?: string;
}

export interface CreatePageOptions {
  context?: Omit<PageMutationContext, 'userId'>;
  source?: PageVersionSource;
  /**
   * Edit-authorization predicate for the create target (the parent page id, or
   * the drive id for root pages). Defaults to the user-level check; routes
   * serving scoped MCP tokens inject canPrincipalEditPage so the token's own
   * drive-membership role decides instead of the owning user's.
   */
  authorizeEdit?: (targetId: string) => Promise<boolean>;
}

/**
 * Update page input parameters
 */
export interface UpdatePageParams {
  title?: string;
  content?: string;
  contentMode?: 'html' | 'markdown';
  aiProvider?: string;
  aiModel?: string;
  parentId?: string | null;
  isPaginated?: boolean;
  isPrivate?: boolean;
}

export interface UpdatePageOptions {
  expectedRevision?: number;
  /** What an editor saves against: refuses only a change to content that has moved on. */
  expectedContentRevision?: number;
  context?: Omit<PageMutationContext, 'userId'>;
  source?: PageVersionSource;
  skipPermissionCheck?: boolean;
  /** Edit-authorization predicate; defaults to the user-level check. Routes
   * serving scoped MCP tokens inject canPrincipalEditPage. */
  authorizeEdit?: (pageId: string) => Promise<boolean>;
}

type TransactionType = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Trash a page and the approved pages below it, deepest first. */
async function trashTree(
  pageId: string,
  tx: TransactionType,
  approval: TrashTreeApproval,
  context: PageMutationContext
): Promise<DeferredWorkflowTrigger[]> {
  const triggers: DeferredWorkflowTrigger[] = [];
  const below = await approvedTrashTree(tx, [pageId], approval);

  for (const id of [...below.reverse(), pageId]) {
    const [pageRecord] = await tx
      .select({ revision: pages.revision })
      .from(pages)
      .where(eq(pages.id, id))
      .limit(1);
    if (!pageRecord) continue;

    const result = await applyPageMutation({
      pageId: id,
      operation: 'trash',
      updates: { isTrashed: true, trashedAt: new Date() },
      updatedFields: ['isTrashed', 'trashedAt'],
      expectedRevision: pageRecord.revision,
      context,
      tx,
    });
    if (result.deferredTrigger) triggers.push(result.deferredTrigger);
  }

  return triggers;
}

/**
 * Page service - encapsulates all DB operations for page CRUD
 * This is the boundary seam that route tests should mock
 */
/**
 * A page's chat messages for the page payload, author included.
 *
 * Reads the one `messages` table (epic "Agent-Session Single Source of
 * Truth", Phase 4 / D6). Page scope is `unifiedPageScope` - the join through
 * `conversations`, which is what `chat_messages.pageId` became.
 *
 * Deliberately keeps the legacy shape verbatim, including the ABSENCE of a
 * `status` filter (this payload has always included mid-flight 'streaming'
 * placeholders) and the nested `user` object the drizzle relational query
 * produced. Unbounded like its predecessor.
 */
async function fetchPageChatMessages(pageId: string) {
  const rows = await db
    .select({
      id: unifiedMessages.id,
      pageId: derivedPageId(),
      conversationId: unifiedMessages.conversationId,
      userId: unifiedMessages.userId,
      role: unifiedMessages.role,
      content: unifiedMessages.content,
      messageType: unifiedMessages.messageType,
      isActive: unifiedMessages.isActive,
      createdAt: unifiedMessages.createdAt,
      editedAt: unifiedMessages.editedAt,
      toolCalls: unifiedMessages.toolCalls,
      toolResults: unifiedMessages.toolResults,
      sourceAgentId: unifiedMessages.sourceAgentId,
      status: unifiedMessages.status,
      authorId: users.id,
      authorName: users.name,
      authorEmail: users.email,
      authorImage: users.image,
    })
    .from(unifiedMessages)
    .innerJoin(conversations, eq(conversations.id, unifiedMessages.conversationId))
    .leftJoin(users, eq(users.id, unifiedMessages.userId))
    .where(and(unifiedPageScope(pageId), eq(unifiedMessages.isActive, true)))
    .orderBy(asc(unifiedMessages.createdAt));

  return rows.map(({ authorId, authorName, authorEmail, authorImage, ...message }) => ({
    ...message,
    // The LEFT JOIN types every `users` column as nullable, but `authorId`
    // being present means the row joined — `users.email` is NOT NULL in the
    // schema, so the assertion restates a database guarantee rather than
    // papering over an unknown.
    user: authorId === null
      ? null
      : { id: authorId, name: authorName, email: authorEmail!, image: authorImage },
  }));
}

export const pageService = {
  /**
   * Check if user can view a page
   */
  async canUserView(actor: AccessActor, pageId: string): Promise<boolean> {
    return canUserViewPage(actor, pageId);
  },

  /**
   * Check if user can edit a page
   */
  async canUserEdit(actor: AccessActor, pageId: string): Promise<boolean> {
    return canUserEditPage(actor, pageId);
  },

  /**
   * Check if user can delete a page
   */
  async canUserDelete(actor: AccessActor, pageId: string): Promise<boolean> {
    return canUserDeletePage(actor, pageId);
  },

  /**
   * Check if user is drive owner or admin
   */
  async isDriveOwnerOrAdmin(actor: AccessActor, driveId: string): Promise<boolean> {
    return isDriveOwnerOrAdmin(actor, driveId);
  },

  /**
   * Validate page move to prevent circular references
   */
  async validatePageMove(pageId: string, newParentId: string | null): Promise<{ valid: boolean; error?: string }> {
    return validatePageMove(pageId, newParentId);
  },

  /**
   * Get page with children and messages
   */
  async getPage(
    pageId: string,
    actor: AccessActor,
    options?: { authorizeView?: (pageId: string) => Promise<boolean> },
  ): Promise<GetPageResult> {
    // Check authorization — routes serving scoped MCP tokens inject
    // canPrincipalViewPage so the token's own role decides (see CreatePageOptions.authorizeEdit).
    const authorizeView = options?.authorizeView ?? ((id: string) => canUserViewPage(actor, id));
    const canView = await authorizeView(pageId);
    if (!canView) {
      return { success: false, error: 'You do not have permission to view this page', status: 403 };
    }

    // Fetch page
    const page = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
    });

    if (!page) {
      return { success: false, error: 'Page not found', status: 404 };
    }

    // Fetch related data in parallel
    const [children, messages] = await Promise.all([
      // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
      db.query.pages.findMany({
        where: eq(pages.parentId, pageId)
      }),
      fetchPageChatMessages(pageId)
    ]);

    const pageData = toPageData(page);

    // A sheet's content is generated from its rows.
    //
    // `pages.content` is empty for a materialised sheet, and this endpoint is
    // what `useSheetPersistence` refetches on every `content-updated` socket
    // event. Returning the empty column made an open, non-dirty sheet adopt a
    // blank document, render blank, and then write that blank sheet back on the
    // next autosave — deleting every row. Cross-sheet `@[Sheet]:A1` references
    // read this endpoint too, and resolved against an empty grid.
    const content = isSheetType(page.type as PageTypeEnum)
      ? (await readSheetDocument(pageId)) ?? pageData.content ?? ''
      : sanitizeEmptyContent(pageData.content || '');

    return {
      success: true,
      page: {
        ...pageData,
        content,
        children: children.map(toPageData),
        messages,
      },
      driveId: page.driveId,
    };
  },

  /**
   * Update a page
   */
  async updatePage(
    pageId: string,
    actor: AccessActor,
    updates: UpdatePageParams,
    options?: UpdatePageOptions
  ): Promise<UpdatePageResult> {
    const userId = actor.userId;
    const authorizeEdit = options?.authorizeEdit ?? ((id: string) => canUserEditPage(actor, id));
    // Check authorization (can be skipped by callers that have already verified a sufficient permission)
    if (!options?.skipPermissionCheck) {
      const canEdit = await authorizeEdit(pageId);
      if (!canEdit) {
        return { success: false, error: 'You need edit permission to modify this page', status: 403 };
      }
    }

    // Validate parent change
    if (updates.parentId !== undefined) {
      // Memory pages stay in their Memory folder. Moving one out is how it ends
      // up under an ordinary page and inside that page's delete cascade, and it
      // also breaks the folder link the settings screen offers. Editing the
      // CONTENT is untouched — only relocation is refused.
      if (await isProtectedMemoryPage(pageId)) {
        return { success: false, error: MEMORY_PAGE_MOVE_ERROR, status: 403 };
      }

      const current = await db.query.pages.findFirst({
        where: eq(pages.id, pageId),
        columns: { driveId: true, parentId: true },
      });
      // Sending back the parent the page already has is not a move.
      if (
        current &&
        current.parentId !== updates.parentId &&
        !(await mayPlacePage({ driveId: current.driveId, parentId: updates.parentId }, authorizeEdit))
      ) {
        return { success: false, error: PLACEMENT_REFUSED, status: 400 };
      }

      const validation = await validatePageMove(pageId, updates.parentId);
      if (!validation.valid) {
        return { success: false, error: validation.error || 'Invalid parent', status: 400 };
      }
    }

    // Sanitize content
    const processedUpdates = { ...updates };
    if (processedUpdates.content !== undefined) {
      processedUpdates.content = sanitizeEmptyContent(processedUpdates.content);
    }

    const updatedFields = Object.keys(processedUpdates);

    let committedPage: typeof pages.$inferSelect | undefined;

    if (updatedFields.length > 0) {
      try {
        const actorInfo = options?.context?.actorEmail
          ? {
              actorEmail: options.context.actorEmail,
              actorDisplayName: options.context.actorDisplayName ?? undefined,
            }
          : await getActorInfo(userId);

        const mutationContext: PageMutationContext = {
          userId,
          actorEmail: options?.context?.actorEmail ?? actorInfo.actorEmail,
          actorDisplayName: options?.context?.actorDisplayName ?? actorInfo.actorDisplayName,
          isAiGenerated: options?.context?.isAiGenerated,
          aiProvider: options?.context?.aiProvider,
          aiModel: options?.context?.aiModel,
          aiConversationId: options?.context?.aiConversationId,
          changeGroupId: options?.context?.changeGroupId,
          changeGroupType: options?.context?.changeGroupType,
          metadata: options?.context?.metadata,
          resourceType: options?.context?.resourceType,
        };

        const mutation = {
          pageId,
          operation: 'update' as const,
          updates: processedUpdates,
          updatedFields,
          expectedRevision: options?.expectedRevision,
          expectedContentRevision: options?.expectedContentRevision,
          context: mutationContext,
          source: options?.source,
        };
        // Every update holds the row, so the mutation reads the revision it is about to bump under the lock. An
        // editor's save no longer checks the row revision, so nothing else stops a rename and a save racing: both
        // would read N and write N+1, and the activity chain would hold two entries claiming the same place.
        const result = await db.transaction(async (tx) => {
          const [current] = await tx.select({
            driveId: pages.driveId, parentId: pages.parentId, type: pages.type, isPrivate: pages.isPrivate, aiProvider: pages.aiProvider, aiModel: pages.aiModel,
          }).from(pages).where(eq(pages.id, pageId)).for('update');
          if (current && (processedUpdates.aiProvider !== undefined || processedUpdates.aiModel !== undefined)) {
            const invalid = validateAgentModelSelection(
              processedUpdates.aiProvider ?? current.aiProvider,
              processedUpdates.aiModel ?? current.aiModel,
            );
            if (invalid) return { invalid };
          }
          // The page or the folder may have changed drive, or gone to the trash, since the check above.
          if (
            current &&
            processedUpdates.parentId !== undefined &&
            current.parentId !== processedUpdates.parentId &&
            !(await isLivePlaceInDrive(tx, current.driveId, processedUpdates.parentId))
          ) {
            return { invalid: PLACEMENT_REFUSED };
          }
          // [D-OW-33] making a page readable by the whole drive loosens access: judged against the locked row, so a
          // concurrent "make private" cannot slip between the check and the write. Refused (OrgLapsedError) only
          // when the page is private now and its drive's org is lapsed.
          if (
            processedUpdates.isPrivate === false &&
            current?.isPrivate === true &&
            (await checkPageMayLoosen(tx, pageId, true))
          ) {
            throw new OrgLapsedError();
          }
          const mutationResult = await applyPageMutation({ ...mutation, tx: tx as unknown as typeof db });
          if (current && processedUpdates.parentId !== undefined) {
            await syncTaskItemOnMove(tx, {
              movedPageId: pageId,
              movedPageType: current.type,
              oldParentId: current.parentId,
              newParentId: processedUpdates.parentId,
              userId,
            });
          }
          const stored = await tx.query.pages.findFirst({ where: eq(pages.id, pageId) });
          if (stored) {
            // A save acknowledges the body and lock written by THIS transaction.
            // Refetching after commit can attach a later writer's lock to this
            // client's older buffer and silently authorize its next overwrite.
            committedPage = {
              ...stored,
              content: isSheetType(stored.type as PageTypeEnum)
                ? (await readSheetDocument(pageId, tx)) ?? stored.content ?? ''
                : stored.content,
            };
          }
          return { mutationResult };
        });
        if (result.invalid) return { success: false, error: result.invalid, status: 400 };
        result.mutationResult?.deferredTrigger?.();
      } catch (error) {
        // POL-8: a model or provider the drive's org does not allow is refused, nothing saved.
        if (error instanceof OrgModelPolicyError) {
          return { success: false, error: error.message, status: error.refusal.status };
        }
        if (error instanceof PageRevisionMismatchError) {
          return {
            success: false,
            error: error.message,
            status: error.expectedRevision === undefined && error.expectedContentRevision === undefined ? 428 : 409,
            currentRevision: error.currentRevision,
            expectedRevision: error.expectedRevision,
            currentContentRevision: error.currentContentRevision,
            expectedContentRevision: error.expectedContentRevision,
          };
        }
        throw error;
      }
    }

    // Related data may be fresh, but the acknowledged body and lock must agree.
    const [updatedPage, children, messages] = await Promise.all([
      committedPage ?? db.query.pages.findFirst({
        where: eq(pages.id, pageId),
      }),
      // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
      db.query.pages.findMany({
        where: eq(pages.parentId, pageId)
      }),
      fetchPageChatMessages(pageId)
    ]);

    if (!updatedPage) {
      return { success: false, error: 'Page not found after update', status: 404 };
    }

    const pageData = toPageData(updatedPage);

    // Same projection as `getPage`. Without it a successful sheet save answers
    // with `content: ""` — the blanked column — and any client that adopts the
    // response body (MCP, the SDK, an SWR cache write) sees the spreadsheet as
    // empty. The web editor happens to read only `revision` off this, which is
    // exactly the kind of accident that stops being true later.
    const responseContent = !committedPage && isSheetType(updatedPage.type as PageTypeEnum)
      ? (await readSheetDocument(pageId)) ?? pageData.content ?? ''
      : pageData.content;

    return {
      success: true,
      page: {
        ...pageData,
        content: responseContent,
        children: children.map(toPageData),
        messages,
      },
      driveId: updatedPage.driveId,
      updatedFields,
      isAIChatPage: updatedPage.type === 'AI_CHAT',
    };
  },

  /**
   * Trash a page (soft delete)
   */
  async trashPage(
    pageId: string,
    actor: AccessActor,
    options: {
      trashChildren: boolean;
      metadata?: Record<string, unknown>;
      authorizeDelete?: (pageId: string) => Promise<boolean>;
      /** Which of the pages below may be deleted, in one read; asked only with trashChildren. */
      deletablePages?: DeletablePages;
    },
  ): Promise<TrashPageResult> {
    const userId = actor.userId;
    // Check authorization — injectable for scoped MCP tokens (canPrincipalDeletePage).
    const authorizeDelete = options.authorizeDelete ?? ((id: string) => canUserDeletePage(actor, id));
    const canDelete = await authorizeDelete(pageId);
    if (!canDelete) {
      return { success: false, error: 'You need delete permission to remove this page', status: 403 };
    }

    // Memory pages are structural, like the Home drive: the cron writes to them
    // by pointer and the settings screen links to them, so deleting one leaves
    // a profile with nowhere to live. Emptying the page is the way to erase the
    // content; the personalization toggle is the way to stop it being used.
    if (await isProtectedMemoryPage(pageId)) {
      return { success: false, error: MEMORY_PAGE_DELETE_ERROR, status: 403 };
    }

    // Get page info before trashing
    const pageInfo = await db.query.pages.findFirst({
      where: eq(pages.id, pageId),
      with: {
        drive: {
          columns: { id: true }
        }
      }
    });

    if (!pageInfo || !pageInfo.drive) {
      return { success: false, error: 'Page not found', status: 404 };
    }

    const deletablePages = options.deletablePages ?? (async (ids: string[]) => {
      const permissions = await getBatchPagePermissions(actor, ids);
      return new Set(ids.filter((id) => permissions.get(id)?.canDelete));
    });

    const actorInfo = await getActorInfo(userId);
    const changeGroupId = createChangeGroupId();
    const changeGroupType = inferChangeGroupType({ isAiGenerated: false });
    const mutationContext: PageMutationContext = {
      userId,
      actorEmail: actorInfo.actorEmail,
      actorDisplayName: actorInfo.actorDisplayName ?? undefined,
      changeGroupId,
      changeGroupType,
      metadata: { ...options.metadata, trashChildren: options.trashChildren },
    };

    const deferredTriggers: DeferredWorkflowTrigger[] = [];
    try {
      const approval = options.trashChildren ? await approveTrashTree([pageId], deletablePages) : null;
      await db.transaction(async (tx) => {
        if (approval) {
          const triggers = await trashTree(pageId, tx, approval, mutationContext);
          deferredTriggers.push(...triggers);
        } else {
          const children = await tx
            .select({ id: pages.id, revision: pages.revision })
            .from(pages)
            .where(eq(pages.parentId, pageId));

          for (const child of children) {
            const result = await applyPageMutation({
              pageId: child.id,
              operation: 'move',
              updates: {
                parentId: pageInfo.parentId,
                originalParentId: pageId,
              },
              updatedFields: ['parentId', 'originalParentId'],
              expectedRevision: child.revision,
              context: mutationContext,
              tx,
            });
            if (result.deferredTrigger) deferredTriggers.push(result.deferredTrigger);
          }

          const result = await applyPageMutation({
            pageId,
            operation: 'trash',
            updates: { isTrashed: true, trashedAt: new Date() },
            updatedFields: ['isTrashed', 'trashedAt'],
            expectedRevision: pageInfo.revision,
            context: mutationContext,
            tx,
          });
          if (result.deferredTrigger) deferredTriggers.push(result.deferredTrigger);
        }
      });
    } catch (error) {
      if (error instanceof DescendantDeleteForbiddenError) return { success: false, error: error.message, status: 403 };
      throw error;
    }
    for (const t of deferredTriggers) t();

    return {
      success: true,
      driveId: pageInfo.drive.id,
      pageTitle: pageInfo.title,
      pageType: pageInfo.type as PageType,
      parentId: pageInfo.parentId,
      isAIChatPage: pageInfo.type === 'AI_CHAT',
    };
  },

  /**
   * Create a new page
   */
  async createPage(actor: AccessActor, params: CreatePageParams, options?: CreatePageOptions): Promise<CreatePageResult> {
    const userId = actor.userId;
    // Validate required fields
    if (!params.title || !params.type || !params.driveId) {
      return { success: false, error: 'Missing required fields', status: 400 };
    }

    // Check drive exists
    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, params.driveId),
    });

    if (!drive) {
      return { success: false, error: 'Drive not found', status: 404 };
    }

    // Check authorization — nested pages require edit permission on the parent;
    // root-level pages treat the drive as the root parent and require canEdit on the drive.
    const authorizeEdit = options?.authorizeEdit ?? ((targetId: string) => canUserEditPage(actor, targetId));
    if (params.parentId) {
      const parentPage = await db.query.pages.findFirst({
        where: and(eq(pages.id, params.parentId), eq(pages.driveId, params.driveId)),
        columns: { id: true },
      });
      if (!parentPage) {
        return { success: false, error: 'Parent page not found in this drive', status: 400 };
      }
      const canEdit = await authorizeEdit(params.parentId);
      if (!canEdit) {
        return { success: false, error: 'Insufficient permissions to create pages in this folder', status: 403 };
      }
    } else {
      const canEdit = await authorizeEdit(params.driveId);
      if (!canEdit) {
        return { success: false, error: 'Insufficient permissions to create pages in this drive', status: 403 };
      }
    }

    // Calculate position - use isNull when parentId is null/undefined
    const parentIdCondition = params.parentId
      ? eq(pages.parentId, params.parentId)
      : isNull(pages.parentId);
    const lastPage = await db.query.pages.findFirst({
      where: and(parentIdCondition, eq(pages.driveId, drive.id)),
      orderBy: [desc(pages.position)],
    });
    const newPosition = (lastPage?.position || 0) + 1;

    // Validate page creation
    const validation = validatePageCreation(params.type as PageTypeEnum, {
      title: params.title,
      systemPrompt: params.systemPrompt,
      enabledTools: params.enabledTools,
      aiProvider: params.aiProvider,
      aiModel: params.aiModel,
    });

    if (!validation.valid) {
      return { success: false, error: validation.errors.join('. '), status: 400 };
    }

    // Validate AI chat tools if applicable
    if (isAIChatPage(params.type as PageTypeEnum) && params.enabledTools && params.enabledTools.length > 0) {
      const { pageSpaceTools } = await import('@/lib/ai/core/ai-tools');
      const availableToolNames = Object.keys(pageSpaceTools);
      const toolValidation = validateAIChatTools(params.enabledTools, availableToolNames);
      if (!toolValidation.valid) {
        return { success: false, error: toolValidation.errors.join('. '), status: 400 };
      }
    }

    // POL-8: a model or provider the request sets must be one the drive's org allows. A defaulted pair (the
    // creator's own selection) is not a choice made here; the provider factory judges it when it runs.
    if (isAIChatPage(params.type as PageTypeEnum) && (params.aiProvider || params.aiModel)) {
      const invalid = validateAgentModelSelection(params.aiProvider, params.aiModel);
      if (invalid) return { success: false, error: invalid, status: 400 };
      const decision = await agentModelSaveRefusal(drive.id, { provider: params.aiProvider, modelId: params.aiModel });
      if (!decision.ok) return { success: false, error: decision.message, status: decision.status };
    }

    // Get default AI settings for AI_CHAT pages
    let defaultAiProvider: string | null = null;
    let defaultAiModel: string | null = null;

    if (isAIChatPage(params.type as PageTypeEnum)) {
      const user = await db.query.users.findFirst({
        where: eq(users.id, userId),
        columns: {
          currentAiProvider: true,
          currentAiModel: true,
        },
      });

      // Resolve provider+model as one pair — never mix a stored provider with the
      // default model (or vice-versa). A partial user row (only one column set) would
      // otherwise yield an impossible pair like `anthropic` + `z-ai/glm-5.3-flash`
      // that the provider factory rejects on first use.
      if (user?.currentAiProvider && user.currentAiModel) {
        defaultAiProvider = user.currentAiProvider;
        defaultAiModel = user.currentAiModel;
      } else {
        defaultAiProvider = DEFAULT_PROVIDER;
        defaultAiModel = DEFAULT_MODEL;
      }
    }

    const actorInfo = options?.context?.actorEmail
      ? {
          actorEmail: options.context.actorEmail,
          actorDisplayName: options.context.actorDisplayName ?? undefined,
        }
      : await getActorInfo(userId);
    const changeGroupId = options?.context?.changeGroupId ?? createChangeGroupId();
    const changeGroupType = options?.context?.changeGroupType
      ?? inferChangeGroupType({ isAiGenerated: options?.context?.isAiGenerated });

    // Create page in transaction
    let deferredTrigger: DeferredWorkflowTrigger | undefined;
    const newPage = await db.transaction(async (tx) => {
      interface PageInsertData {
        id: string;
        title: string;
        type: PageType;
        parentId: string | null;
        driveId: string;
        content: string;
        contentMode: 'html' | 'markdown';
        position: number;
        updatedAt: Date;
        revision: number;
        stateHash: string;
        createdBy: string;
        aiProvider?: string | null;
        aiModel?: string | null;
        systemPrompt?: string | null;
        enabledTools?: string[] | null;
        sandboxEnabled?: boolean;
      }

      const pageData: PageInsertData = {
        id: createId(),
        title: params.title,
        type: params.type,
        parentId: params.parentId ?? null,
        driveId: drive.id,
        content: params.content || getDefaultContent(params.type as PageTypeEnum),
        contentMode: params.contentMode || 'html',
        position: newPosition,
        updatedAt: new Date(),
        revision: 0,
        stateHash: '',
        createdBy: userId,
      };

      if (isAIChatPage(params.type as PageTypeEnum)) {
        pageData.aiProvider = params.aiProvider || defaultAiProvider;
        pageData.aiModel = params.aiModel || defaultAiModel;

        if (params.systemPrompt) {
          pageData.systemPrompt = params.systemPrompt;
        }
        if (params.enabledTools && params.enabledTools.length > 0) {
          pageData.enabledTools = params.enabledTools;
        }
        if (params.sandboxEnabled !== undefined) {
          pageData.sandboxEnabled = params.sandboxEnabled;
        }

      }

      const contentFormat = detectPageContentFormat(pageData.content);
      const contentRef = hashWithPrefix(contentFormat, pageData.content);
      const stateHash = computePageStateHash({
        title: pageData.title,
        contentRef,
        parentId: pageData.parentId,
        position: pageData.position,
        isTrashed: false,
        type: pageData.type,
        driveId: pageData.driveId,
        aiProvider: pageData.aiProvider,
        aiModel: pageData.aiModel,
        systemPrompt: pageData.systemPrompt,
        enabledTools: pageData.enabledTools,
      });
      pageData.stateHash = stateHash;

      const [page] = await tx.insert(pages).values(pageData).returning();

      // Keep the task-list membership invariant: a TASK_LIST created under a
      // TASK_LIST parent must have its task_items row, no matter the entry point.
      await ensureTaskItemForPage(tx, {
        pageId: page.id,
        pageType: page.type,
        parentId: page.parentId,
        userId,
      });

      // Every TASK_LIST page needs its own `task_lists` + default status configs
      // seeded immediately, not lazily on first UI load — a bare top-level TASK_LIST
      // (no TASK_LIST parent) isn't covered by ensureTaskItemForPage above.
      if (page.type === PageTypeEnum.TASK_LIST) {
        await ensureTaskListForPage(tx, {
          pageId: page.id,
          title: page.title ?? 'Task List',
          userId,
        });
      }

      if (isAIChatPage(params.type as PageTypeEnum)) {
        await tx.insert(driveAgentMembers).values({
          driveId: drive.id,
          agentPageId: page.id,
          role: 'MEMBER',
          addedBy: userId,
        });
      }

      // Create page version BEFORE acquiring the activity chain lock,
      // so disk I/O (compression + fs.writeFile) doesn't hold the global lock.
      await createPageVersion({
        pageId: page.id,
        driveId: page.driveId,
        createdBy: userId,
        source: options?.source ?? 'system',
        content: pageData.content,
        contentFormat,
        pageRevision: 0,
        stateHash,
        changeGroupId,
        changeGroupType,
        metadata: options?.context?.metadata,
      }, { tx });

      deferredTrigger = await logActivityWithTx({
        userId,
        actorEmail: actorInfo.actorEmail,
        actorDisplayName: actorInfo.actorDisplayName,
        operation: 'create',
        resourceType: options?.context?.resourceType ?? 'page',
        resourceId: page.id,
        resourceTitle: page.title ?? undefined,
        driveId: page.driveId,
        pageId: page.id,
        isAiGenerated: options?.context?.isAiGenerated,
        aiProvider: options?.context?.aiProvider,
        aiModel: options?.context?.aiModel,
        aiConversationId: options?.context?.aiConversationId,
        metadata: options?.context?.metadata,
        contentRef,
        contentSize: Buffer.byteLength(pageData.content, 'utf8'),
        contentFormat,
        streamId: page.id,
        streamSeq: 0,
        changeGroupId,
        changeGroupType,
        stateHashAfter: stateHash,
      }, tx);

      return page;
    });
    deferredTrigger?.();

    return {
      success: true,
      page: toPageData(newPage),
      driveId: drive.id,
      isAIChatPage: isAIChatPage(params.type as PageTypeEnum),
    };
  },
};
