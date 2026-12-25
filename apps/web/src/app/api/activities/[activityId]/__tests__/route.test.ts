/**
 * Security audit tests for /api/activities/[activityId]
 * Verifies auditRequest is called for GET (read).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockSource = vi.hoisted(() => vi.fn());
const mockActivity = vi.hoisted(() => vi.fn());
const mockPreviewRollback = vi.hoisted(() => vi.fn());

// Which rows a person may read has its own integration test (activity-access); here it leaves nothing out.
vi.mock('@/lib/activities/activity-access', () => ({
  activityAccess: vi.fn(async () => ({ rows: undefined, rowsById: undefined })),
  ACTIVITY_FEED_COLUMNS: {},
  toFeedEntry: (row: object) => row,
  withoutDeletedChannelText: async (rows: object[]) => rows,
}));
vi.mock('@pagespace/db/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: mockSource }) }) }),
    query: { activityLogs: { findFirst: mockActivity } },
  },
}));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result && typeof result === 'object' && 'error' in result),
  checkMCPPageScope: vi.fn().mockResolvedValue(null),
  checkMCPDriveScope: vi.fn().mockReturnValue(null),
  canPrincipalViewPage: vi.fn().mockResolvedValue(true),
  isPrincipalDriveMember: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/services/api', () => ({
  previewRollback: mockPreviewRollback,
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserViewPage: vi.fn().mockResolvedValue(true),
    isUserDriveMember: vi.fn().mockResolvedValue(true),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({
    auditRequest: vi.fn(),
}));

import { GET } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const mockUserId = 'user_123';
const mockActivityId = 'activity-1';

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

describe('GET /api/activities/[activityId] audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
    mockSource.mockResolvedValue([{ userId: mockUserId, driveId: null, pageId: 'page-1' }]);
    mockActivity.mockResolvedValue({ id: mockActivityId, userId: mockUserId, pageId: 'page-1' });
    mockPreviewRollback.mockResolvedValue({ eligible: true });
  });

  it('logs read audit event on successful activity retrieval', async () => {
    await GET(
      new Request('http://localhost/api/activities/activity-1?context=page'),
      { params: Promise.resolve({ activityId: mockActivityId }) }
    );

    expect(auditRequest).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ eventType: 'data.read', userId: mockUserId, resourceType: 'activity', resourceId: mockActivityId })
    );
  });
});
