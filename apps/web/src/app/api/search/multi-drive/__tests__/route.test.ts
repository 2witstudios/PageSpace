import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '../route';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn(),
  getPrincipalDriveIds: vi.fn(),
  getPrincipalAccessiblePagesInDrive: vi.fn().mockResolvedValue([]),
  getPrincipalBatchPagePermissions: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          as: vi.fn().mockReturnValue({}),
        }),
      }),
    }),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  and: vi.fn(),
  sql: vi.fn(),
  inArray: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id', driveId: 'driveId', title: 'title', content: 'content', type: 'type', isTrashed: 'isTrashed', updatedAt: 'updatedAt' },
  drives: { id: 'id', name: 'name', slug: 'slug', isTrashed: 'isTrashed' },
}));

vi.mock('@/lib/utils/query-params', () => ({
  parseBoundedIntParam: vi.fn().mockReturnValue(20),
}));

vi.mock('@pagespace/lib/services/page-pattern-search', async (original) => ({
  ...(await original<typeof import('@pagespace/lib/services/page-pattern-search')>()),
  pagesMatchPattern: vi.fn(),
  withPatternTimeout: vi.fn(),
}));
vi.mock('@/lib/auth/viewable-pages', () => ({ viewablePageIdsInDrives: vi.fn(async () => ['page_1']) }));

import { authenticateRequestWithOptions, isAuthError, getPrincipalDriveIds } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { sql } from '@pagespace/db/operators';
import { viewablePageIdsInDrives } from '@/lib/auth/viewable-pages';
import { PatternTimeoutError, withPatternTimeout } from '@pagespace/lib/services/page-pattern-search';

const mockSessionAuth = {
  userId: 'user_123',
  role: 'user' as const,
  tokenVersion: 0,
  adminRoleVersion: 0,
  sessionId: 'test-session-id',
  tokenType: 'session' as const,
};

const mockMCPAuthScoped = {
  userId: 'user_123',
  role: 'user' as const,
  tokenVersion: 0,
  adminRoleVersion: 0,
  tokenId: 'token_123',
  allowedDriveIds: ['drive_abc'],
  tokenType: 'mcp' as const,
};

describe('GET /api/search/multi-drive - principal drive universe', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('searches only the principal drive universe for a scoped MCP token', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockMCPAuthScoped);
    vi.mocked(isAuthError).mockReturnValue(false);
    // Scoped token: getPrincipalDriveIds returns the token's own memberships.
    // Empty here to trigger the early return (no drives accessible).
    vi.mocked(getPrincipalDriveIds).mockResolvedValue([]);

    const request = new Request('https://example.com/api/search/multi-drive?searchQuery=test');
    const response = await GET(request);

    expect(getPrincipalDriveIds).toHaveBeenCalledWith(mockMCPAuthScoped);
    expect(response.status).toBe(200); // Returns success with empty results
  });

  it('uses the principal universe for session auth too (user drives)', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSessionAuth);
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(getPrincipalDriveIds).mockResolvedValue([]);

    const request = new Request('https://example.com/api/search/multi-drive?searchQuery=test');
    const response = await GET(request);

    expect(getPrincipalDriveIds).toHaveBeenCalledWith(mockSessionAuth);
    expect(response.status).toBe(200);
  });

  it('answers a pattern that ran out of time with no results and the reason', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue(mockSessionAuth);
    vi.mocked(isAuthError).mockReturnValue(false);
    vi.mocked(getPrincipalDriveIds).mockResolvedValue(['drive_abc']);
    vi.mocked(viewablePageIdsInDrives).mockResolvedValue(['page_1']);
    vi.mocked(sql).mockReturnValue({ as: vi.fn() } as never);
    // Awaited for the drives, then named as the ranked query.
    const where = Object.assign(Promise.resolve([{ id: 'drive_abc', name: 'Drive', slug: 'drive' }]), { as: () => ({}) });
    vi.mocked(db.select).mockReturnValue({ from: () => ({ where: () => where }) } as never);
    vi.mocked(withPatternTimeout).mockRejectedValue(new PatternTimeoutError());

    const response = await GET(new Request('https://example.com/api/search/multi-drive?searchQuery=a.*b&searchType=regex'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true, searchQuery: 'a.*b', searchType: 'regex', results: [], summary: 'Regex search timed out. Try a simpler pattern.',
    });
  });
});
