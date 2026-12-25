import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockPageRepo, mockAudit, mockReapOrphanedFiles, mockRemovePublishedFiles } = vi.hoisted(() => ({
  mockPageRepo: { purgeExpiredTrashedPages: vi.fn(), listExpiredTrashedPageIds: vi.fn() },
  mockRemovePublishedFiles: vi.fn(),
  mockAudit: vi.fn(),
  mockReapOrphanedFiles: vi.fn(),
}));

vi.mock('@/lib/auth/cron-auth', () => ({
  validateSignedCronRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: mockAudit,
}));

vi.mock('@/services/api/page-permanent-delete', () => mockPageRepo);

vi.mock('@pagespace/db/db', () => ({
  db: {},
}));

// Covered against a real database in lib/canvas/__tests__/remove-published-files.integration.test.ts.
vi.mock('@/lib/canvas/remove-published-files', () => ({ removePublishedFiles: mockRemovePublishedFiles }));
vi.mock('@/lib/canvas/publish-page', () => ({ regeneratePublishedSiteFiles: vi.fn() }));

vi.mock('@/lib/storage/reap-orphaned-files', () => ({
  reapOrphanedFiles: mockReapOrphanedFiles,
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'content-type': 'application/json' },
      }),
  },
}));

import { GET, POST } from '../route';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

function makeRequest(): Request {
  return new Request('http://localhost:3000/api/cron/purge-trashed-pages');
}

describe('/api/cron/purge-trashed-pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateSignedCronRequest).mockReturnValue(null);
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(0);
    mockPageRepo.listExpiredTrashedPageIds.mockResolvedValue([]);
    mockRemovePublishedFiles.mockResolvedValue({ failedPageIds: [], driveIds: [] });
    mockReapOrphanedFiles.mockResolvedValue({
      orphansFound: 0,
      physicalFilesDeleted: 0,
      dbRecordsDeleted: 0,
      failedPhysicalDeletes: [],
    });
  });

  it('given valid HMAC, should purge trashed pages older than 30 days', async () => {
    // Arrange
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(7);

    // Act
    const response = await GET(makeRequest());
    const body = await response.json();

    // Assert
    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.pagesPurged).toBe(7);
    expect(body.timestamp).toBeDefined();
  });

  it('given valid HMAC, should pass a cutoff date 30 days ago', async () => {
    // Arrange
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-11-18T12:00:00Z');
    vi.setSystemTime(now);

    // Act
    try {
      await GET(makeRequest());
    } finally {
      vi.useRealTimers();
    }

    // Assert
    const cutoff: Date = mockPageRepo.purgeExpiredTrashedPages.mock.calls[0][0];
    expect(now.getTime() - cutoff.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('given invalid HMAC, should return auth error and not purge', async () => {
    // Arrange
    const authResponse = new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
    vi.mocked(validateSignedCronRequest).mockReturnValue(authResponse as never);

    // Act
    const response = await GET(makeRequest());

    // Assert
    expect(response.status).toBe(403);
    expect(mockPageRepo.purgeExpiredTrashedPages).not.toHaveBeenCalled();
  });

  it('given zero eligible pages, should return success with zero count', async () => {
    // Arrange
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(0);

    // Act
    const response = await GET(makeRequest());
    const body = await response.json();

    // Assert
    expect(response.status).toBe(200);
    expect(body.pagesPurged).toBe(0);
  });

  it('should write an audit log entry on successful purge', async () => {
    // Arrange
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(3);

    // Act
    await GET(makeRequest());

    // Assert
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'data.delete',
        resourceType: 'cron_job',
        resourceId: 'purge_trashed_pages',
        details: { pagesPurged: 3, filesReaped: 0 },
      })
    );
  });

  it('reaps orphaned files inline after purge and surfaces the count', async () => {
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(4);
    mockReapOrphanedFiles.mockResolvedValue({
      orphansFound: 2,
      physicalFilesDeleted: 2,
      dbRecordsDeleted: 2,
      failedPhysicalDeletes: [],
    });

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(mockReapOrphanedFiles).toHaveBeenCalledTimes(1);
    expect(body.filesReaped).toBe(2);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: { pagesPurged: 4, filesReaped: 2 },
      })
    );
  });

  it('still purges successfully when inline reap fails', async () => {
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(5);
    mockReapOrphanedFiles.mockRejectedValue(new Error('processor down'));

    const response = await GET(makeRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.pagesPurged).toBe(5);
    expect(body.filesReaped).toBe(0);
  });

  it('given invalid HMAC, should not log audit event', async () => {
    // Arrange
    const authResponse = new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
    vi.mocked(validateSignedCronRequest).mockReturnValue(authResponse as never);

    // Act
    await GET(makeRequest());

    // Assert
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('given a DB error, should return 500 and not log audit', async () => {
    // Arrange
    mockPageRepo.purgeExpiredTrashedPages.mockRejectedValue(new Error('connection refused'));

    // Act
    const response = await GET(makeRequest());
    const body = await response.json();

    // Assert
    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.error).toBe('connection refused');
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('POST should delegate to GET', async () => {
    // Arrange
    mockPageRepo.purgeExpiredTrashedPages.mockResolvedValue(2);

    // Act
    const response = await POST(makeRequest());
    const body = await response.json();

    // Assert
    expect(body.success).toBe(true);
    expect(body.pagesPurged).toBe(2);
  });
});
