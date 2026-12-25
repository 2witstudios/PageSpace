import { NextRequest, NextResponse } from 'next/server';
import { buildTree, pageTreeColumns, toTreeNodes, type PageTreeColumn } from '@pagespace/lib/content/tree-utils';
import { UNNAMED_PAGE_TITLE } from '@pagespace/lib/content/ancestor-path';
import { db } from '@pagespace/db/db'
import { and, eq, inArray, asc, sql, isNotNull } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core'
import { explainSignInRefusal, getUserAccessiblePagesInDrive } from '@pagespace/lib/permissions/permissions';
import { canAdministerDrive } from '@pagespace/lib/permissions/drive-relationship';
import { loadDriveRelationship } from '@pagespace/lib/permissions/drive-relationship-loader';
import { taskItems } from '@pagespace/db/schema/tasks';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authenticateRequestWithOptions, isAuthError, checkMCPDriveScope, isScopedMCPAuth, getPrincipalAccessiblePagesInDrive } from '@/lib/auth';
import { jsonResponse } from '@pagespace/lib/utils/api-utils';
import { actorFromAuth, orgSignInRequiredResponse } from '@/lib/auth/request-actor';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: false };

// Cutoff date for unread indicators on never-viewed pages
// For pages the user has never viewed, only show as unread if there's activity after this date
// This prevents overwhelming users with indicators on old content they've never seen
const UNREAD_INDICATOR_CUTOFF_DATE = new Date('2026-02-03T00:00:00.000Z');

type TreeRow = Pick<typeof pages.$inferSelect, PageTreeColumn>;
type PlaceColumn = 'id' | 'title' | 'type' | 'parentId' | 'position' | 'driveId' | 'isPrivate' | 'isTrashed';
/** A placeholder has only the columns that place it in the tree: no dates and no file facts. */
type DriveTreePage = Pick<TreeRow, PlaceColumn> & Partial<Omit<TreeRow, PlaceColumn>> & { placeholder?: true };

/** An ancestor the caller can't open, holding the place of the pages below it: where it sits and nothing about it. */
const placeholderPage = (driveId: string, row: { id: string; parentId: string | null; position: number }): DriveTreePage => ({
  id: row.id,
  parentId: row.parentId,
  position: row.position,
  driveId,
  title: UNNAMED_PAGE_TITLE,
  type: 'FOLDER',
  isPrivate: false,
  isTrashed: false,
  placeholder: true,
});

async function getPermittedPages(driveId: string, actor: AccessActor): Promise<DriveTreePage[]> {
  // The canonical page set: the org-aware membership (with its custom or default role), private
  // pages, and live explicit grants. Never a drive_members read of this route's own.
  const permittedPageIds = await getUserAccessiblePagesInDrive(actor, driveId);

  if (permittedPageIds.length === 0) {
    return [];
  }

  // Also get ancestor pages for tree structure
  const ancestorsQuery = await db.execute(sql`
    WITH RECURSIVE ancestors AS (
      SELECT id, "parentId"
      FROM pages
      WHERE id IN ${permittedPageIds} AND "isTrashed" = false
      UNION
      SELECT p.id, p."parentId"
      FROM pages p
      JOIN ancestors a ON p.id = a."parentId"
      WHERE p."isTrashed" = false
    )
    SELECT p.id, p."parentId", p.position FROM pages p JOIN ancestors a ON a.id = p.id;
  `);
  const permitted = new Set(permittedPageIds);
  const placeholders = (ancestorsQuery.rows as { id: string; parentId: string | null; position: number }[])
    .filter((row) => !permitted.has(row.id))
    .map((row) => placeholderPage(driveId, row));

  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const rows: DriveTreePage[] = await db.query.pages.findMany({
    columns: pageTreeColumns,
    where: and(
      inArray(pages.id, permittedPageIds),
      eq(pages.isTrashed, false)
    ),
    orderBy: [asc(pages.position)],
  });
  return [...rows, ...placeholders].sort((a, b) => a.position - b.position);
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ driveId: string }> }
) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) {
    return auth.error;
  }

  const { driveId } = await context.params;

  // Check MCP token scope before drive access
  const scopeError = checkMCPDriveScope(auth, driveId);
  if (scopeError) return scopeError;

  const userId = auth.userId;

  // ls-mode query params
  const { searchParams } = new URL(request.url);
  const lsMode = searchParams.get('ls') === 'true';
  const lsParentId = searchParams.get('parentId') ?? null;
  const lsRecursive = searchParams.get('recursive') === 'true';

  try {
    // Find drive by id, but don't scope to owner yet
    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
    });

    if (!drive) {
      return NextResponse.json({ error: 'Drive not found' }, { status: 404 });
    }

    let pageResults: DriveTreePage[];

    if (isScopedMCPAuth(auth)) {
      // A scoped MCP token is its own drive member — list the pages the TOKEN's
      // role can see, not the owning user's.
      const accessible = await getPrincipalAccessiblePagesInDrive(auth, driveId);
      const accessibleIds = new Set(accessible.map(p => p.id));
      // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
      const allPages = await db.query.pages.findMany({
        columns: pageTreeColumns,
        where: and(
          eq(pages.driveId, drive.id),
          eq(pages.isTrashed, false)
        ),
        orderBy: [asc(pages.position)],
      });
      pageResults = allPages.filter(p => accessibleIds.has(p.id));
    } else {
      // The drive's lead or an effective ADMIN (the org-aware membership) gets every page
      if (canAdministerDrive(await loadDriveRelationship(actorFromAuth(auth), drive))) {
        // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
        pageResults = await db.query.pages.findMany({
          columns: pageTreeColumns,
          where: and(
            eq(pages.driveId, drive.id),
            eq(pages.isTrashed, false)
          ),
          orderBy: [asc(pages.position)],
        });
      } else {
        // If user does not own the drive and is not an admin, fetch only permitted pages and their ancestors
        pageResults = await getPermittedPages(drive.id, actorFromAuth(auth));
      }
    }

    // A drive the person holds whose org refuses this credential lists as nothing; say why instead of an empty tree,
    // so the client can ask them to sign in again (SEC-2/3). Null for a drive they never held: the empty list stands.
    if (pageResults.length === 0) {
      const code = await explainSignInRefusal(actorFromAuth(auth), drive.id);
      if (code) return orgSignInRequiredResponse(code);
    }

    // Get task-linked page IDs scoped to this drive (task pages are children of task list pages)
    const taskLinkedPageIds = await db.selectDistinct({ pageId: taskItems.pageId })
      .from(taskItems)
      .innerJoin(pages, eq(pages.id, taskItems.pageId))
      .where(and(
        isNotNull(taskItems.pageId),
        eq(pages.driveId, drive.id)
      ));
    const placeholderIds = new Set(pageResults.filter(p => p.placeholder).map(p => p.id));
    const taskLinkedSet = new Set(taskLinkedPageIds.map(t => t.pageId).filter(id => !placeholderIds.has(id)));

    // ── ls-mode: flat list of direct children (or full subtree) ──────────────
    if (lsMode) {
      const pageMap = new Map(pageResults.map(p => [p.id, p]));

      // Use !== null so empty-string parentId (from ?parentId=) is caught, not treated as root
      if (lsParentId !== null && !pageMap.has(lsParentId)) {
        return NextResponse.json({ error: 'parentId not found or not accessible' }, { status: 404 });
      }

      // Walk parent chain to build breadcrumb — visited set guards against corrupt cycles
      const buildBreadcrumb = (id: string | null): { id: string; title: string }[] => {
        if (!id) return [];
        const crumbs: { id: string; title: string }[] = [];
        const visited = new Set<string>();
        let current = pageMap.get(id);
        while (current) {
          if (visited.has(current.id)) break;
          visited.add(current.id);
          crumbs.unshift({ id: current.id, title: current.title });
          current = current.parentId ? pageMap.get(current.parentId) : undefined;
        }
        return crumbs;
      };

      const buildLocation = (id: string | null, visited = new Set<string>()): string => {
        if (!id) return `/${drive.slug}`;
        if (visited.has(id)) return `/${drive.slug}`;
        visited.add(id);
        const page = pageMap.get(id);
        if (!page) return `/${drive.slug}`;
        return `${buildLocation(page.parentId, visited)}/${page.title}`;
      };

      interface LsPage {
        id: string;
        title: string;
        type: string;
        hasChildren: boolean;
        isTaskLinked: boolean;
      }

      let resultPages: LsPage[];

      if (!lsRecursive) {
        const children = pageResults.filter(p => p.parentId === lsParentId);
        resultPages = children.map(p => ({
          id: p.id,
          title: p.title,
          type: p.type,
          hasChildren: pageResults.some(c => c.parentId === p.id),
          isTaskLinked: taskLinkedSet.has(p.id),
        }));
      } else {
        const collectSubtree = (startParentId: string | null, visited = new Set<string>()): LsPage[] => {
          const result: LsPage[] = [];
          if (startParentId !== null) {
            if (visited.has(startParentId)) return result;
            visited.add(startParentId);
          }
          const children = pageResults.filter(p => p.parentId === startParentId);
          for (const p of children) {
            result.push({
              id: p.id,
              title: p.title,
              type: p.type,
              hasChildren: pageResults.some(c => c.parentId === p.id),
              isTaskLinked: taskLinkedSet.has(p.id),
            });
            result.push(...collectSubtree(p.id, visited));
          }
          return result;
        };
        resultPages = collectSubtree(lsParentId);
      }

      const breadcrumb = buildBreadcrumb(lsParentId);
      const location = lsParentId ? buildLocation(lsParentId) : `/${drive.slug}`;

      auditRequest(request, { eventType: 'data.read', userId, resourceType: 'drive_page_tree', resourceId: driveId, details: { action: 'list_pages_ls', count: resultPages.length } });
      return jsonResponse({
        mode: 'ls',
        driveName: drive.name,
        driveSlug: drive.slug,
        location,
        breadcrumb,
        pages: resultPages,
        count: resultPages.length,
        totalInDrive: pageResults.length,
      });
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Query activity logs to find pages with changes by OTHER users or AI since last view
    // This is more accurate than comparing updatedAt because:
    // 1. It excludes the current user's own edits (you don't need to be notified about your own changes)
    // 2. It properly tracks AI edits via isAiGenerated flag
    const pageIds = pageResults.filter(p => !p.placeholder).map(p => p.id);
    const pagesWithActivityChanges = new Set<string>();

    if (pageIds.length > 0) {
      // Single efficient query using a CTE to find pages with unread changes
      // For viewed pages: check for activity after viewedAt by others/AI
      // For never-viewed pages: check for activity after cutoff date by others/AI
      // Build PostgreSQL array literal - Drizzle's sql template interpolates arrays as records,
      // so we need to construct the array explicitly with sql.join
      const pageIdsArrayLiteral = sql`ARRAY[${sql.join(pageIds.map(id => sql`${id}::text`), sql`, `)}]`;
      const unreadPagesResult = await db.execute(sql`
        WITH page_cutoffs AS (
          -- Get the cutoff timestamp for each page (viewedAt if viewed, cutoff date if not)
          SELECT
            p.id as page_id,
            COALESCE(upv."viewedAt", ${UNREAD_INDICATOR_CUTOFF_DATE}::timestamp) as cutoff_time
          FROM unnest(${pageIdsArrayLiteral}) as p(id)
          LEFT JOIN user_page_views upv ON upv."pageId" = p.id AND upv."userId" = ${userId}
        )
        SELECT DISTINCT pc.page_id
        FROM page_cutoffs pc
        JOIN activity_logs al ON al."pageId" = pc.page_id
        WHERE al."resourceType" = 'page'
          AND al.operation IN ('create', 'update')
          AND al.timestamp > pc.cutoff_time
          AND (
            al."userId" IS NULL                    -- system/unknown actor
            OR al."userId" != ${userId}            -- different user
            OR al."isAiGenerated" = true           -- AI edit (even if triggered by current user - should review)
            OR al.metadata->>'source' = 'mcp'     -- MCP-created (external tool, user hasn't viewed it)
          )
      `);

      for (const row of unreadPagesResult.rows as { page_id: string }[]) {
        pagesWithActivityChanges.add(row.page_id);
      }
    }

    const pageTree = buildTree(toTreeNodes(pageResults, {
      taskLinkedIds: taskLinkedSet,
      changedIds: pagesWithActivityChanges,
    }));
    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'drive_page_tree', resourceId: driveId, details: { action: 'list_pages', count: pageResults.length } });
    return jsonResponse(pageTree);
  } catch (error) {
    loggers.api.error('Error fetching pages:', error as Error);
    return NextResponse.json(
      { error: 'Failed to fetch pages' },
      { status: 500 }
    );
  }
}
