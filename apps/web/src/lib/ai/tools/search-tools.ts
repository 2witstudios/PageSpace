import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db'
import { eq, and, ne, or, sql, inArray, asc } from '@pagespace/db/operators'
import { ancestorTitles, displayPath, searchablePath } from '@pagespace/lib/content/ancestor-path';
import { inIds } from '@pagespace/lib/db/in-ids';
import { escapeLikePattern } from '@pagespace/lib/db/like-pattern';
import { pages, drives } from '@pagespace/db/schema/core';
import { sheetCellsMatchIlike } from '@pagespace/lib/sheets/search-sql';
import { sheetMatchingRowsByPage, type MatchingRowText } from '@pagespace/lib/sheets/store';
import { PatternSearchError, PatternTimeoutError, pageLinesMatchingPattern, pagesMatchPattern, toPostgresPattern, withPatternTimeout, type PageMatchingLines } from '@pagespace/lib/services/page-pattern-search';
import { isSheetType } from '@pagespace/lib/sheets/sheet';
import { MAX_GLOB_PATTERN_LENGTH, globMatcher } from '@pagespace/lib/services/glob-match';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { getActorAccessiblePagesInDrive, canActorAccessDrive, isRunLimitedToDrives, ownRunConversationOn, toolActor } from './actor-permissions';
import { closedImagoPagesAmong } from '../core/imago-chat-access';
import { accessibleConversations } from '@pagespace/lib/permissions/accessible-conversations';
import type { ToolExecutionContext } from '../core/types';
import { resolveDriveScope } from './drive-context-defaults';
import { PageType } from '@pagespace/lib/utils/enums';

/** Reads matching lines; null when the pattern ran out of time, so the pages it matched can still be answered. */
async function readLines<T>(read: (tx: typeof db) => Promise<T>): Promise<T | null> {
  try {
    return await withPatternTimeout(read);
  } catch (error) {
    if (error instanceof PatternTimeoutError) return null;
    throw error;
  }
}

export const searchTools = {
  /**
   * Search page content and conversations using regular expressions
   */
  regex_search: tool({
    description: 'Search page content and conversation messages using regular expression patterns. Searches both documents and conversations by default. Returns matches with IDs, titles, and context for reference. Also use to recover earlier tool results or conversation context that has been condensed or elided from the active context window.',
    inputSchema: z.object({
      driveId: z.string().optional().describe('The unique ID of the drive to search in. Omit to search the workspace currently in view (see LOCATION context).'),
      pattern: z.string().describe('Regular expression pattern to search for (e.g., "TODO.*urgent", "\\d{4}-\\d{2}-\\d{2}", "deprecated.*API")'),
      searchIn: z.enum(['content', 'title', 'both']).default('content').describe('Where to search: content only, title only, or both'),
      maxResults: z.number().optional().default(50).describe('Maximum number of results to return'),
      contentTypes: z.array(z.enum(['documents', 'conversations'])).optional().default(['documents', 'conversations']).describe('What content to search: documents, conversations, or both'),
    }),
    execute: async ({ driveId: driveIdArg, pattern, searchIn, maxResults = 50, contentTypes = ['documents', 'conversations'] }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      const { driveId, scopeSource } = resolveDriveScope(driveIdArg, context as ToolExecutionContext);

      try {
        // Validate regex pattern to prevent ReDoS attacks
        const MAX_PATTERN_LENGTH = 200;
        if (pattern.length > MAX_PATTERN_LENGTH) {
          throw new Error(`Pattern too long (max ${MAX_PATTERN_LENGTH} characters)`);
        }

        // Validate pattern is a valid regex (also catches syntax errors early)
        try {
          new RegExp(pattern);
        } catch (e) {
          throw new Error(`Invalid regex pattern: ${(e as Error).message}`);
        }

        if (!await canActorAccessDrive(context as ToolExecutionContext, driveId)) {
          throw new Error('You don\'t have access to this drive');
        }

        // Get drive info for semantic paths
        const [drive] = await db
          .select({ slug: drives.slug, name: drives.name })
          .from(drives)
          .where(eq(drives.id, driveId));

        // Named in the query, so its LIMIT counts only pages the actor can view.
        const accessiblePages = await getActorAccessiblePagesInDrive(context as ToolExecutionContext, driveId);
        const pageMap = new Map(accessiblePages.map(p => [p.id, p]));
        const isAccessible = inIds(pages.id, pageMap.keys());

        const pgPattern = toPostgresPattern(pattern);

        const whereConditions = and(
          eq(pages.driveId, driveId),
          eq(pages.isTrashed, false),
          eq(pages.excludeFromSearch, false),
          isAccessible,
          pagesMatchPattern(pageMap.keys(), pgPattern, searchIn),
        );

        const matchingPages = await withPatternTimeout((tx) => tx
          .select({
            id: pages.id,
            title: pages.title,
            type: pages.type,
            parentId: pages.parentId,
          })
          .from(pages)
          .where(whereConditions)
          .limit(maxResults));

        const results: Array<{
          pageId: string;
          title: string;
          type: string;
          semanticPath: string;
          matchingLines: Array<{ lineNumber: number; content: string }>;
          totalMatches: number;
          conversationId?: string;
          suggestedLineRange?: { start: number; end: number };
        }> = [];

        // One query for the matching lines of every page, and one for the
        // matching rows of every sheet.
        //
        // Skipped entirely when no line will be read from them — a title-only
        // search, or a call that asked for conversations and not documents.
        const readsLines = searchIn !== 'title' && contentTypes.includes('documents');
        const sheetIds = matchingPages.filter(page => isSheetType(page.type as PageType)).map(page => page.id);
        const textIds = matchingPages.filter(page => !isSheetType(page.type as PageType)).map(page => page.id);
        const [textLines, sheetExcerpts] = readsLines
          ? await Promise.all([
              readLines((tx) => pageLinesMatchingPattern(textIds, pgPattern, { limit: 5, maxChars: 200 }, tx)),
              // Bounded at 50 rather than the 5 the list shows, so
              // `totalMatches` is not silently pinned to the display cap.
              readLines((tx) => sheetMatchingRowsByPage(sheetIds, { regex: pgPattern }, { limit: 50 }, tx)),
            ])
          : [new Map<string, PageMatchingLines>(), new Map<string, MatchingRowText[]>()];
        const linesLeftOut = textLines === null || sheetExcerpts === null;

        // Search documents if requested
        if (contentTypes.includes('documents')) {
          for (const page of matchingPages) {
            // Build semantic path using in-memory page map
            const pathParts = [drive.slug || driveId];
            const parentChain: string[] = [];

            // Build parent chain using in-memory map (no DB queries)
            let currentPageId = page.parentId;
            while (currentPageId) {
              const parentPage = pageMap.get(currentPageId);
              if (parentPage) {
                parentChain.unshift(parentPage.title);
                currentPageId = parentPage.parentId;
              } else {
                break;
              }
            }

            const semanticPath = `/${[...pathParts, ...parentChain, page.title].join('/')}`;

            let matchingLines: Array<{ lineNumber: number; content: string }> = [];
            let totalMatches = 0;
            if (isSheetType(page.type as PageType)) {
              // Quote the rows that MATCHED, found by the same predicate
              // that made the page a hit.
              //
              // A sheet's text is in its rows, so its page content is empty
              // and a spreadsheet came back as a hit with a blank excerpt.
              // A bounded preview does not fix that either: a match at row
              // 5,000, on a later tab, or past the character cap falls
              // outside the preview, and the result still reports zero
              // matching lines for a page the database says matched.
              const rows = sheetExcerpts?.get(page.id) ?? [];
              // The spreadsheet row number, not an offset into a preview.
              matchingLines = rows.slice(0, 5).map((row) => ({ lineNumber: row.rowIndex + 1, content: row.text }));
              totalMatches = rows.length;
            } else {
              const found = textLines?.get(page.id);
              matchingLines = found?.lines ?? [];
              totalMatches = found?.total ?? 0;
            }

            results.push({
              pageId: page.id,
              title: page.title,
              type: page.type,
              semanticPath,
              matchingLines, // The first 5
              totalMatches,
            });
          }
        }

        // Search conversations if requested (skip when searchIn='title' since messages don't have titles)
        if (contentTypes.includes('conversations') && searchIn !== 'title') {
          // Get all AI_CHAT pages in the drive that user has access to
          const agentPages = accessiblePages.filter(p => p.type === 'AI_CHAT');
          const closed = await closedImagoPagesAmong(isRunLimitedToDrives(context as ToolExecutionContext), agentPages.map(p => p.id));
          // A workflow that runs Imago still searches the one chat it works in.
          const ownChat = agentPages.filter(p => closed.has(p.id)).map(p => ownRunConversationOn(context as ToolExecutionContext, p.id)).find(Boolean);
          const aiChatPages = agentPages.filter(p => !closed.has(p.id));

          if (aiChatPages.length > 0 || ownChat) {
            const aiChatPageIds = aiChatPages.map(p => p.id);

            // Search conversation messages.
            //
            // Reads the unified `messages` table since the message-table merge
            // (epic "Agent-Session Single Source of Truth", Phase 4 / D6).
            // Page scope comes from the JOIN — `conversations.type = 'page'`
            // AND `conversations.contextId = <pageId>` — not from
            // `messages.pageId`: `contextId` is the end-state authority and is
            // indexed (`conversations_context_id_idx`), while `messages.pageId`
            // is transitional and dropped at the contract PR.
            const inTheseChats = and(
              eq(conversations.type, 'page'),
              or(inArray(conversations.contextId, aiChatPageIds), ownChat ? eq(conversations.id, ownChat) : undefined),
            )!;
            const accessible = await accessibleConversations(toolActor(context as ToolExecutionContext), inTheseChats);
            const conversationMatches = await withPatternTimeout(async (tx) => tx
              .select({
                id: messages.id,
                pageId: sql<string>`${conversations.contextId}`,
                conversationId: messages.conversationId,
                content: messages.content,
                createdAt: messages.createdAt,
              })
              .from(messages)
              .innerJoin(conversations, eq(conversations.id, messages.conversationId))
              .where(and(
                inTheseChats,
                eq(messages.isActive, true),
                // In the query, so the limit and every count cover only conversations the actor may open; and a CASE,
                // so the pattern runs on their messages only.
                sql`CASE WHEN ${accessible} THEN ${messages.content} ~ ${pgPattern} ELSE false END`
              ))
              .orderBy(asc(messages.createdAt), asc(messages.id))
              .limit(maxResults));

            // Group by conversation and build results
            const conversationResults = new Map<string, {
              pageId: string;
              conversationId: string;
              matches: Array<{ lineNumber: number; content: string }>;
            }>();

            // Batch fetch line numbers for all matching messages to avoid N+1 queries
            // Collect unique conversation IDs and page IDs from matches
            const matchingConversationIds = [...new Set(conversationMatches.map(m => m.conversationId))];
            const matchingPageIds = [...new Set(conversationMatches.map(m => m.pageId))];

            // Fetch all messages for matched conversations with row numbers in a single query
            // Partition by BOTH pageId and conversationId to ensure line numbers are scoped correctly
            // (conversationId could theoretically be reused across different pages)
            const allConvMessages = matchingConversationIds.length > 0
              ? await db
                  .select({
                    id: messages.id,
                    pageId: sql<string>`${conversations.contextId}`,
                    conversationId: messages.conversationId,
                    lineNumber: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${conversations.contextId}, ${messages.conversationId} ORDER BY ${messages.createdAt}, ${messages.id})`.as('line_number'),
                  })
                  .from(messages)
                  .innerJoin(conversations, eq(conversations.id, messages.conversationId))
                  .where(and(
                    eq(conversations.type, 'page'),
                    inArray(conversations.contextId, matchingPageIds),
                    inArray(messages.conversationId, matchingConversationIds),
                    eq(messages.isActive, true),
                    // A 'streaming' placeholder is hidden from every other reader — if it
                    // participates in this ROW_NUMBER() partition, computed line numbers shift
                    // by one relative to what the client actually displays.
                    ne(messages.status, 'streaming')
                  ))
              : [];

            // Build lookup map: messageId -> lineNumber
            const lineNumberMap = new Map(allConvMessages.map(m => [m.id, Number(m.lineNumber)]));

            for (const msg of conversationMatches) {
              const key = `${msg.pageId}:${msg.conversationId}`;
              if (!conversationResults.has(key)) {
                conversationResults.set(key, {
                  pageId: msg.pageId,
                  conversationId: msg.conversationId,
                  matches: [],
                });
              }

              // Get the line number from pre-computed map (O(1) lookup)
              const lineNumber = lineNumberMap.get(msg.id) ?? 1;

              // Extract text content
              let textContent = '';
              try {
                const parsed = JSON.parse(msg.content);
                // Prefer originalContent, then parts, then textParts (legacy)
                if (parsed.originalContent) {
                  textContent = parsed.originalContent;
                } else if (parsed.parts && Array.isArray(parsed.parts)) {
                  textContent = parsed.parts
                    .map((p: { type?: string; text?: string } | string) =>
                      typeof p === 'string' ? p : p.text || ''
                    )
                    .filter(Boolean)
                    .join('\n');
                } else {
                  textContent = parsed.textParts?.[0] || msg.content;
                }
              } catch {
                textContent = msg.content;
              }

              conversationResults.get(key)!.matches.push({
                lineNumber,
                content: textContent.substring(0, 200),
              });
            }

            // Build final conversation results
            for (const [, conv] of conversationResults) {
              const page = pageMap.get(conv.pageId);
              if (page) {
                const pathParts = [drive.slug || driveId];
                let currentPageId = page.parentId;
                const parentChain: string[] = [];
                while (currentPageId) {
                  const parentPage = pageMap.get(currentPageId);
                  if (parentPage) {
                    parentChain.unshift(parentPage.title);
                    currentPageId = parentPage.parentId;
                  } else {
                    break;
                  }
                }
                const semanticPath = `/${[...pathParts, ...parentChain, page.title].join('/')}`;

                // Sort matches by lineNumber for deterministic results
                conv.matches.sort((a, b) => a.lineNumber - b.lineNumber);

                // Calculate suggested line range for context
                const firstMatch = conv.matches[0]?.lineNumber || 1;
                const suggestedStart = Math.max(1, firstMatch - 3);
                const suggestedEnd = firstMatch + 3;

                results.push({
                  pageId: conv.pageId,
                  title: page.title,
                  type: 'AI_CHAT',
                  semanticPath,
                  conversationId: conv.conversationId,
                  matchingLines: conv.matches.slice(0, 5),
                  totalMatches: conv.matches.length,
                  suggestedLineRange: { start: suggestedStart, end: suggestedEnd },
                });
              }
            }
          }
        }

        // Enforce maxResults on combined results (documents + conversations)
        const totalBeforeTruncation = results.length;
        const truncatedResults = results.slice(0, maxResults);
        const wasTruncated = totalBeforeTruncation > maxResults;

        return {
          success: true,
          driveSlug: drive.slug,
          searchedDrive: { id: driveId, name: drive.name },
          scopeSource,
          pattern,
          searchIn,
          contentTypes,
          results: truncatedResults,
          totalResults: truncatedResults.length,
          ...(wasTruncated && {
            truncated: true,
            totalBeforeTruncation,
          }),
          summary: (wasTruncated
            ? `Found ${truncatedResults.length} result${truncatedResults.length === 1 ? '' : 's'} matching pattern "${pattern}" (truncated from ${totalBeforeTruncation})`
            : `Found ${truncatedResults.length} result${truncatedResults.length === 1 ? '' : 's'} matching pattern "${pattern}"`)
            + (linesLeftOut ? '. Some matching lines are left out: finding them took too long. Try a simpler pattern to see them.' : ''),
          stats: {
            pagesScanned: matchingPages.length,
            documentsFound: truncatedResults.filter(r => r.type !== 'AI_CHAT').length,
            conversationsFound: truncatedResults.filter(r => r.type === 'AI_CHAT').length,
            documentTypes: [...new Set(truncatedResults.map(r => r.type))],
            searchedDocuments: contentTypes.includes('documents'),
            searchedConversations: contentTypes.includes('conversations'),
          },
          nextSteps: truncatedResults.length > 0 ? [
            'Use read_page with the pageId to examine full content',
            'Use read_conversation with conversationId for chat context',
            'Refine your regex pattern for more specific results',
          ] : [
            'Try a different pattern or search in a different location',
            'Check if the pattern syntax is correct for PostgreSQL regex',
          ]
        };
      } catch (error) {
        if (error instanceof PatternSearchError) {
          return {
            success: true,
            searchedDrive: { id: driveId },
            scopeSource,
            pattern,
            searchIn,
            contentTypes,
            results: [],
            totalResults: 0,
            summary: error.message,
            nextSteps: error.nextSteps,
          };
        }
        console.error('Error in regex search:', error);
        throw new Error(`Regex search failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),

  /**
   * Find pages using glob-style patterns
   */
  glob_search: tool({
    description: 'Find pages using glob-style patterns for titles and paths. Useful for discovering structural patterns like "README*", "*/meeting-notes/*", or "**/*.test".',
    inputSchema: z.object({
      driveId: z.string().optional().describe('The unique ID of the drive to search in. Omit to search the workspace currently in view (see LOCATION context).'),
      pattern: z.string().describe('Glob pattern to match page titles/paths (e.g., "**/README*", "docs/**/*.md", "meeting-*")'),
      // Derived from the canonical PageType enum: a hand-written list here
      // omitted FILE, so agents filtering for that page type were rejected by
      // zod before execute() ever ran (#2150).
      includeTypes: z.array(z.enum(PageType)).optional().describe('Filter by page types'),
      maxResults: z.number().optional().default(100).describe('Maximum number of results to return'),
    }),
    execute: async ({ driveId: driveIdArg, pattern, includeTypes, maxResults = 100 }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      const { driveId, scopeSource } = resolveDriveScope(driveIdArg, context as ToolExecutionContext);

      try {
        if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
          throw new Error(`Pattern too long (max ${MAX_GLOB_PATTERN_LENGTH} characters)`);
        }

        if (!await canActorAccessDrive(context as ToolExecutionContext, driveId)) {
          throw new Error('You don\'t have access to this drive');
        }

        // Get drive info
        const [drive] = await db
          .select({ slug: drives.slug, name: drives.name })
          .from(drives)
          .where(eq(drives.id, driveId));

        // Build where conditions
        const whereConditions = includeTypes && includeTypes.length > 0
          ? and(
              eq(pages.driveId, driveId),
              eq(pages.isTrashed, false),
              eq(pages.excludeFromSearch, false),
              inArray(pages.type, includeTypes)
            )
          : and(
              eq(pages.driveId, driveId),
              eq(pages.isTrashed, false),
              eq(pages.excludeFromSearch, false)
            );

        // Get all pages in drive
        const query = db
          .select({
            id: pages.id,
            title: pages.title,
            type: pages.type,
            parentId: pages.parentId,
            position: pages.position,
          })
          .from(pages)
          .where(whereConditions);

        const allPages = await query;

        // Get all accessible pages upfront to avoid N+1 queries
        const accessiblePages = await getActorAccessiblePagesInDrive(context as ToolExecutionContext, driveId);
        const accessiblePageIds = new Set(accessiblePages.map(p => p.id));

        // Build page hierarchy with paths
        const pageMap = new Map<string, (typeof allPages)[number]>();
        const results = [];

        // First pass: build page map
        for (const page of allPages) {
          pageMap.set(page.id, page);
        }

        const matches = globMatcher(pattern);

        // Second pass: build paths and check pattern
        for (const page of allPages) {
          // O(1) permission check using Set
          if (!accessiblePageIds.has(page.id)) continue;

          // Build full path
          const titles = await ancestorTitles(page, (id) => pageMap.get(id), (ancestor) => accessiblePageIds.has(ancestor.id));
          const fullPath = searchablePath(titles);
          const semanticPath = `/${drive.slug || driveId}/${displayPath(titles)}`;

          // Check if path matches pattern
          if (matches(fullPath) || matches(page.title)) {
            results.push({
              pageId: page.id,
              title: page.title,
              type: page.type,
              semanticPath,
              matchedOn: matches(fullPath) ? 'path' : 'title',
            });

            if (results.length >= maxResults) break;
          }
        }

        // Sort results by path for better organization
        results.sort((a, b) => a.semanticPath.localeCompare(b.semanticPath));

        return {
          success: true,
          driveSlug: drive.slug,
          searchedDrive: { id: driveId, name: drive.name },
          scopeSource,
          pattern,
          results,
          totalResults: results.length,
          summary: `Found ${results.length} page${results.length === 1 ? '' : 's'} matching pattern "${pattern}"`,
          stats: {
            totalPagesScanned: accessiblePageIds.size,
            matchingPages: results.length,
            documentTypes: [...new Set(results.map(r => r.type))],
            matchTypes: {
              path: results.filter(r => r.matchedOn === 'path').length,
              title: results.filter(r => r.matchedOn === 'title').length,
            }
          },
          nextSteps: results.length > 0 ? [
            'Use read_page with the pageId to examine content',
            'Use the semantic paths to understand the structure',
            'Consider using regex_search for content-based searching',
          ] : [
            'Try a broader pattern (e.g., "**/*" for all pages)',
            'Check if your pattern syntax is correct',
            'Verify the pages exist with list_pages',
          ]
        };
      } catch (error) {
        if (error instanceof PatternSearchError) {
          return {
            success: true,
            searchedDrive: { id: driveId },
            scopeSource,
            pattern,
            results: [],
            totalResults: 0,
            summary: error.message,
            nextSteps: error.nextSteps,
          };
        }
        console.error('Error in glob search:', error);
        throw new Error(`Glob search failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),

  /**
   * Search across multiple drives simultaneously
   */
  multi_drive_search: tool({
    description: 'Search for content across multiple drives at once. Automatically filters results based on user permissions.',
    inputSchema: z.object({
      searchQuery: z.string().describe('Text to search for in page content and titles'),
      searchType: z.enum(['text', 'regex']).default('text').describe('Use text for simple search, regex for pattern matching'),
      maxResultsPerDrive: z.number().optional().default(20).describe('Maximum results to return per drive'),
    }),
    execute: async ({ searchQuery, searchType, maxResultsPerDrive = 20 }, { experimental_context: context }) => {
      const userId = (context as ToolExecutionContext)?.userId;
      if (!userId) {
        throw new Error('User authentication required');
      }

      try {
        // Get all drives user has access to
        const userDrives = await db
          .selectDistinct({ 
            id: drives.id,
            name: drives.name,
            slug: drives.slug,
          })
          .from(drives)
          .where(eq(drives.isTrashed, false));

        const results = [];
        let drivesSearched = 0;

        for (const drive of userDrives) {
          if (!await canActorAccessDrive(context as ToolExecutionContext, drive.id)) continue;

          drivesSearched += 1;

          // Named in the query, so its LIMIT counts only pages the actor can view.
          const accessiblePages = await getActorAccessiblePagesInDrive(context as ToolExecutionContext, drive.id);
          const isAccessible = inIds(pages.id, accessiblePages.map(p => p.id));

          // Build search conditions
          let searchWhereConditions;
          if (searchType === 'regex') {
            const pgPattern = toPostgresPattern(searchQuery);
            searchWhereConditions = and(
              eq(pages.driveId, drive.id),
              eq(pages.isTrashed, false),
              eq(pages.excludeFromSearch, false),
              isAccessible,
              pagesMatchPattern(accessiblePages.map(p => p.id), pgPattern, 'both')
            );
          } else {
            const searchPattern = `%${escapeLikePattern(searchQuery)}%`;
            searchWhereConditions = and(
              eq(pages.driveId, drive.id),
              eq(pages.isTrashed, false),
              eq(pages.excludeFromSearch, false),
              isAccessible,
              sql`(${pages.content} ILIKE ${searchPattern} OR ${pages.title} ILIKE ${searchPattern} OR ${sheetCellsMatchIlike(searchPattern)})`
            );
          }

          // Search in this drive
          const readPages = async (exec: typeof db) => exec
            .select({
              id: pages.id,
              title: pages.title,
              type: pages.type,
              content: pages.content,
            })
            .from(pages)
            .where(searchWhereConditions)
            .limit(maxResultsPerDrive);
          const drivePages = searchType === 'regex' ? await withPatternTimeout(readPages) : await readPages(db);

          const driveResults = drivePages.map((page) => ({
            pageId: page.id,
            title: page.title,
            type: page.type,
            excerpt: page.content.substring(0, 150) + '...',
          }));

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

        return {
          success: true,
          searchQuery,
          searchType,
          results,
          totalDrives: results.length,
          totalMatches: results.reduce((sum, r) => sum + r.count, 0),
          summary: `Found ${results.reduce((sum, r) => sum + r.count, 0)} matches across ${results.length} drive${results.length === 1 ? '' : 's'}`,
          stats: {
            drivesSearched,
            drivesWithResults: results.length,
            totalMatches: results.reduce((sum, r) => sum + r.count, 0),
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
        };
      } catch (error) {
        if (error instanceof PatternSearchError) {
          return {
            success: true,
            searchQuery,
            searchType,
            results: [],
            totalDrives: 0,
            totalMatches: 0,
            summary: error.message,
            nextSteps: error.nextSteps,
          };
        }
        console.error('Error in multi-drive search:', error);
        throw new Error(`Multi-drive search failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }),
};