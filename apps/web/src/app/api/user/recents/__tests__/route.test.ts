/**
 * Security audit tests for /api/user/recents
 * Verifies auditRequest is called for GET.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result && typeof result === 'object' && 'error' in result),
}));

vi.mock('@/lib/auth/request-actor', () => ({
  actorFromAuth: ({ userId }: { userId: string }) => ({ kind: 'user', userId }),
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  getBatchPagePermissions: vi.fn(async () => new Map()),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      userPageViews: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
  desc: vi.fn(),
  asc: vi.fn(),
}));
vi.mock('@pagespace/db/schema/page-views', () => ({
  userPageViews: { userId: 'userId', pageId: 'pageId', viewedAt: 'viewedAt' },
}));

vi.mock('@pagespace/lib/client-safe', () => ({
  PageType: {
    FOLDER: 'FOLDER',
    DOCUMENT: 'DOCUMENT',
    CHANNEL: 'CHANNEL',
    AI_CHAT: 'AI_CHAT',
    CANVAS: 'CANVAS',
    FILE: 'FILE',
    SHEET: 'SHEET',
    TASK_LIST: 'TASK_LIST',
    CODE: 'CODE',
  },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: vi.fn(),
  auditRequest: vi.fn(),
}));

import { GET } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { getBatchPagePermissions } from '@pagespace/lib/permissions/permissions';

const mockUserId = 'user_123';

const mockAuth = () => {
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
    userId: mockUserId,
    tokenVersion: 0,
    tokenType: 'session' as const,
    sessionId: 'test-session',
    role: 'user' as const,
    adminRoleVersion: 0,
  });
};

describe('GET /api/user/recents audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
  });

  it('logs read audit event on successful recents retrieval', async () => {
    const req = new Request('http://localhost/api/user/recents');
    await GET(req);

    expect(auditRequest).toHaveBeenCalledWith(
      req,
      { eventType: 'data.read', userId: mockUserId, resourceType: 'recents', resourceId: 'self' }
    );
  });
});

/** Who may see what is proven against Postgres in route.integration.test.ts; here, how it is asked. */
describe('GET /api/user/recents access', () => {
  const view = (id: string) => ({
    viewedAt: new Date(Date.UTC(2026, 11, 1)),
    page: { id, title: `Page ${id}`, type: 'DOCUMENT', driveId: 'drive-1', isTrashed: false, drive: { id: 'drive-1', name: 'Launch', isTrashed: false } },
  });
  const recentIds = async (views: ReturnType<typeof view>[], lost: string[]) => {
    vi.mocked(db.query.userPageViews.findMany).mockImplementation((async ({ offset, limit }: { offset: number; limit: number }) => views.slice(offset, offset + limit)) as never);
    vi.mocked(getBatchPagePermissions).mockImplementation(async (_, ids) =>
      new Map(ids.map((id) => [id, { canView: !lost.includes(id), canEdit: false, canShare: false, canDelete: false }])));
    const response = await GET(new Request('http://localhost/api/user/recents?limit=2'));
    return ((await response.json()) as { recents: { id: string }[] }).recents.map((recent) => recent.id);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
  });

  it('given enough pages in the first read, should ask about access once for all of them', async () => {
    expect(await recentIds(['a', 'b', 'c'].map(view), ['a'])).toEqual(['b', 'c']);
    expect(vi.mocked(getBatchPagePermissions).mock.calls).toEqual([[{ kind: 'user', userId: mockUserId }, ['a', 'b', 'c']]]);
  });

  it('given a first read full of lost pages, should read on, still asking in batches', async () => {
    const lost = Array.from({ length: 30 }, (_, i) => `lost-${i}`);
    expect(await recentIds([...lost, 'old', 'older', 'oldest'].map(view), lost)).toEqual(['old', 'older']);
    expect(getBatchPagePermissions).toHaveBeenCalledTimes(2);
  });

  it('given nothing but lost pages, should stop reading at the bound', async () => {
    const lost = Array.from({ length: 6000 }, (_, i) => `lost-${i}`);
    expect(await recentIds(lost.map(view), lost)).toEqual([]);
    expect(vi.mocked(getBatchPagePermissions).mock.calls.length).toBeLessThan(30);
  });

  it('given a page with no answer about access, should leave it out', async () => {
    const asked = recentIds([view('a')], []);
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map());
    expect(await asked).toEqual([]);
  });
});
