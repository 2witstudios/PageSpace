import { EventEmitter } from 'node:events';
import { AdvisoryLockLostError } from '@pagespace/db/advisory-lock';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../storage-repository', () => ({
  storageRepository: {
    findUserForStorage: vi.fn(),
    findStorageDriftCandidates: vi.fn(),
    findLastFileCreatedAtForUser: vi.fn().mockResolvedValue(null),
    findUserDriveIds: vi.fn(),
    findFilesBilledToUser: vi.fn(),
    userReferencesContentHash: vi.fn(),
    countFiles: vi.fn(),
    findDriveBillingFacts: vi.fn(),
    sumOrgFileBytes: vi.fn(),
    findUserStorageAddon: vi.fn().mockResolvedValue(undefined),
    findOrgStorageAddon: vi.fn().mockResolvedValue(undefined),
    findOrgDriveIds: vi.fn(),
    updateStorageInTx: vi.fn(),
    insertStorageEvent: vi.fn(),
    runTransaction: vi.fn(),
  },
}));

vi.mock('../pending-uploads', () => ({
  reserveUploadSlot: vi.fn(),
  releasePendingUpload: vi.fn(),
  sweepExpiredPendingUploads: vi.fn(),
}));

vi.mock('../multipart-uploads', () => ({ reservedUploadBytes: vi.fn().mockResolvedValue(0) }));

// Simulates real Postgres session-advisory-lock semantics with a single
// shared in-memory flag: exactly one connection can hold it at a time.
// Mirrors the fake pool in storage-drift.test.ts's reconcileAllStorageUsageSerialized suite.
function makeFakeLockPool() {
  let locked = false;
  const pool = {
    connect: vi.fn(async () => ({
      query: vi.fn(async (text: string) => {
        if (text.includes('pg_try_advisory_lock')) {
          if (locked) return { rows: [{ acquired: false }] };
          locked = true;
          return { rows: [{ acquired: true }] };
        }
        if (text.includes('pg_advisory_unlock')) {
          locked = false;
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    })),
  };
  return { pool, isLocked: () => locked };
}

vi.mock('../subscription-utils', async (importOriginal) => {
  // Spread the real module so the canonical STORAGE_TIERS table (now the single
  // source of truth) is preserved; override only the tier-config resolvers.
  const actual = await importOriginal<typeof import('../subscription-utils')>();
  return {
    ...actual,
    getStorageConfigFromSubscription: vi.fn((tier: string) => {
      if (tier === 'free') return { name: 'Free', tier: 'free', quotaBytes: 500 * 1024 * 1024, maxFileSize: 500 * 1024 * 1024, maxConcurrentUploads: 3, maxFileCount: 100, features: [] };
      if (tier === 'pro') return { name: 'Pro', tier: 'pro', quotaBytes: 2 * 1024 * 1024 * 1024, maxFileSize: 10 * 1024 * 1024 * 1024, maxConcurrentUploads: 5, maxFileCount: 500, features: [] };
      return { name: 'Business', tier: 'business', quotaBytes: 50 * 1024 * 1024 * 1024, maxFileSize: 50 * 1024 * 1024 * 1024, maxConcurrentUploads: 10, maxFileCount: 5000, features: [] };
    }),
  };
});

import {
  getUserStorageQuota,
  checkStorageQuota,
  reserveConcurrentUploadSlot,
  updateStorageUsage,
  calculateActualStorageUsage,
  getOrgFileCount,
  getOrgStorageQuota,
  getUserFileCount,
  reconcileStorageUsage,
  userReferencesContentHash,
  toByteCount,
  sumStorageBytes,
  shouldChargeForStore,
  computeStorageCreditOnUnlink,
  formatBytes,
  parseBytes,
  STORAGE_TIERS,
  resolveUploadQuotaTarget,
  checkUploadQuotaTarget,
} from '../storage-limits';
import { storageRepository } from '../storage-repository';
import { reserveUploadSlot } from '../pending-uploads';

describe('storage-limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('STORAGE_TIERS', () => {
    it('STORAGE_TIERS_allTiers_areDefined', () => {
      expect(STORAGE_TIERS.free).toBeDefined();
      expect(STORAGE_TIERS.pro).toBeDefined();
      expect(STORAGE_TIERS.business).toBeDefined();
    });

    it('STORAGE_TIERS_freeTier_hasExpectedQuota', () => {
      expect(STORAGE_TIERS.free.quotaBytes).toBe(500 * 1024 * 1024);
      expect(STORAGE_TIERS.free.maxFileSize).toBe(500 * 1024 * 1024);
      expect(STORAGE_TIERS.free.maxConcurrentUploads).toBe(3);
      expect(STORAGE_TIERS.free.maxFileCount).toBe(100);
    });
  });

  describe('getUserStorageQuota', () => {
    it('getUserStorageQuota_withNonexistentUser_returnsNull', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue(undefined);

      const result = await getUserStorageQuota('nonexistent');

      expect(result).toBeNull();
      expect(storageRepository.findUserForStorage).toHaveBeenCalledWith('nonexistent');
    });

    it('getUserStorageQuota_withExistingFreeUser_returnsQuotaWithCorrectAvailableBytes', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1',
        storageUsedBytes: 100 * 1024 * 1024,
        subscriptionTier: 'free',
      });

      const result = await getUserStorageQuota('user-1');

      expect(result).not.toBeNull();
      expect(result!.tier).toBe('free');
      expect(result!.usedBytes).toBe(100 * 1024 * 1024);
      expect(result!.availableBytes).toBe(400 * 1024 * 1024);
      expect(result!.warningLevel).toBe('none');
    });

    it.each(['business', 'founder'])('A-9 applies Free storage limits to retired personal %s', async (subscriptionTier) => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 100, subscriptionTier,
      });
      const result = await getUserStorageQuota('user-1');
      expect(result).toMatchObject({ tier: 'free', usedBytes: 100, quotaBytes: 500 * 1024 * 1024 });
    });

    describe('storage add-on', () => {
      const GB = 1024 * 1024 * 1024;
      const future = new Date(Date.now() + 86_400_000);
      const past = new Date(Date.now() - 86_400_000);

      it('given a Pro user with 2 blocks, should add 100GB to the quota', async () => {
        vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'pro' });
        vi.mocked(storageRepository.findUserStorageAddon).mockResolvedValueOnce({ blocks: 2, graceBlocks: 0, graceUntil: null });
        const result = await getUserStorageQuota('user-1');
        expect(result).toMatchObject({ tier: 'pro', quotaBytes: 2 * GB + 100 * GB, addonBlocks: 2, addonBytes: 100 * GB });
      });

      it('given a decrease still paid through period end, should keep the paid blocks until the grace expires', async () => {
        vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'pro' });
        vi.mocked(storageRepository.findUserStorageAddon).mockResolvedValueOnce({ blocks: 1, graceBlocks: 3, graceUntil: future });
        expect((await getUserStorageQuota('user-1'))!.addonBlocks).toBe(3);
        vi.mocked(storageRepository.findUserStorageAddon).mockResolvedValueOnce({ blocks: 1, graceBlocks: 3, graceUntil: past });
        expect((await getUserStorageQuota('user-1'))!.addonBlocks).toBe(1);
      });

      it('given a Free user, should never read or count add-on blocks', async () => {
        vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free' });
        vi.mocked(storageRepository.findUserStorageAddon).mockClear();
        const result = await getUserStorageQuota('user-1');
        expect(result).toMatchObject({ quotaBytes: 500 * 1024 * 1024, addonBytes: 0 });
        expect(storageRepository.findUserStorageAddon).not.toHaveBeenCalled();
      });

      it('given a deployment without billing, should not count add-on blocks', async () => {
        vi.stubEnv('DEPLOYMENT_MODE', 'onprem');
        try {
          vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'pro' });
          vi.mocked(storageRepository.findUserStorageAddon).mockResolvedValueOnce({ blocks: 2, graceBlocks: 0, graceUntil: null });
          expect((await getUserStorageQuota('user-1'))!.addonBytes).toBe(0);
        } finally {
          vi.unstubAllEnvs();
        }
      });

      it('given an org with blocks, should add them to the Business quota', async () => {
        vi.mocked(storageRepository.sumOrgFileBytes).mockResolvedValueOnce(10 * GB);
        vi.mocked(storageRepository.findOrgStorageAddon).mockResolvedValueOnce({ blocks: 4, graceBlocks: 0, graceUntil: null });
        const quota = await getOrgStorageQuota('org-1');
        expect(quota).toMatchObject({ quotaBytes: 250 * GB, usedBytes: 10 * GB, availableBytes: 240 * GB, addonBlocks: 4 });
      });
    });

    it('getUserStorageQuota_withNullSubscriptionTier_defaultsToFree', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1',
        storageUsedBytes: 0,
        subscriptionTier: null,
      });

      const result = await getUserStorageQuota('user-1');

      expect(result).not.toBeNull();
      expect(result!.tier).toBe('free');
    });

    it('getUserStorageQuota_withUsageAt95Percent_returnsCriticalWarning', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1',
        storageUsedBytes: 490 * 1024 * 1024,
        subscriptionTier: 'free',
      });

      const result = await getUserStorageQuota('user-1');

      expect(result!.warningLevel).toBe('critical');
      expect(result!.utilizationPercent).toBeGreaterThanOrEqual(95);
    });

    it('getUserStorageQuota_withUsageAt80Percent_returnsWarning', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1',
        storageUsedBytes: 420 * 1024 * 1024,
        subscriptionTier: 'free',
      });

      const result = await getUserStorageQuota('user-1');

      expect(result!.warningLevel).toBe('warning');
    });
  });

  describe('checkStorageQuota', () => {
    it('checkStorageQuota_withNonexistentUser_returnsNotAllowed', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue(undefined);

      const result = await checkStorageQuota('nonexistent', 1024);

      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('User not found');
    });

    it('checkStorageQuota_withFileExceedingTierLimit_rejectsWithReason', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });

      const result = await checkStorageQuota('user-1', 600 * 1024 * 1024);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('exceeds');
      expect(result.requiredBytes).toBe(600 * 1024 * 1024);
    });

    it('checkStorageQuota_withInsufficientStorage_rejectsWithReason', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 499 * 1024 * 1024, subscriptionTier: 'free',
      });

      const result = await checkStorageQuota('user-1', 10 * 1024 * 1024);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Insufficient storage');
    });

    it('checkStorageQuota_withValidUpload_returnsAllowed', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findUserDriveIds).mockResolvedValue(['drive-1']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(5);

      const result = await checkStorageQuota('user-1', 1024);

      expect(result.allowed).toBe(true);
      expect(result.quota).toBeDefined();
    });

    it('checkStorageQuota_withFileCountAtLimit_rejectsWithReason', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findUserDriveIds).mockResolvedValue(['drive-1']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(100);

      const result = await checkStorageQuota('user-1', 1024);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('File count limit');
    });
  });

  describe('reserveConcurrentUploadSlot (#2154/#2225 — atomic check-and-reserve)', () => {
    it('reserveConcurrentUploadSlot_withNonexistentUser_returnsFalse', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue(undefined);

      expect(await reserveConcurrentUploadSlot('job-1', 'nonexistent', 1024)).toBe(false);
      expect(reserveUploadSlot).not.toHaveBeenCalled();
    });

    it('reserveConcurrentUploadSlot_delegatesToPendingUploadsWithTheResolvedTierLimit', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });
      vi.mocked(reserveUploadSlot).mockResolvedValue(true);

      expect(await reserveConcurrentUploadSlot('job-1', 'user-1', 1024)).toBe(true);
      // free tier maxConcurrentUploads is 3 per the mocked subscription config above.
      expect(reserveUploadSlot).toHaveBeenCalledWith('job-1', 'user-1', 1024, 3);
    });

    it('reserveConcurrentUploadSlot_withAtomicReserveDenied_returnsFalse', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });
      vi.mocked(reserveUploadSlot).mockResolvedValue(false);

      expect(await reserveConcurrentUploadSlot('job-1', 'user-1', 1024)).toBe(false);
    });
  });

  describe('updateStorageUsage', () => {
    it('updateStorageUsage_withNoExistingTx_createsNewTransaction', async () => {
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => {
        const mockTx = {} as never;
        return fn(mockTx);
      });
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1024 });
      vi.mocked(storageRepository.insertStorageEvent).mockResolvedValue(undefined);

      await updateStorageUsage('user-1', 1024, { eventType: 'upload', pageId: 'page-1' });

      const txCallback = vi.mocked(storageRepository.runTransaction).mock.calls[0][0];
      expect(typeof txCallback).toBe('function');
      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(
        {}, 'user-1', 1024,
      );
      expect(storageRepository.insertStorageEvent).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          userId: 'user-1',
          eventType: 'upload',
          pageId: 'page-1',
          sizeDelta: 1024,
          totalSizeAfter: 1024,
        }),
      );
    });

    it('updateStorageUsage_withExistingTx_usesProvidedTransaction', async () => {
      const existingTx = {} as never;
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1024 });
      vi.mocked(storageRepository.insertStorageEvent).mockResolvedValue(undefined);

      await updateStorageUsage('user-1', 1024, { eventType: 'upload' }, existingTx);

      expect(storageRepository.runTransaction).not.toHaveBeenCalled();
      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(
        existingTx, 'user-1', 1024,
      );
    });

    it('updateStorageUsage_withNoContext_skipsStorageEvent', async () => {
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => {
        return fn({} as never);
      });
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 0 });

      await updateStorageUsage('user-1', -500);

      expect(storageRepository.insertStorageEvent).not.toHaveBeenCalled();
    });
  });

  describe('calculateActualStorageUsage (H4 — reconcile basis = files.createdBy)', () => {
    it('returns 0 when the user created no files', async () => {
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([]);

      const result = await calculateActualStorageUsage('user-1');

      expect(result).toBe(0);
      expect(storageRepository.findFilesBilledToUser).toHaveBeenCalledWith('user-1');
    });

    it('sums the byte sizes of every file the user created (the charge population)', async () => {
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([
        { sizeBytes: 1024 },
        { sizeBytes: 2048 },
      ]);

      const result = await calculateActualStorageUsage('user-1');

      expect(result).toBe(3072);
    });

    it('does NOT scope to owned drives (cross-drive uploads are still the uploader\'s bytes)', async () => {
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 500 }]);

      await calculateActualStorageUsage('user-1');

      // The owner-drive query is the H4 bug; reconcile must not use it.
      expect(storageRepository.findUserDriveIds).not.toHaveBeenCalled();
    });
  });

  describe('userReferencesContentHash (H3)', () => {
    it('delegates to the repository with user, hash, and drive', async () => {
      vi.mocked(storageRepository.userReferencesContentHash).mockResolvedValue(true);

      const result = await userReferencesContentHash('user-1', 'a'.repeat(64), 'drive-1');

      expect(result).toBe(true);
      expect(storageRepository.userReferencesContentHash).toHaveBeenCalledWith('user-1', 'a'.repeat(64), 'drive-1');
    });
  });

  describe('WAL-9 (partial) getOrgFileCount', () => {
    it('getOrgFileCount_withNoOrgDrives_returnsZeroWithoutReadingFiles', async () => {
      vi.mocked(storageRepository.findOrgDriveIds).mockResolvedValue([]);
      expect(await getOrgFileCount('org-northwind')).toBe(0);
      expect(storageRepository.countFiles).not.toHaveBeenCalled();
    });

    it('getOrgFileCount_withOrgDrives_returnsTheCountFromTheRepository', async () => {
      vi.mocked(storageRepository.findOrgDriveIds).mockResolvedValue(['d-1', 'd-2']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(7);
      expect(await getOrgFileCount('org-northwind')).toBe(7);
      expect(storageRepository.countFiles).toHaveBeenCalledWith(['d-1', 'd-2']);
    });
  });

  describe('checkUploadQuotaTarget — the org payer arm', () => {
    it('counts the ORG file count for an org payer, never the uploader personal count', async () => {
      vi.mocked(storageRepository.findOrgDriveIds).mockResolvedValue(['d-1']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(3);
      const result = await checkUploadQuotaTarget(
        {
          payer: { kind: 'org', orgId: 'org-northwind' } as never,
          quota: { orgId: 'org-northwind', quotaBytes: 1 << 30, usedBytes: 0, availableBytes: 1 << 30, utilizationPercent: 0, tier: 'business', warningLevel: 'none' as const },
        },
        1024 * 1024,
      );
      expect(result.allowed).toBe(true);
      expect(storageRepository.countFiles).toHaveBeenCalledWith(['d-1']);
    });
  });

  describe('getUserFileCount', () => {
    it('getUserFileCount_withNoDrives_returnsZero', async () => {
      vi.mocked(storageRepository.findUserDriveIds).mockResolvedValue([]);

      expect(await getUserFileCount('user-1')).toBe(0);
    });

    it('getUserFileCount_withDrives_returnsCountFromRepository', async () => {
      vi.mocked(storageRepository.findUserDriveIds).mockResolvedValue(['drive-1']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(42);

      expect(await getUserFileCount('user-1')).toBe(42);
      expect(storageRepository.countFiles).toHaveBeenCalledWith(['drive-1']);
    });
  });

  describe('reconcileStorageUsage', () => {
    it('reconcileStorageUsage_withNonexistentUser_throwsUserNotFound', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue(undefined);

      await expect(reconcileStorageUsage('nonexistent', makeFakeLockPool().pool)).rejects.toThrow('User not found');
    });

    it('reconcileStorageUsage_withDriftBeyondTolerance_appliesTheDifferenceAsADelta', async () => {
      // #2225 review: same delta-based correction as the cron path — must not
      // overwrite with an absolute value that could clobber a concurrent write.
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1500 }]);
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1500 });

      const result = await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(expect.anything(), 'user-1', 500);
      expect(result).toEqual({ outcome: 'reconciled', previousUsage: 1000, actualUsage: 1500, difference: 500 });
    });

    it('reconcileStorageUsage_whenTheLockIsLostBeforeTheCorrection_appliesNothingAndRejects', async () => {
      // Once the reconcile lock's backend dies, the cron sweep can read and apply this same drift;
      // applying it here too would double-count it. The admin can simply retry.
      const lockClient = Object.assign(new EventEmitter(), {
        query: vi.fn(async (text: string) => (text.includes('pg_try_advisory_lock') ? { rows: [{ acquired: true }] } : { rows: [] })),
        release: vi.fn(),
      });
      const pool = { connect: vi.fn(async () => lockClient) };
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockImplementation(async () => {
        lockClient.emit('error', new Error('terminating connection due to administrator command'));
        return [{ sizeBytes: 1500 }];
      });
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));

      await expect(reconcileStorageUsage('user-1', pool)).rejects.toBeInstanceOf(AdvisoryLockLostError);
      expect(storageRepository.runTransaction).not.toHaveBeenCalled();
      expect(storageRepository.updateStorageInTx).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('reconcileStorageUsage_withDriftBeyondTolerance_writesReconcileAuditEvent', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1500 }]);
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1500 });

      await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.insertStorageEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userId: 'user-1',
          eventType: 'reconcile',
          sizeDelta: 500,
          totalSizeAfter: 1500,
        }),
      );
    });

    it('reconcileStorageUsage_withConcurrentWriteBetweenReadAndCorrection_reportsThePostCorrectionCounter', async () => {
      // The scan reads usedBytes=1000, derived=1500 (difference=500). A
      // concurrent charge lands +50 before the correction transaction runs, so
      // the counter is actually 1050 by then; the delta (+500) applies on top
      // of that, landing on 1550 — not the stale scan-time derived value 1500.
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1500 }]);
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1550 });

      const result = await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(expect.anything(), 'user-1', 500);
      expect(result).toEqual({ outcome: 'reconciled', previousUsage: 1000, actualUsage: 1550, difference: 500 });
    });

    it('reconcileStorageUsage_withDriftWithinTolerance_writesNothing', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1000 }]);

      const result = await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.updateStorageInTx).not.toHaveBeenCalled();
      expect(storageRepository.runTransaction).not.toHaveBeenCalled();
      expect(result).toEqual({ outcome: 'reconciled', previousUsage: 1000, actualUsage: 1000, difference: 0 });
    });

    it('reconcileStorageUsage_withARecentFilesRow_skipsTheCorrectionEvenThoughDriftExceedsTolerance (#2225 review — Codex round 5, upload/complete race)', async () => {
      // upload/complete's files-insert and its separate storageUsedBytes update
      // are non-atomic; if the insert already landed but the update hasn't,
      // derivedUsage looks drifted from quota.usedBytes even though nothing is
      // actually wrong yet. Applying that as a correction now would double-count
      // once the upload's own pending update lands.
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1500 }]);
      vi.mocked(storageRepository.findLastFileCreatedAtForUser).mockResolvedValue(new Date());

      const result = await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.updateStorageInTx).not.toHaveBeenCalled();
      expect(result).toEqual({ outcome: 'reconciled', previousUsage: 1000, actualUsage: 1000, difference: 500 });
    });

    it('reconcileStorageUsage_withAnOldFilesRow_appliesTheCorrectionNormally', async () => {
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 1000, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 1500 }]);
      vi.mocked(storageRepository.findLastFileCreatedAtForUser).mockResolvedValue(new Date(Date.now() - 3600_000));
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 1500 });

      const result = await reconcileStorageUsage('user-1', makeFakeLockPool().pool);

      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(expect.anything(), 'user-1', 500);
      expect(result).toEqual({ outcome: 'reconciled', previousUsage: 1000, actualUsage: 1500, difference: 500 });
    });

    it('reconcileStorageUsage_withLockAlreadyHeld_isACleanNoOpAndNeverReadsTheUser (#2225 review — concurrent admin triggers must not double-apply)', async () => {
      const { pool } = makeFakeLockPool();
      await pool.connect().then((c) => c.query('SELECT pg_try_advisory_lock(hashtext($1)) AS acquired'));

      const result = await reconcileStorageUsage('user-1', pool);

      expect(result).toEqual({ outcome: 'lock_busy' });
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
    });

    it('reconcileStorageUsage_withTwoConcurrentCallsForTheSameUser_appliesTheCorrectionOnlyOnce', async () => {
      // The exact race the P2 review flagged: two overlapping admin
      // `?reconcile=true` requests (or one overlapping the cron) both reading
      // materialized=0/derived=100 would, unserialized, each apply +100 and
      // land the counter at 200. Serializing on the shared lock key ensures
      // only one actually runs the correction.
      const { pool, isLocked } = makeFakeLockPool();
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({
        id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free',
      });
      vi.mocked(storageRepository.findFilesBilledToUser).mockResolvedValue([{ sizeBytes: 100 }]);
      vi.mocked(storageRepository.runTransaction).mockImplementation(async (fn) => fn({} as never));
      vi.mocked(storageRepository.updateStorageInTx).mockResolvedValue({ newUsage: 100 });

      const [first, second] = await Promise.all([
        reconcileStorageUsage('user-1', pool),
        reconcileStorageUsage('user-1', pool),
      ]);

      const outcomes = [first.outcome, second.outcome].sort();
      expect(outcomes).toEqual(['lock_busy', 'reconciled']);
      expect(storageRepository.updateStorageInTx).toHaveBeenCalledTimes(1);
      expect(storageRepository.updateStorageInTx).toHaveBeenCalledWith(expect.anything(), 'user-1', 100);
      expect(isLocked()).toBe(false);
    });
  });

  describe('formatBytes', () => {
    it('formatBytes_withZero_returnsZeroB', () => {
      expect(formatBytes(0)).toBe('0 B');
    });

    it('formatBytes_with1024_returns1KB', () => {
      expect(formatBytes(1024)).toBe('1 KB');
    });

    it('formatBytes_withOneMB_returns1MB', () => {
      expect(formatBytes(1024 * 1024)).toBe('1 MB');
    });

    it('formatBytes_withOneGB_returns1GB', () => {
      expect(formatBytes(1024 * 1024 * 1024)).toBe('1 GB');
    });
  });

  describe('parseBytes', () => {
    it('parseBytes_withBytesString_returnsBytes', () => {
      expect(parseBytes('500B')).toBe(500);
    });

    it('parseBytes_withKB_returnsCorrectBytes', () => {
      expect(parseBytes('1KB')).toBe(1024);
    });

    it('parseBytes_withMB_returnsCorrectBytes', () => {
      expect(parseBytes('10MB')).toBe(10 * 1024 * 1024);
    });

    it('parseBytes_withGB_returnsCorrectBytes', () => {
      expect(parseBytes('1GB')).toBe(1024 * 1024 * 1024);
    });

    it('parseBytes_withInvalidFormat_throwsError', () => {
      expect(() => parseBytes('invalid')).toThrow('Invalid size format');
    });

    it('parseBytes_withNullInput_throwsError', () => {
      expect(() => parseBytes(null as unknown as string)).toThrow('Invalid size parameter');
    });
  });

  describe('toByteCount', () => {
    it('passes through a positive integer', () => {
      expect(toByteCount(1024)).toBe(1024);
    });

    it('coerces a BIGINT-as-string to a number', () => {
      expect(toByteCount('2048')).toBe(2048);
    });

    it('floors a fractional value to an integer', () => {
      expect(toByteCount(1024.9)).toBe(1024);
    });

    it('treats null/undefined/negative/NaN as 0', () => {
      expect(toByteCount(null)).toBe(0);
      expect(toByteCount(undefined)).toBe(0);
      expect(toByteCount(-5)).toBe(0);
      expect(toByteCount('not-a-number')).toBe(0);
    });
  });

  describe('sumStorageBytes (H4)', () => {
    it('returns 0 for an empty population', () => {
      expect(sumStorageBytes([])).toBe(0);
    });

    it('sums numeric byte sizes', () => {
      expect(sumStorageBytes([{ sizeBytes: 100 }, { sizeBytes: 200 }, { sizeBytes: 300 }])).toBe(600);
    });

    it('sums BIGINT-as-string byte sizes (Postgres bigint mode)', () => {
      expect(sumStorageBytes([{ sizeBytes: '100' }, { sizeBytes: '250' }])).toBe(350);
    });

    it('ignores null/garbage rows so one bad row cannot poison the total', () => {
      expect(sumStorageBytes([{ sizeBytes: 100 }, { sizeBytes: null }, { sizeBytes: 'x' as unknown as string }])).toBe(100);
    });
  });

  describe('shouldChargeForStore (M8 — charge once, on first physical store)', () => {
    it('charges when the files row was newly inserted', () => {
      expect(shouldChargeForStore(true)).toBe(true);
    });

    it('does not charge on a dedup completion (row already existed)', () => {
      expect(shouldChargeForStore(false)).toBe(false);
    });
  });

  describe('computeStorageCreditOnUnlink (M8 — credit once, to the payer)', () => {
    const base = { createdBy: 'u1', drive: null, sizeBytes: 2048, deletedByThisCall: true, hadPhysicalBlob: true };

    it('credits a drive-less attachment\'s uploader the negative byte delta when this call deleted the row', () => {
      expect(computeStorageCreditOnUnlink(base)).toEqual({ userId: 'u1', deltaBytes: -2048 });
    });

    it('coerces BIGINT-as-string sizes and negates them', () => {
      expect(computeStorageCreditOnUnlink({ ...base, sizeBytes: '4096' })).toEqual({ userId: 'u1', deltaBytes: -4096 });
    });

    it('returns null when another reap already deleted the row (race-safe)', () => {
      expect(computeStorageCreditOnUnlink({ ...base, deletedByThisCall: false })).toBeNull();
    });

    it('returns null for a DB-only stub whose bytes were never persisted', () => {
      expect(computeStorageCreditOnUnlink({ ...base, hadPhysicalBlob: false })).toBeNull();
    });

    it('returns null when a drive-less attachment\'s createdBy was nulled by a user-delete cascade', () => {
      expect(computeStorageCreditOnUnlink({ ...base, createdBy: null })).toBeNull();
    });

    it('returns null for a zero / invalid byte size', () => {
      expect(computeStorageCreditOnUnlink({ ...base, sizeBytes: 0 })).toBeNull();
    });
  });

  // #2719 review P2-2: presign and the direct attachment path read the org's derived usage
  // (SUM over every file in the org) ONCE per request, then decide against that read.
  describe('WAL-9 (partial) upload quota target: resolved once, checked without re-reading', () => {
    const MB = 1024 * 1024;

    it('resolves an org drive to the org payer and the org quota with one usage read', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'lead-1', orgId: 'org-1' });
      vi.mocked(storageRepository.sumOrgFileBytes).mockResolvedValue(10 * MB);

      const target = await resolveUploadQuotaTarget('user-1', 'drive-org');

      expect(target?.payer).toEqual({ kind: 'org', orgId: 'org-1' });
      expect(target?.quota).toMatchObject({ orgId: 'org-1', tier: 'business', usedBytes: 10 * MB });
      expect(storageRepository.sumOrgFileBytes).toHaveBeenCalledTimes(1);
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
    });

    it('resolves a personal drive to the uploader and their personal quota', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'user-1', orgId: null });
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 0, subscriptionTier: 'free' });

      const target = await resolveUploadQuotaTarget('user-1', 'drive-own');

      expect(target?.payer).toEqual({ kind: 'user', userId: 'user-1' });
      expect(target?.quota).toMatchObject({ userId: 'user-1', tier: 'free' });
      expect(storageRepository.sumOrgFileBytes).not.toHaveBeenCalled();
    });

    it('resolves a member\'s upload into someone else\'s personal drive to the drive OWNER and the owner\'s quota — never the uploader\'s', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'owner-9', orgId: null });
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'owner-9', storageUsedBytes: 0, subscriptionTier: 'pro' });

      const target = await resolveUploadQuotaTarget('member-1', 'drive-theirs');

      expect(target?.payer).toEqual({ kind: 'user', userId: 'owner-9' });
      expect(target?.quota).toMatchObject({ userId: 'owner-9', tier: 'pro' });
      expect(storageRepository.findUserForStorage).toHaveBeenCalledWith('owner-9');
    });

    it('is null for a drive that does not exist: no payer is substituted', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue(undefined);

      expect(await resolveUploadQuotaTarget('user-1', 'drive-gone')).toBeNull();
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
    });

    it('is null when the uploader of a personal upload does not exist', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'user-1', orgId: null });
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue(undefined);

      expect(await resolveUploadQuotaTarget('ghost', 'drive-own')).toBeNull();
    });

    it('checks an org target against the org without re-reading the payer or the org usage', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'lead-1', orgId: 'org-1' });
      vi.mocked(storageRepository.sumOrgFileBytes).mockResolvedValue(10 * MB);
      vi.mocked(storageRepository.findOrgDriveIds).mockResolvedValue(['drive-org']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(3);
      const target = await resolveUploadQuotaTarget('user-1', 'drive-org');
      vi.clearAllMocks();
      vi.mocked(storageRepository.findOrgDriveIds).mockResolvedValue(['drive-org']);
      vi.mocked(storageRepository.countFiles).mockResolvedValue(3);

      const result = await checkUploadQuotaTarget(target, 60 * MB);

      expect(result.allowed).toBe(true);
      expect(storageRepository.sumOrgFileBytes).not.toHaveBeenCalled();
      expect(storageRepository.findDriveBillingFacts).not.toHaveBeenCalled();
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
      expect(storageRepository.findOrgDriveIds).toHaveBeenCalledWith('org-1');
    });

    it('refuses an org target whose remaining bytes cannot hold the file, before counting files', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'lead-1', orgId: 'org-1' });
      vi.mocked(storageRepository.sumOrgFileBytes).mockResolvedValue(50 * 1024 * MB);
      const target = await resolveUploadQuotaTarget('user-1', 'drive-org');

      const result = await checkUploadQuotaTarget(target, MB);

      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/Insufficient storage/);
      expect(storageRepository.countFiles).not.toHaveBeenCalled();
    });

    it('checks a personal target against the uploader with no second quota read', async () => {
      vi.mocked(storageRepository.findDriveBillingFacts).mockResolvedValue({ ownerId: 'user-1', orgId: null });
      vi.mocked(storageRepository.findUserForStorage).mockResolvedValue({ id: 'user-1', storageUsedBytes: 500 * MB, subscriptionTier: 'free' });
      const target = await resolveUploadQuotaTarget('user-1', 'drive-own');
      vi.clearAllMocks();

      const result = await checkUploadQuotaTarget(target, MB);

      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/Insufficient storage/);
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
    });

    it('refuses a missing target as a missing uploader', async () => {
      expect(await checkUploadQuotaTarget(null, MB)).toEqual({ allowed: false, reason: 'User not found' });
    });

    it('answers lock_busy as a clean no-op when another run holds the reconcile lock, and rethrows a pool connection failure', async () => {
      // The admin trigger loses the race against a scheduled sweep: nothing runs,
      // the caller retries or relies on the next sweep.
      const busyPool = {
        connect: vi.fn(async () => ({
          query: vi.fn(async () => ({ rows: [{ acquired: false }] })),
          release: vi.fn(),
        })),
      };
      expect(await reconcileStorageUsage('user-1', busyPool)).toEqual({ outcome: 'lock_busy' });
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();

      const exhaustedPool = {
        connect: vi.fn(async () => {
          throw new Error('pool exhausted');
        }),
      };
      await expect(reconcileStorageUsage('user-1', exhaustedPool)).rejects.toThrow('pool exhausted');
      expect(storageRepository.findUserForStorage).not.toHaveBeenCalled();
    });
  });

});
