import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError, getPrincipalDriveIds } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { eq, and, sql, inArray } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { sheetCellsMatchIlike } from '@pagespace/lib/sheets/search-sql';
import { sheetMatchingRowsByPage } from '@pagespace/lib/sheets/store';
import { PatternSearchError, pagesMatchPattern, toPostgresPattern, withPatternTimeout } from '@pagespace/lib/services/page-pattern-search';
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { PageType } from '@pagespace/lib/utils/enums';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { buildSearchAuditDetails } from '@pagespace/lib/audit/search-audit-details';
import { inIds } from '@pagespace/lib/db/in-ids';
import { escapeLikePattern } from '@pagespace/lib/db/like-pattern';
import { viewablePageIdsInDrives } from '@/lib/auth/viewable-pages';
import { parseBoundedIntParam } from '@/lib/utils/query-params';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const };

const NO_DRIVES = {
  message: 'Found 0 matches across 0 drives',
  nextSteps: [
    'Try a different search query',
    'Check if you have access to the expected drives',
    'Use list_drives to see available workspaces',
  ],
};

const emptyAnswer = (searchQuery: string | null, searchType: string, { message, nextSteps } = NO_DRIVES) => ({
  success: true,
  searchQuery,
  searchType,
  results: [],
  totalDrives: 0,
  totalMatches: 0,
  summary: message,
  stats: {
    drivesSearched: 0,
    drivesWithResults: 0,
    totalMatches: 0,
  },
  nextSteps,
});

/**
 * GET /api/search/multi-drive
 * Search for content across multiple drives at once
 */
export async function GET(request: Request) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const { userId } = auth;

    const { searchParams } = new URL(request.url);
    const searchQuery = searchParams.get('searchQuery');
    const searchType = searchParams.get('searchType') || 'text';
    const maxResultsPerDrive = parseBoundedIntParam(searchParams.get('maxResultsPerDrive'), {
      defaultValue: 20,
      min: 1,
      max: 50,
    });

    if (!searchQuery) {
      return NextResponse.json(
        { error: 'searchQuery parameter is required' },
        { status: 400 }
      );
    }

    if (!['text', 'regex'].includes(searchType)) {
      return NextResponse.json(
        { error: 'searchType must be "text" or "regex"' },
        { status: 400 }
      );
    }

    // Get drive IDs accessible by this principal without scanning all drives
    // (already scoped for MCP tokens).
    const scopedDriveIds = await getPrincipalDriveIds(auth);
    if (scopedDriveIds.length === 0) {
      return NextResponse.json(emptyAnswer(searchQuery, searchType));
    }

    const accessibleDrives = await db
      .select({
        id: drives.id,
        name: drives.name,
        slug: drives.slug,
      })
      .from(drives)
      .where(and(
        eq(drives.isTrashed, false),
        inArray(drives.id, scopedDriveIds)
      ));

    if (accessibleDrives.length === 0) {
      return NextResponse.json(emptyAnswer(searchQuery, searchType));
    }

    // Run one ranked query across all accessible drives, enforcing per-drive caps
    // at the database layer (no per-drive loop queries).
    const driveIds = accessibleDrives.map((drive) => drive.id);
    // Named in the query, so the caps count only pages this principal can view.
    const viewablePageIds = await viewablePageIdsInDrives(auth, driveIds);
    // Only a pattern is read as one: a backslash in a text search is a backslash.
    const match: { regex: string } | { ilike: string } = searchType === 'regex'
      ? { regex: toPostgresPattern(searchQuery) }
      : { ilike: `%${escapeLikePattern(searchQuery)}%` };
    // Sheets match on their rows as well as the column, which is empty for any
    // materialised sheet — without this every spreadsheet drops out of
    // cross-drive search by content.
    const searchCondition = 'regex' in match
      ? pagesMatchPattern(viewablePageIds, match.regex, 'both')
      : sql`(${pages.content} ILIKE ${match.ilike} OR ${pages.title} ILIKE ${match.ilike} OR ${sheetCellsMatchIlike(match.ilike)})`;

    const rankedMatches = db
      .select({
        id: pages.id,
        title: pages.title,
        type: pages.type,
        content: pages.content,
        driveId: pages.driveId,
        rowNumber: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${pages.driveId} ORDER BY ${pages.updatedAt} DESC, ${pages.id} DESC)`.as('row_number'),
      })
      .from(pages)
      .where(and(
        inArray(pages.driveId, driveIds),
        eq(pages.isTrashed, false),
        eq(pages.excludeFromSearch, false),
        inIds(pages.id, viewablePageIds),
        searchCondition
      ))
      .as('ranked_matches');

    // A pattern has a time limit; plain text needs none.
    const read = <T>(run: (exec: typeof db) => Promise<T>) => (searchType === 'regex' ? withPatternTimeout(run) : run(db));
    const rankedResults = await read(async (exec) => exec
      .select({
        id: rankedMatches.id,
        title: rankedMatches.title,
        type: rankedMatches.type,
        content: rankedMatches.content,
        driveId: rankedMatches.driveId,
      })
      .from(rankedMatches)
      .where(sql`${rankedMatches.rowNumber} <= ${maxResultsPerDrive}`));

    const driveMap = new Map(accessibleDrives.map((drive) => [drive.id, drive]));

    const results: Array<{
      driveId: string;
      driveName: string;
      driveSlug: string;
      matches: Array<{
        pageId: string;
        title: string;
        type: string;
        excerpt: string;
      }>;
      count: number;
    }> = [];

    const allSearchResults: Array<{
      page: {
        id: string;
        title: string;
        type: string;
        content: string;
      };
      driveId: string;
      driveName: string;
      driveSlug: string;
    }> = [];

    for (const page of rankedResults) {
      const drive = driveMap.get(page.driveId);
      if (!drive) continue;

      allSearchResults.push({
        page: {
          id: page.id,
          title: page.title,
          type: page.type,
          content: page.content,
        },
        driveId: drive.id,
        driveName: drive.name,
        driveSlug: drive.slug,
      });
    }

    // One query for every matching sheet's excerpt, not one per sheet — this
    // endpoint returns up to 50 results PER accessible drive, so a per-page
    // call made latency grow linearly with the number of matching spreadsheets.
    const sheetExcerpts = await read((exec) => sheetMatchingRowsByPage(
      allSearchResults
        .filter(({ page }) => isSheetType(page.type as PageType))
        .map(({ page }) => page.id),
      match,
      { limit: 3, maxChars: 150 },
      exec,
    ));

    // Group results by drive
    const driveResultsMap = new Map<string, Array<{
      pageId: string;
      title: string;
      type: string;
      excerpt: string;
    }>>();

    for (const { page, driveId } of allSearchResults) {
      if (!driveResultsMap.has(driveId)) {
        driveResultsMap.set(driveId, []);
      }

      // A sheet's text is in its rows, so the column is empty and the
      // excerpt would be blank — for a page the widened WHERE clause above
      // has just made matchable. Built from the rows that MATCHED, using the
      // same predicate: a preview of the first N rows shows nothing relevant
      // when the hit is at row 5,000 or on a later tab. Bounded, not a full
      // projection — this is a result list.
      const body = isSheetType(page.type as PageType)
        ? (sheetExcerpts.get(page.id) ?? []).map((row) => row.text).join(' · ') || page.content
        : page.content;

      driveResultsMap.get(driveId)!.push({
        pageId: page.id,
        title: page.title,
        type: page.type,
        excerpt: body.substring(0, 150) + '...',
      });
    }

    // Build final results structure
    for (const drive of accessibleDrives) {
      const driveResults = driveResultsMap.get(drive.id) || [];
      if (driveResults.length > 0) {
        results.push({
          driveId: drive.id,
          driveName: drive.name,
          driveSlug: drive.slug,
          matches: driveResults,
          count: driveResults.length,
        });
      }
    }

    const totalMatches = results.reduce((sum, r) => sum + r.count, 0);

    loggers.api.info('Multi-drive search completed', {
      searchQuery,
      searchType,
      resultCount: totalMatches,
      driveCount: results.length,
      userId
    });

    auditRequest(request, { eventType: 'data.read', userId, resourceType: 'search', resourceId: '*', details: buildSearchAuditDetails({ resultCount: totalMatches, source: 'multi-drive', searchType }) });

    return NextResponse.json({
      success: true,
      searchQuery,
      searchType,
      results,
      totalDrives: results.length,
      totalMatches,
      summary: `Found ${totalMatches} matches across ${results.length} drive${results.length === 1 ? '' : 's'}`,
      stats: {
        drivesSearched: accessibleDrives.length,
        drivesWithResults: results.length,
        totalMatches,
      },
      nextSteps: results.length > 0 ? [
        'Use read_page with specific pageIds to examine content',
        'Focus on a specific drive for more detailed search',
        'Use regex_search or glob_search for more precise patterns',
      ] : [
        'Try a different search query',
        'Check if you have access to the expected drives',
        'Use list_drives to see available workspaces',
      ]
    });

  } catch (error) {
    // Answered as the drive's own search answers it: nothing found, and why.
    if (error instanceof PatternSearchError) {
      return NextResponse.json(emptyAnswer(new URL(request.url).searchParams.get('searchQuery'), 'regex', error));
    }
    loggers.api.error('Error in multi-drive search:', error as Error);
    return NextResponse.json(
      { error: 'Multi-drive search failed' },
      { status: 500 }
    );
  }
}
