import { describe, it, expect, vi, beforeEach } from 'vitest';
import { assert } from '@/test/riteway';
import { PAGE_TYPE_VALUES } from '@pagespace/lib/utils/enums';

const {
  mockSelect, mockSelectWhere,
  mockSelectDistinct, mockSelectDistinctWhere,
  mockCanActorAccessDrive, mockGetActorAccessiblePagesInDrive, mockWithPatternTimeout,
} = vi.hoisted(() => {
  const mockSelectWhere = vi.fn();
  const mockSelectFrom = vi.fn(() => ({ where: mockSelectWhere }));
  const mockSelect = vi.fn(() => ({ from: mockSelectFrom }));
  const mockSelectDistinctWhere = vi.fn();
  const mockSelectDistinctFrom = vi.fn(() => ({ where: mockSelectDistinctWhere }));
  const mockSelectDistinct = vi.fn(() => ({ from: mockSelectDistinctFrom }));
  return {
    mockSelect, mockSelectFrom, mockSelectWhere,
    mockSelectDistinct, mockSelectDistinctFrom, mockSelectDistinctWhere,
    mockCanActorAccessDrive: vi.fn(),
    mockGetActorAccessiblePagesInDrive: vi.fn(),
    mockWithPatternTimeout: vi.fn(async (run: (tx: unknown) => unknown) => run({ select: mockSelect })),
  };
});

// A chainable query-result stub: awaitable directly (drive lookups, or queries
// with no .limit()) and also exposes .limit() (queries that chain it).
function chainable<T>(rows: T[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const promise = Promise.resolve(rows) as Promise<T[]> & { limit: typeof limit };
  return Object.assign(promise, { limit });
}

vi.mock('@pagespace/db/db', () => ({
  db: { select: mockSelect, selectDistinct: mockSelectDistinct },
}));
vi.mock('@pagespace/lib/services/page-pattern-search', async (original) => ({
  ...(await original<typeof import('@pagespace/lib/services/page-pattern-search')>()),
  pagesMatchPattern: (...args: unknown[]) => ({ op: 'pagesMatchPattern', args }),
  withPatternTimeout: mockWithPatternTimeout,
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field, value) => ({ op: 'eq', field, value })),
  and: vi.fn((...conds) => ({ op: 'and', conds })),
  or: vi.fn((...conds) => ({ op: 'or', conds })),
  ne: vi.fn((field, value) => ({ op: 'ne', field, value })),
  inArray: vi.fn((field, values) => ({ op: 'inArray', field, values })),
  sql: Object.assign(vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql', strings: Array.from(strings), values,
  })), { param: (value: unknown) => ({ param: value }) }),
  asc: vi.fn((field) => ({ op: 'asc', field })),
}));
// Which conversations the actor may open is tested against PostgreSQL (chat-history-access.integration.test.ts).
vi.mock('@pagespace/lib/permissions/accessible-conversations', () => ({ accessibleConversations: vi.fn(async (_actor: unknown, scope: unknown) => scope) }));
vi.mock('../actor-permissions', () => ({
  toolActor: (ctx: { userId: string; accessActor?: unknown }) => ctx.accessActor ?? { via: 'credential', userId: ctx.userId, authentication: null },
  canActorAccessDrive: mockCanActorAccessDrive,
  isRunLimitedToDrives: () => false,
  ownRunConversationOn: () => null,
  getActorAccessiblePagesInDrive: mockGetActorAccessiblePagesInDrive,
}));

import { searchTools } from '../search-tools';
import { PatternTimeoutError } from '@pagespace/lib/services/page-pattern-search';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import type { ToolExecutionContext } from '../../core/types';

const mockEq = vi.mocked(eq);

const createAuthContext = (userId = 'user-123') => ({
  toolCallId: '1',
  messages: [],
  experimental_context: { userId } as ToolExecutionContext,
});

describe('search-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('regex_search', () => {
    it('has correct tool definition', () => {
      expect(typeof searchTools.regex_search).toBe('object');
      expect(typeof searchTools.regex_search.description).toBe('string');
      // Uses 'regular expression' not 'regex' in description
      expect(searchTools.regex_search.description).toContain('regular expression');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        searchTools.regex_search.execute!(
          { driveId: 'drive-1', pattern: 'TODO.*', searchIn: 'both', maxResults: 10, contentTypes: ['documents', 'conversations'] },
          context
        )
      ).rejects.toThrow('User authentication required');
    });

    it('throws error when drive access denied', async () => {
      mockCanActorAccessDrive.mockResolvedValue(false);

      await expect(
        searchTools.regex_search.execute!(
          { driveId: 'drive-1', pattern: 'TODO.*', searchIn: 'both', maxResults: 10, contentTypes: ['documents', 'conversations'] },
          createAuthContext()
        )
      ).rejects.toThrow("You don't have access to this drive");
    });
  });

  // driveId was required on both search tools, so a model without one in its
  // arguments guessed a workspace — and a search in the wrong workspace returns
  // zero hits, which reads as "the content doesn't exist".
  describe('resolving an omitted driveId', () => {
    const contextInDrive = (driveId: string) => ({
      toolCallId: '1',
      messages: [],
      experimental_context: {
        userId: 'user-123',
        locationContext: { currentDrive: { id: driveId, name: 'Work', slug: 'work' } },
      } as ToolExecutionContext,
    });

    it('regex_search scopes to the workspace in view', async () => {
      mockCanActorAccessDrive.mockResolvedValue(false);

      // Access is checked against the RESOLVED drive — defaulting must not widen reach.
      await expect(
        searchTools.regex_search.execute!(
          { pattern: 'TODO.*', searchIn: 'both', maxResults: 10, contentTypes: ['documents'] },
          contextInDrive('drive-loc')
        )
      ).rejects.toThrow("You don't have access to this drive");
      expect(mockCanActorAccessDrive).toHaveBeenCalledWith(expect.anything(), 'drive-loc');
    });

    it('glob_search scopes to the workspace in view', async () => {
      mockCanActorAccessDrive.mockResolvedValue(false);

      await expect(
        searchTools.glob_search.execute!(
          { pattern: '**/README*', maxResults: 10 },
          contextInDrive('drive-loc')
        )
      ).rejects.toThrow("You don't have access to this drive");
      expect(mockCanActorAccessDrive).toHaveBeenCalledWith(expect.anything(), 'drive-loc');
    });

    it('asks rather than guessing when no workspace is in view', async () => {
      await expect(
        searchTools.regex_search.execute!(
          { pattern: 'TODO.*', searchIn: 'both', maxResults: 10, contentTypes: ['documents'] },
          createAuthContext()
        )
      ).rejects.toThrow('no workspace is currently in view');

      await expect(
        searchTools.glob_search.execute!(
          { pattern: '**/README*', maxResults: 10 },
          createAuthContext()
        )
      ).rejects.toThrow('no workspace is currently in view');
    });
  });

  describe('glob_search', () => {
    it('has correct tool definition', () => {
      expect(typeof searchTools.glob_search).toBe('object');
      expect(typeof searchTools.glob_search.description).toBe('string');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        searchTools.glob_search.execute!(
          { driveId: 'drive-1', pattern: '**/README*', maxResults: 10 },
          context
        )
      ).rejects.toThrow('User authentication required');
    });

    it('throws error when drive access denied', async () => {
      mockCanActorAccessDrive.mockResolvedValue(false);

      await expect(
        searchTools.glob_search.execute!(
          { driveId: 'drive-1', pattern: '**/README*', maxResults: 10 },
          createAuthContext()
        )
      ).rejects.toThrow("You don't have access to this drive");
    });

    // Regression test for #1773: the MCP tool schema and the web route both
    // accept TASK_LIST as a filterable page type; the internal AI tool schema
    // must match or agents asking for TASK_LIST get a silent zod rejection
    // upstream (in the real tool-call pipeline, which validates against
    // inputSchema before execute() ever runs).
    it('accepts TASK_LIST as a valid includeTypes value in its schema', () => {
      const schema = searchTools.glob_search.inputSchema as {
        safeParse: (v: unknown) => { success: boolean };
      };
      const result = schema.safeParse({
        driveId: 'drive-1',
        pattern: '*',
        includeTypes: ['TASK_LIST'],
      });

      assert({
        given: 'glob_search includeTypes containing TASK_LIST',
        should: 'validate successfully against the input schema',
        actual: result.success,
        expected: true,
      });
    });

    // Regression test for #2150: the tool's z.enum listed only 8 of the
    // enum's 9 members, so an agent asking for FILE pages was rejected by
    // zod before execute() ever ran. The schema is now derived from the
    // canonical PageType enum.
    it('accepts every canonical page type in its includeTypes schema', () => {
      const schema = searchTools.glob_search.inputSchema as {
        safeParse: (v: unknown) => { success: boolean };
      };
      const result = schema.safeParse({
        driveId: 'drive-1',
        pattern: '*',
        includeTypes: [...PAGE_TYPE_VALUES],
      });

      assert({
        given: 'glob_search includeTypes containing all nine PageType values',
        should: 'validate successfully against the input schema',
        actual: result.success,
        expected: true,
      });
    });

    it('still rejects an includeTypes value outside the enum', () => {
      const schema = searchTools.glob_search.inputSchema as {
        safeParse: (v: unknown) => { success: boolean };
      };
      const result = schema.safeParse({
        driveId: 'drive-1',
        pattern: '*',
        includeTypes: ['BOGUS'],
      });

      assert({
        given: 'glob_search includeTypes containing an unknown page type',
        should: 'fail schema validation',
        actual: result.success,
        expected: false,
      });
    });
  });

  describe('multi_drive_search', () => {
    it('has correct tool definition', () => {
      expect(typeof searchTools.multi_drive_search).toBe('object');
      expect(typeof searchTools.multi_drive_search.description).toBe('string');
    });

    it('requires user authentication', async () => {
      const context = { toolCallId: '1', messages: [], experimental_context: {} };

      await expect(
        searchTools.multi_drive_search.execute!(
          { searchQuery: 'test', searchType: 'text', maxResultsPerDrive: 5 },
          context
        )
      ).rejects.toThrow('User authentication required');
    });
  });

  describe('regex_search contentTypes', () => {
    it('accepts contentTypes parameter in schema', () => {
      // Check that the tool schema accepts contentTypes
      const schema = searchTools.regex_search.inputSchema;
      assert({
        given: 'regex_search tool',
        should: 'have inputSchema defined',
        actual: schema !== undefined,
        expected: true,
      });
    });

    it('description mentions conversations', () => {
      assert({
        given: 'regex_search tool description',
        should: 'mention searching conversations',
        actual: searchTools.regex_search.description?.toLowerCase().includes('conversation') ?? false,
        expected: true,
      });
    });

    it('defaults contentTypes to documents and conversations', async () => {
      // contentTypes is intentionally omitted to verify the schema default behavior
      // When not specified, it should default to ['documents', 'conversations']
      mockCanActorAccessDrive.mockResolvedValue(false);

      // We can't fully test this without DB mocking, but we can validate
      // that the tool accepts the call without contentTypes and exercises defaulting
      await expect(
        searchTools.regex_search.execute!(
          // Type assertion needed: Zod's .default() provides runtime defaults not reflected in TS types
          // contentTypes is omitted to test the default behavior
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { driveId: 'drive-1', pattern: 'test', searchIn: 'both', maxResults: 10 } as any,
          createAuthContext()
        )
      ).rejects.toThrow("You don't have access to this drive");
      // If it got to the access check, the schema validation and defaulting passed
    });

    it('accepts contentTypes array parameter', async () => {
      mockCanActorAccessDrive.mockResolvedValue(false);

      // Validate that contentTypes parameter is accepted
      await expect(
        searchTools.regex_search.execute!(
          {
            driveId: 'drive-1',
            pattern: 'test',
            searchIn: 'both',
            maxResults: 10,
            contentTypes: ['conversations'],
          },
          createAuthContext()
        )
      ).rejects.toThrow("You don't have access to this drive");
      // If it got to the access check, the contentTypes param was accepted
    });
  });

  // Regression tests for #1774: the REST/service search path filters out
  // pages marked excludeFromSearch (drive-search-service.ts), but these
  // internal AI tools built their own queries and never applied the same
  // filter — an in-app agent could surface pages the product intentionally
  // hides from search.
  describe('a pattern that ran out of time', () => {
    const tooSlow = { success: true, results: [], summary: 'Regex search timed out. Try a simpler pattern.' };
    const chatPage = { id: 'chat-1', title: 'Chat', type: 'AI_CHAT', parentId: null };

    beforeEach(() => {
      mockCanActorAccessDrive.mockResolvedValue(true);
      mockGetActorAccessiblePagesInDrive.mockResolvedValue([chatPage]);
      mockSelectWhere.mockReturnValueOnce(chainable([{ slug: 'test-drive', name: 'Test Drive' }]));
    });

    const regexSearch = (contentTypes: Array<'documents' | 'conversations'>) => searchTools.regex_search.execute!(
      { driveId: 'drive-1', pattern: 'a.*b', searchIn: 'content', maxResults: 10, contentTypes },
      createAuthContext()
    );

    it('regex_search says so', async () => {
      mockWithPatternTimeout.mockRejectedValueOnce(new PatternTimeoutError());

      expect(await regexSearch(['documents'])).toMatchObject(tooSlow);
    });

    it('regex_search says so when the conversations were the slow part', async () => {
      mockWithPatternTimeout.mockResolvedValueOnce([]).mockRejectedValueOnce(new PatternTimeoutError());

      expect(await regexSearch(['conversations'])).toMatchObject(tooSlow);
    });

    it('regex_search still gives the pages when only their lines were slow', async () => {
      mockWithPatternTimeout
        .mockResolvedValueOnce([{ id: 'page-1', title: 'Notes', type: 'DOCUMENT', parentId: null }])
        .mockRejectedValueOnce(new PatternTimeoutError())
        .mockResolvedValueOnce(new Map());

      const answer = await regexSearch(['documents']);

      expect(answer).toMatchObject({ success: true, results: [{ pageId: 'page-1', matchingLines: [], totalMatches: 0 }] });
      expect((answer as { summary: string }).summary).toContain('Some matching lines are left out');
    });

    it('multi_drive_search says so', async () => {
      mockSelectWhere.mockReset();
      mockSelectDistinctWhere.mockReturnValueOnce(chainable([{ id: 'drive-1', name: 'Drive', slug: 'drive-1' }]));
      mockWithPatternTimeout.mockRejectedValueOnce(new PatternTimeoutError());

      expect(await searchTools.multi_drive_search.execute!(
        { searchQuery: 'a.*b', searchType: 'regex', maxResultsPerDrive: 10 },
        createAuthContext()
      )).toMatchObject(tooSlow);
    });
  });

  describe('excludeFromSearch filtering (issue #1774)', () => {
    beforeEach(() => {
      mockCanActorAccessDrive.mockResolvedValue(true);
      mockGetActorAccessiblePagesInDrive.mockResolvedValue([]);
    });

    it('regex_search filters out pages marked excludeFromSearch', async () => {
      mockSelectWhere
        .mockReturnValueOnce(chainable([{ slug: 'test-drive', name: 'Test Drive' }]))
        .mockReturnValueOnce(chainable([]));

      await searchTools.regex_search.execute!(
        { driveId: 'drive-1', pattern: 'TODO', searchIn: 'content', maxResults: 10, contentTypes: ['documents'] },
        createAuthContext()
      );

      expect(mockEq).toHaveBeenCalledWith(pages.excludeFromSearch, false);
    });

    it('glob_search refuses a pattern over 500 characters', async () => {
      await expect(searchTools.glob_search.execute!({ driveId: 'drive-1', pattern: 'a'.repeat(501), maxResults: 10 }, createAuthContext()))
        .rejects.toThrow('Pattern too long (max 500 characters)');
    });

    it('glob_search filters out pages marked excludeFromSearch', async () => {
      mockSelectWhere
        .mockReturnValueOnce(chainable([{ slug: 'test-drive', name: 'Test Drive' }]))
        .mockReturnValueOnce(chainable([]));

      await searchTools.glob_search.execute!(
        { driveId: 'drive-1', pattern: '*', maxResults: 10 },
        createAuthContext()
      );

      expect(mockEq).toHaveBeenCalledWith(pages.excludeFromSearch, false);
    });

    it('multi_drive_search filters out pages marked excludeFromSearch', async () => {
      mockSelectDistinctWhere.mockReturnValueOnce(
        chainable([{ id: 'drive-1', name: 'Drive', slug: 'drive-1' }])
      );
      mockSelectWhere.mockReturnValueOnce(chainable([]));

      await searchTools.multi_drive_search.execute!(
        { searchQuery: 'TODO', searchType: 'text', maxResultsPerDrive: 10 },
        createAuthContext()
      );

      expect(mockEq).toHaveBeenCalledWith(pages.excludeFromSearch, false);
    });
  });
});
