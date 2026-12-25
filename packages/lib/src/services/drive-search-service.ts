/**
 * Drive Search Service
 *
 * This service encapsulates all database operations for drive search functionality.
 * Route handlers should call these service functions rather than accessing the database directly.
 */

import { db } from '@pagespace/db/db';
import { eq, and, inArray } from '@pagespace/db/operators';
import { isSheetType } from '../sheets/sheet';
import { PageType } from '../utils/enums';
import { readSheetDocument } from '../sheets/store';
import { pages, drives, type PageTypeEnum } from '@pagespace/db/schema/core';
import { getUserAccessiblePagesInDrive, getUserDriveAccess } from '../permissions/permissions';
import { MAX_GLOB_PATTERN_LENGTH, globMatcher } from './glob-match';
import { PatternSearchError } from './pattern-search-error';
import type { AccessActor } from '../permissions/access-actor';
import { inIds } from '../db/in-ids';
import { PatternTimeoutError, pagesMatchPattern, toPostgresPattern, withPatternTimeout } from './page-pattern-search';
import { ancestorTitles, displayPath, searchablePath } from '../content/ancestor-path';

// ============================================================================
// Types
// ============================================================================

export interface DriveSearchInfo {
  hasAccess: boolean;
  drive: {
    id: string;
    slug: string | null;
    name: string;
  } | null;
}

export interface GlobSearchOptions {
  includeTypes?: PageTypeEnum[];
  maxResults?: number;
  /** The pages the caller can view in the drive; defaults to the actor's own. Routes
   * serving scoped MCP tokens pass the token's. */
  viewablePageIds?: ReadonlySet<string>;
}

export interface GlobSearchResult {
  pageId: string;
  title: string;
  type: string;
  semanticPath: string;
  matchedOn: 'path' | 'title';
}

export interface GlobSearchResponse {
  driveSlug: string | null;
  pattern: string;
  results: GlobSearchResult[];
  totalResults: number;
  summary: string;
  stats: {
    totalPagesScanned: number;
    matchingPages: number;
    documentTypes: string[];
    matchTypes: {
      path: number;
      title: number;
    };
  };
  nextSteps: string[];
}

export interface RegexSearchOptions {
  searchIn?: 'content' | 'title' | 'both';
  maxResults?: number;
  /** The pages the caller can view in the drive; defaults to the actor's own. Routes
   * serving scoped MCP tokens pass the token's. */
  viewablePageIds?: ReadonlySet<string>;
}

export interface RegexSearchResult {
  pageId: string;
  title: string;
  type: string;
  semanticPath: string;
  matchingLines: Array<{ lineNumber: number; content: string }>;
  totalMatches: number;
}

export interface RegexSearchResponse {
  driveSlug: string | null;
  pattern: string;
  searchIn: string;
  results: RegexSearchResult[];
  totalResults: number;
  summary: string;
  stats: {
    pagesScanned: number;
    pagesWithAccess: number;
    documentTypes: string[];
  };
  nextSteps: string[];
}

/**
 * Security constants for regex search to prevent ReDoS attacks.
 *
 * MAX_REGEX_PATTERN_LENGTH: Limits user input length to bound worst-case matching time.
 * REGEX_META_CHARS: Identifies patterns containing regex metacharacters; only literal
 *   patterns are safe for JavaScript-side line extraction.
 */
const MAX_REGEX_PATTERN_LENGTH = 500;
const MAX_REGEX_RESULTS = 100;
const MAX_REGEX_LINE_PREVIEWS = 5;
const MAX_REGEX_LINE_CONTENT_LENGTH = 200;
const REGEX_META_CHARS = /[\\^$.*+?()[\]{}|]/;

// ============================================================================
// Service Functions
// ============================================================================

/**
 * Check if user has access to a drive and get drive info for search
 */
export async function checkDriveAccessForSearch(
  driveId: string,
  actor: AccessActor
): Promise<DriveSearchInfo> {
  // Check drive access
  const hasAccess = await getUserDriveAccess(actor, driveId);

  if (!hasAccess) {
    return { hasAccess: false, drive: null };
  }

  // Get drive info
  const [drive] = await db
    .select({ id: drives.id, slug: drives.slug, name: drives.name })
    .from(drives)
    .where(eq(drives.id, driveId));

  if (!drive) {
    return { hasAccess: true, drive: null };
  }

  return {
    hasAccess: true,
    drive: {
      id: drive.id,
      slug: drive.slug,
      name: drive.name,
    },
  };
}

/**
 * Perform glob search on pages in a drive
 */
export async function globSearchPages(
  driveId: string,
  actor: AccessActor,
  pattern: string,
  driveSlug: string | null,
  options: GlobSearchOptions = {}
): Promise<GlobSearchResponse> {
  const { includeTypes, maxResults = 100 } = options;
  const effectiveMaxResults = Math.min(maxResults, 200);

  const noAnswer = (summary: string, nextSteps: string[]): GlobSearchResponse => ({
    driveSlug,
    pattern,
    results: [],
    totalResults: 0,
    summary,
    stats: { totalPagesScanned: 0, matchingPages: 0, documentTypes: [], matchTypes: { path: 0, title: 0 } },
    nextSteps,
  });

  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    return noAnswer(
      `Pattern too long (max ${MAX_GLOB_PATTERN_LENGTH} characters)`,
      [`Shorten your pattern to ${MAX_GLOB_PATTERN_LENGTH} characters or fewer`],
    );
  }

  const viewable = options.viewablePageIds ?? new Set(await getUserAccessiblePagesInDrive(actor, driveId));

  // Build where conditions
  const whereConditions =
    includeTypes && includeTypes.length > 0
      ? and(eq(pages.driveId, driveId), eq(pages.isTrashed, false), eq(pages.excludeFromSearch, false), inArray(pages.type, includeTypes))
      : and(eq(pages.driveId, driveId), eq(pages.isTrashed, false), eq(pages.excludeFromSearch, false));

  // Get all pages in drive
  const allPages = await db
    .select({
      id: pages.id,
      title: pages.title,
      type: pages.type,
      parentId: pages.parentId,
      position: pages.position,
    })
    .from(pages)
    .where(whereConditions);

  // Build page hierarchy with paths
  const pageMap = new Map<string, (typeof allPages)[0]>();
  const results: GlobSearchResult[] = [];

  // First pass: build page map
  for (const page of allPages) {
    pageMap.set(page.id, page);
  }

  const matches = globMatcher(pattern);
  let viewablePages = 0;

  // Second pass: build paths and check pattern
  try {
    for (const page of allPages) {
      // Check permissions
      if (!viewable.has(page.id)) continue;

      viewablePages += 1;

      // Build full path
      const titles = await ancestorTitles(page, (id) => pageMap.get(id), (ancestor) => viewable.has(ancestor.id));
      const fullPath = searchablePath(titles);
      const semanticPath = `/${driveSlug || driveId}/${displayPath(titles)}`;

      // Check if path matches pattern
      if (matches(fullPath) || matches(page.title)) {
        results.push({
          pageId: page.id,
          title: page.title,
          type: page.type,
          semanticPath,
          matchedOn: matches(fullPath) ? 'path' : 'title',
        });

        if (results.length >= effectiveMaxResults) break;
      }
    }
  } catch (error) {
    if (error instanceof PatternSearchError) return noAnswer(error.message, error.nextSteps);
    throw error;
  }

  // Sort results by path for better organization
  results.sort((a, b) => a.semanticPath.localeCompare(b.semanticPath));

  return {
    driveSlug,
    pattern,
    results,
    totalResults: results.length,
    summary: `Found ${results.length} page${results.length === 1 ? '' : 's'} matching pattern "${pattern}"`,
    stats: {
      totalPagesScanned: viewablePages,
      matchingPages: results.length,
      documentTypes: [...new Set(results.map((r) => r.type))],
      matchTypes: {
        path: results.filter((r) => r.matchedOn === 'path').length,
        title: results.filter((r) => r.matchedOn === 'title').length,
      },
    },
    nextSteps:
      results.length > 0
        ? [
          'Use read_page with the pageId to examine content',
          'Use the semantic paths to understand the structure',
          'Consider using regex_search for content-based searching',
        ]
        : [
          'Try a broader pattern (e.g., "**/*" for all pages)',
          'Check if your pattern syntax is correct',
          'Verify the pages exist with list_pages',
        ],
  };
}

type PathPage = { id: string; title: string; parentId: string | null; isTrashed: boolean };

function isLiteralRegexPattern(pattern: string): boolean {
  return !REGEX_META_CHARS.test(pattern);
}

function buildPatternErrorResponse(
  error: PatternSearchError,
  driveSlug: string | null,
  pattern: string,
  searchIn: 'content' | 'title' | 'both'
): RegexSearchResponse {
  return {
    driveSlug,
    pattern,
    searchIn,
    results: [],
    totalResults: 0,
    summary: error.message,
    stats: {
      pagesScanned: 0,
      pagesWithAccess: 0,
      documentTypes: [],
    },
    nextSteps: error.nextSteps,
  };
}

function extractLiteralMatchingLines(
  content: string,
  literalPattern: string
): { matchingLines: Array<{ lineNumber: number; content: string }>; totalMatches: number } {
  if (literalPattern.length === 0) {
    return { matchingLines: [], totalMatches: 0 };
  }

  // Case-sensitive matching to align with PostgreSQL ~ operator
  const needle = literalPattern;
  const matchingLines: Array<{ lineNumber: number; content: string }> = [];
  let totalMatches = 0;

  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.includes(needle)) {
      continue;
    }

    totalMatches += 1;
    if (matchingLines.length < MAX_REGEX_LINE_PREVIEWS) {
      matchingLines.push({
        lineNumber: index + 1,
        content: line.substring(0, MAX_REGEX_LINE_CONTENT_LENGTH),
      });
    }
  }

  return { matchingLines, totalMatches };
}

/**
 * Perform regex search on pages in a drive
 */
export async function regexSearchPages(
  driveId: string,
  actor: AccessActor,
  pattern: string,
  driveSlug: string | null,
  options: RegexSearchOptions = {}
): Promise<RegexSearchResponse> {
  const { searchIn = 'content', maxResults = 50 } = options;
  const effectiveMaxResults = Math.min(maxResults, MAX_REGEX_RESULTS);

  // Validate and limit pattern length to prevent ReDoS
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      driveSlug,
      pattern,
      searchIn,
      results: [],
      totalResults: 0,
      summary: `Pattern too long (max ${MAX_REGEX_PATTERN_LENGTH} characters)`,
      stats: { pagesScanned: 0, pagesWithAccess: 0, documentTypes: [] },
      nextSteps: [`Shorten your regex pattern to under ${MAX_REGEX_PATTERN_LENGTH} characters`],
    };
  }

  let pgPattern: string;
  try {
    pgPattern = toPostgresPattern(pattern);
  } catch (error) {
    if (error instanceof PatternSearchError) return buildPatternErrorResponse(error, driveSlug, pattern, searchIn);
    throw error;
  }

  // Named in the query, so LIMIT counts only pages the caller can view.
  const viewable = options.viewablePageIds ?? new Set(await getUserAccessiblePagesInDrive(actor, driveId));
  const whereConditions = and(
    eq(pages.driveId, driveId),
    eq(pages.isTrashed, false),
    eq(pages.excludeFromSearch, false),
    inIds(pages.id, viewable),
    pagesMatchPattern(viewable, pgPattern, searchIn),
  );

  let matchingPages: Array<{
    id: string;
    title: string;
    type: string;
    parentId: string | null;
    content: string;
  }>;

  try {
    matchingPages = await withPatternTimeout((tx) => tx
      .select({
        id: pages.id,
        title: pages.title,
        type: pages.type,
        parentId: pages.parentId,
        content: pages.content,
      })
      .from(pages)
      .where(whereConditions)
      .limit(effectiveMaxResults));
  } catch (error) {
    if (error instanceof PatternTimeoutError) {
      console.warn('[drive-search] Regex query timed out', {
        driveId,
        patternLength: pattern.length,
        searchIn,
      });
      return buildPatternErrorResponse(error, driveSlug, pattern, searchIn);
    }
    throw error;
  }

  // Only perform line previews for literal patterns to avoid user-controlled regex execution.
  const canExtractLiteralLineMatches = searchIn !== 'title' && isLiteralRegexPattern(pattern);

  const results: RegexSearchResult[] = [];
  const parents = new Map<string, PathPage | undefined>();
  const findParent = async (id: string): Promise<PathPage | undefined> => {
    if (!parents.has(id)) {
      const [parent] = await db
        .select({ id: pages.id, title: pages.title, parentId: pages.parentId, isTrashed: pages.isTrashed })
        .from(pages)
        .where(eq(pages.id, id));
      parents.set(id, parent);
    }
    return parents.get(id);
  };
  for (const page of matchingPages) {
    const titles = await ancestorTitles<PathPage>(
      { id: page.id, title: page.title, parentId: page.parentId, isTrashed: false },
      findParent,
      (ancestor) => !ancestor.isTrashed && viewable.has(ancestor.id),
    );
    const semanticPath = `/${driveSlug || driveId}/${displayPath(titles)}`;

    // Extract matching lines if searching content.
    //
    // A sheet's text is in its rows, so previewing `page.content` — empty for a
    // materialised sheet — reported "found this page, 0 matches" for exactly
    // the pages the row-aware WHERE clause was added to surface. Project the
    // sheet first so the preview describes what actually matched.
    // Projected only when the preview is actually built. Computing it
    // unconditionally streamed every row of every matching sheet and serialised
    // a whole document that a literal-free regex search then discarded — the
    // O(document) cost this design removes, reintroduced on a search request.
    const { matchingLines, totalMatches } = canExtractLiteralLineMatches
      ? extractLiteralMatchingLines(
          isSheetType(page.type as PageType)
            ? (await readSheetDocument(page.id)) ?? page.content
            : page.content,
          pattern
        )
      : { matchingLines: [], totalMatches: 0 };

    results.push({
      pageId: page.id,
      title: page.title,
      type: page.type,
      semanticPath,
      matchingLines,
      totalMatches,
    });
  }

  return {
    driveSlug,
    pattern,
    searchIn,
    results,
    totalResults: results.length,
    summary: `Found ${results.length} page${results.length === 1 ? '' : 's'} matching pattern "${pattern}"`,
    stats: {
      pagesScanned: results.length,
      pagesWithAccess: results.length,
      documentTypes: [...new Set(results.map((r) => r.type))],
    },
    nextSteps:
      results.length > 0
        ? [
          'Use read_page with the pageId to examine full content',
          'Use edit tools to modify matching pages',
          'Refine your regex pattern for more specific results',
        ]
        : [
          'Try a different pattern or search in a different location',
          'Check if the pattern syntax is correct for PostgreSQL regex',
        ],
  };
}
