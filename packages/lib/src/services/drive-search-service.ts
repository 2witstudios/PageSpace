/**
 * Drive Search Service
 *
 * This service encapsulates all database operations for drive search functionality.
 * Route handlers should call these service functions rather than accessing the database directly.
 */

import { db } from '@pagespace/db/db';
import { eq, and, inArray, sql } from '@pagespace/db/operators';
import { sheetCellsMatchRegex } from '../sheets/search-sql';
import { isSheetType } from '../sheets/sheet';
import { PageType } from '../utils/enums';
import { readSheetDocument } from '../sheets/store';
import { pages, drives, type PageTypeEnum } from '@pagespace/db/schema/core';
import { getUserAccessLevel, getUserDriveAccess } from '../permissions/permissions';
import type { AccessActor } from '../permissions/access-actor';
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
  /** Per-result view predicate; defaults to the user-level check. Routes
   * serving scoped MCP tokens inject the token's own page access. */
  authorizeView?: (pageId: string) => Promise<boolean>;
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
  /** Per-result view predicate; defaults to the user-level check. Routes
   * serving scoped MCP tokens inject the token's own page access. */
  authorizeView?: (pageId: string) => Promise<boolean>;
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
 * REGEX_QUERY_TIMEOUT_MS: PostgreSQL statement timeout to abort runaway regex queries.
 *   Set to 3 seconds as a balance between allowing complex legitimate searches and
 *   preventing denial-of-service from pathological patterns.
 * REGEX_META_CHARS: Identifies patterns containing regex metacharacters; only literal
 *   patterns are safe for JavaScript-side line extraction.
 */
const MAX_REGEX_PATTERN_LENGTH = 500;
const MAX_REGEX_RESULTS = 100;
const MAX_REGEX_LINE_PREVIEWS = 5;
const MAX_REGEX_LINE_CONTENT_LENGTH = 200;
const REGEX_QUERY_TIMEOUT_MS = '3000';
const POSTGRES_STATEMENT_TIMEOUT_CODE = '57014';
const REGEX_META_CHARS = /[\\^$.*+?()[\]{}|]/;

/** The caller's view predicate, asked once per page: pages under one folder share their ancestors. */
function viewOnce(
  actor: AccessActor,
  authorizeView: ((pageId: string) => Promise<boolean>) | undefined,
): (pageId: string) => Promise<boolean> {
  const ask = authorizeView ?? (async (pageId: string) => (await getUserAccessLevel(actor, pageId))?.canView ?? false);
  const answers = new Map<string, Promise<boolean>>();
  return (pageId) => {
    const answer = answers.get(pageId) ?? ask(pageId);
    answers.set(pageId, answer);
    return answer;
  };
}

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
 * Convert glob pattern to regex
 */
function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape regex special chars except * and ?
    .replace(/\*/g, '.*') // * matches any characters
    .replace(/\?/g, '.'); // ? matches single character
  return new RegExp(`^${escaped}$`, 'i');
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
  const authorizeView = viewOnce(actor, options.authorizeView);
  const effectiveMaxResults = Math.min(maxResults, 200);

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

  const pathRegex = globToRegex(pattern);
  let viewablePages = 0;

  // Second pass: build paths and check pattern
  for (const page of allPages) {
    // Check permissions
    if (!(await authorizeView(page.id))) continue;

    viewablePages += 1;

    // Build full path
    const titles = await ancestorTitles(page, (id) => pageMap.get(id), (ancestor) => authorizeView(ancestor.id));
    const fullPath = searchablePath(titles);
    const semanticPath = `/${driveSlug || driveId}/${displayPath(titles)}`;

    // Check if path matches pattern
    if (pathRegex.test(fullPath) || pathRegex.test(page.title)) {
      results.push({
        pageId: page.id,
        title: page.title,
        type: page.type,
        semanticPath,
        matchedOn: pathRegex.test(fullPath) ? 'path' : 'title',
      });

      if (results.length >= effectiveMaxResults) break;
    }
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

function isRegexQueryTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code === POSTGRES_STATEMENT_TIMEOUT_CODE) {
    return true;
  }

  return typeof candidate.message === 'string'
    && candidate.message.toLowerCase().includes('statement timeout');
}

function isLiteralRegexPattern(pattern: string): boolean {
  return !REGEX_META_CHARS.test(pattern);
}

function buildRegexTimeoutResponse(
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
    summary: 'Regex search timed out. Try a simpler pattern.',
    stats: {
      pagesScanned: 0,
      pagesWithAccess: 0,
      documentTypes: [],
    },
    nextSteps: [
      'Use a less complex regex pattern',
      `Keep patterns short (under ${MAX_REGEX_PATTERN_LENGTH} characters)`,
      'Narrow your search scope with searchIn=title',
    ],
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
  const authorizeView = viewOnce(actor, options.authorizeView);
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

  // Create regex for PostgreSQL - escape backslashes but preserve regex shortcuts
  const pgPattern = pattern.replace(/\\(?![dDwWsSbBntrvfAZzGQE])/g, '\\\\');

  // A sheet's text is in its rows, not in `pages.content`.
  //
  // Once a sheet is materialised its content column is empty, so a regex over
  // that column alone silently drops every spreadsheet out of search — the
  // pages most likely to contain the string somebody is looking for.
  //
  // Matched per CELL, not against `cells::text`. Running the regex over the raw
  // JSON matched structural text (`raw`, `value`, `format`, `bold`), missed any
  // search containing a quote or backslash because the data is JSON-escaped in
  // there, and made anchors meaningless — `^Total` could never match, since the
  // whole row is one string. Expanding to cell values makes the pattern mean
  // what the person typing it expects.
  //
  // It remains a sequential scan; a searchable projection is the eventual fix.
  const sheetContentMatch = sheetCellsMatchRegex(pgPattern);

  const contentMatch = sql`(${pages.content} ~ ${pgPattern} OR ${sheetContentMatch})`;

  const regexCondition = searchIn === 'content'
    ? contentMatch
    : searchIn === 'title'
      ? sql`${pages.title} ~ ${pgPattern}`
      : sql`(${contentMatch} OR ${pages.title} ~ ${pgPattern})`;

  const whereConditions = and(
    eq(pages.driveId, driveId),
    eq(pages.isTrashed, false),
    eq(pages.excludeFromSearch, false),
    regexCondition,
  );

  let matchingPages: Array<{
    id: string;
    title: string;
    type: string;
    parentId: string | null;
    content: string;
  }>;

  try {
    matchingPages = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${REGEX_QUERY_TIMEOUT_MS}, true)`
      );
      return tx
        .select({
          id: pages.id,
          title: pages.title,
          type: pages.type,
          parentId: pages.parentId,
          content: pages.content,
        })
        .from(pages)
        .where(whereConditions)
        .limit(effectiveMaxResults);
    });
  } catch (error) {
    if (isRegexQueryTimeoutError(error)) {
      console.warn('[drive-search] Regex query timed out', {
        driveId,
        patternLength: pattern.length,
        searchIn,
      });
      return buildRegexTimeoutResponse(driveSlug, pattern, searchIn);
    }
    throw error;
  }

  // Only perform line previews for literal patterns to avoid user-controlled regex execution.
  const canExtractLiteralLineMatches = searchIn !== 'title' && isLiteralRegexPattern(pattern);

  // Filter by permissions and build results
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
    if (!(await authorizeView(page.id))) continue;

    const titles = await ancestorTitles<PathPage>(
      { id: page.id, title: page.title, parentId: page.parentId, isTrashed: false },
      findParent,
      async (ancestor) => !ancestor.isTrashed && (await authorizeView(ancestor.id)),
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
