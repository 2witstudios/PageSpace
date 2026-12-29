/**
 * Contract tests for /api/cron/cleanup-orphaned-files
 *
 * After PR 7 (DM lifecycle + orphan GC) the cron now:
 *   1. Mints a system file-bound delete token for ALL orphans (drive AND
 *      null-drive). The dual-path that depended on createDriveServiceToken
 *      has been collapsed because that path silently failed on the missing
 *      'system' user — now both paths share the same self-bootstrapping mint.
 *   2. Decrements the uploader's storageUsedBytes by exactly -sizeBytes for
 *      every orphan that was physically deleted.
 *   3. Skips storage credit and DB-row deletion when the physical delete
 *      fails; the orphan is retried next run.
 *   4. DB-only reaps orphans with null storagePath (no physical blob to
 *      delete, no storage credit, but the DB row is hard-deleted so it
 *      doesn't accumulate forever).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const {
  mockFindOrphans,
  mockRemove,
  mockAudit,
  mockCreateSystemFileDeleteToken,
  mockUpdateStorageUsage,
} = vi.hoisted(() => ({
  mockFindOrphans: vi.fn(),
  mockRemove: vi.fn(),
  mockAudit: vi.fn(),
  mockCreateSystemFileDeleteToken: vi.fn(),
  mockUpdateStorageUsage: vi.fn(),
}));

vi.mock('@/lib/auth/cron-auth', () => ({
  validateSignedCronRequest: vi.fn(),
}));

vi.mock('@pagespace/lib/compliance/file-cleanup/orphan-detector', () => ({
  findOrphanedFileRecords: mockFindOrphans,
  removeOrphanedFile: mockRemove,
}));

vi.mock('@pagespace/db/db', () => ({
  db: {},
}));

vi.mock('@pagespace/lib/services/validated-service-token', () => ({
  createSystemFileDeleteToken: mockCreateSystemFileDeleteToken,
}));

vi.mock('@pagespace/lib/services/storage-limits', () => ({
  updateStorageUsage: mockUpdateStorageUsage,
  // No org drives here: every orphan's drive is personal (WAL-9 is covered in reap-orphaned-files.test.ts).
  findDriveBillingFactsMap: async () => new Map<string, { ownerId: string; orgId: string | null }>(),
  // Mirrors the pure impl so the reaper's credit rules are exercised, not stubbed.
  computeStorageCreditOnUnlink: (input: {
    createdBy: string | null;
    drive: { ownerId: string; orgId: string | null } | null;
    sizeBytes: number | string | null;
    deletedByThisCall: boolean;
    hadPhysicalBlob: boolean;
  }) => {
    if (!input.deletedByThisCall || !input.hadPhysicalBlob) return null;
    if (input.drive?.orgId) return null;
    const payer = input.drive ? input.drive.ownerId : input.createdBy;
    if (!payer) return null;
    const n = typeof input.sizeBytes === 'string' ? Number(input.sizeBytes) : (input.sizeBytes ?? 0);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { userId: payer, deltaBytes: -Math.floor(n) };
  },
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
  audit: mockAudit,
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

import { GET } from '../route';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

function makeRequest(): Request {
  return new Request('http://localhost:3000/api/cron/cleanup-orphaned-files');
}

const driveOrphan = (overrides: Partial<{
  id: string;
  storagePath: string;
  driveId: string;
  sizeBytes: number;
  createdBy: string;
}> = {}) => ({
  id: overrides.id ?? 'f_drive',
  storagePath: overrides.storagePath ?? '/storage/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/original',
  driveId: overrides.driveId ?? 'd_1',
  sizeBytes: overrides.sizeBytes ?? 1024,
  createdBy: overrides.createdBy ?? 'user_uploader_drive',
});

const nullDriveOrphan = (overrides: Partial<{
  id: string;
  storagePath: string;
  sizeBytes: number;
  createdBy: string;
}> = {}) => ({
  id: overrides.id ?? 'f_null',
  storagePath: overrides.storagePath ?? '/storage/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/original',
  driveId: null,
  sizeBytes: overrides.sizeBytes ?? 4096,
  createdBy: overrides.createdBy ?? 'user_uploader_dm',
});

describe('/api/cron/cleanup-orphaned-files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateSignedCronRequest).mockReturnValue(null);
    mockFindOrphans.mockResolvedValue([]);
    mockCreateSystemFileDeleteToken.mockResolvedValue({ token: 'sys-tok', grantedScopes: ['files:delete'] });
    mockRemove.mockImplementation(async (_db: unknown, _file: unknown, removeBytes: (() => Promise<boolean>) | null, afterwards: (tx: unknown) => Promise<void>) => {
      if (removeBytes && !(await removeBytes())) return false;
      await afterwards('tx');
      return true;
    });
    mockUpdateStorageUsage.mockResolvedValue(undefined);
  });

  it('logs audit event when no orphans found', async () => {
    await GET(makeRequest());

    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'data.delete', resourceType: 'cron_job', resourceId: 'cleanup_orphaned_files', details: { orphansFound: 0, filesDeleted: 0, physicalFilesDeleted: 0 } })
    );
  });

  it('does not log audit event when auth fails', async () => {
    const authResponse = new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
    vi.mocked(validateSignedCronRequest).mockReturnValue(authResponse as never);

    await GET(makeRequest());

    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('does not log audit event when cleanup throws', async () => {
    mockFindOrphans.mockRejectedValue(new Error('DB error'));

    await GET(makeRequest());

    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('cron_nullDriveOrphan_isReclaimed_notDeferred', async () => {
    const orphan = nullDriveOrphan();
    mockFindOrphans.mockResolvedValue([orphan]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    // The system token mint MUST be exercised — null-drive orphans no longer
    // defer; they reach the processor like any other orphan.
    expect(mockCreateSystemFileDeleteToken).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: orphan.id }), expect.any(Function), expect.any(Function));

    vi.unstubAllGlobals();
  });

  it('cron_nullDriveOrphan_creditsUploaderStorageBy_negativeSizeBytes', async () => {
    // Boundary obligation: the uploader's quota MUST be credited back by the
    // exact size of the reclaimed orphan, attributed to createdBy.
    const orphan = nullDriveOrphan({ sizeBytes: 4096, createdBy: 'user_dm_uploader' });
    mockFindOrphans.mockResolvedValue([orphan]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    expect(mockUpdateStorageUsage).toHaveBeenCalledWith(
      'user_dm_uploader',
      -4096,
      expect.objectContaining({ eventType: 'delete' }), 'tx'
    );

    vi.unstubAllGlobals();
  });

  it('cron_driveOrphan_reclaimedViaSystemToken_andCreditsStorage', async () => {
    // After collapsing dual-path: drive orphans now mint a system file-bound
    // token too, so both paths share the same self-bootstrapping mint and
    // the same processor re-check.
    const orphan = driveOrphan({ sizeBytes: 1024, createdBy: 'user_drive_uploader' });
    mockFindOrphans.mockResolvedValue([orphan]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    expect(mockCreateSystemFileDeleteToken).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: orphan.id }), expect.any(Function), expect.any(Function));
    expect(mockUpdateStorageUsage).toHaveBeenCalledWith(
      'user_drive_uploader',
      -1024,
      expect.objectContaining({ eventType: 'delete' }), 'tx'
    );

    vi.unstubAllGlobals();
  });

  it('cron_nullStoragePathOrphan_dbDeletedWithoutStorageCredit_andNoTokenMint', async () => {
    // Files with a DB row but no storagePath (e.g. aborted upload stub) have
    // no physical blob to delete. The DB row must still be hard-deleted so it
    // doesn't accumulate forever, and storage is NOT credited because the
    // bytes were never persisted.
    const orphan = { ...nullDriveOrphan(), storagePath: null as string | null };
    mockFindOrphans.mockResolvedValue([orphan]);

    await GET(makeRequest());

    expect(mockCreateSystemFileDeleteToken).not.toHaveBeenCalled();
    expect(mockUpdateStorageUsage).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith(expect.anything(), { id: orphan.id, contentHash: null }, null, expect.any(Function));
  });

  it('cron_orphanWithFailedPhysicalDelete_doesNotCreditStorage_andRetriesNextRun', async () => {
    // If the processor 500s, the row stays so it retries next cron tick.
    // The uploader's quota MUST NOT be credited until the blob is actually gone.
    const orphan = nullDriveOrphan({ sizeBytes: 8192 });
    mockFindOrphans.mockResolvedValue([orphan]);
    const fetchMock = vi.fn().mockResolvedValue(new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    expect(mockUpdateStorageUsage).not.toHaveBeenCalled();
    // Not removed on failure — orphan retries next run.
    await expect(mockRemove.mock.results[0].value).resolves.toBe(false);

    vi.unstubAllGlobals();
  });

  it('cron_orphanWithoutCreatedBy_skipsStorageCreditButStillReclaimsBlob', async () => {
    // Orphans can predate the createdBy column (set null on user delete), in
    // which case there's nothing to credit. The blob must still be reclaimed.
    const orphan = { ...nullDriveOrphan(), createdBy: null as string | null };
    mockFindOrphans.mockResolvedValue([orphan]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    expect(mockUpdateStorageUsage).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: orphan.id }), expect.any(Function), expect.any(Function));

    vi.unstubAllGlobals();
  });

  it('cron_audit_includesPhysicalAndDbCounts_acrossMixedOrphanShapes', async () => {
    // Two orphans (one drive, one null-drive); both succeed → audit shows both.
    mockFindOrphans.mockResolvedValue([driveOrphan(), nullDriveOrphan()]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await GET(makeRequest());

    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'data.delete',
        resourceType: 'cron_job',
        details: { orphansFound: 2, filesDeleted: 2, physicalFilesDeleted: 2 },
      })
    );

    vi.unstubAllGlobals();
  });
});
