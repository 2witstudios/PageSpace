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
}));
vi.mock('@pagespace/db/schema/page-views', () => ({
  userPageViews: { userId: 'userId', viewedAt: 'viewedAt' },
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

describe('GET /api/user/recents access', () => {
  const view = (id: string, minute: number) => ({
    viewedAt: new Date(Date.UTC(2026, 11, 1, 10, minute)),
    pageId: id,
    page: { id, title: `Page ${id}`, type: 'DOCUMENT', driveId: 'drive-1', isTrashed: false, drive: { id: 'drive-1', name: 'Launch', isTrashed: false } },
  });
  const rights = (canView: boolean) => ({ canView, canEdit: false, canShare: false, canDelete: false });
  const recentIds = async (query = '') => {
    const response = await GET(new Request(`http://localhost/api/user/recents${query}`));
    return ((await response.json()) as { recents: { id: string }[] }).recents.map((recent) => recent.id);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
    vi.mocked(db.query.userPageViews.findMany).mockResolvedValue([view('kept', 3), view('lost', 2), view('older', 1)] as never);
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([['kept', rights(true)], ['lost', rights(false)], ['older', rights(true)]]));
  });

  it('given a page the viewer can no longer see, should leave it out and fill its place', async () => {
    expect(await recentIds('?limit=2')).toEqual(['kept', 'older']);
    expect(getBatchPagePermissions).toHaveBeenCalledWith({ kind: 'user', userId: mockUserId }, ['kept', 'lost', 'older']);
  });

  it('given a page with no answer about access, should leave it out', async () => {
    vi.mocked(getBatchPagePermissions).mockResolvedValue(new Map([['kept', rights(true)]]));
    expect(await recentIds()).toEqual(['kept']);
  });
});
