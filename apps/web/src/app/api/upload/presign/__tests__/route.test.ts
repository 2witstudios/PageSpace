import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((r: unknown) => r !== null && typeof r === 'object' && 'error' in r),
  checkMCPCreateScope: vi.fn(() => null),
  isScopedMCPAuth: vi.fn(() => false), // Session/unscoped fixtures by default
}));

vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
  getUserDrivePermissions: vi.fn(),
}));

vi.mock('@pagespace/lib/permissions/app-permissions', () => ({
  getAppDriveAccessLevel: vi.fn(),
}));

vi.mock('@pagespace/lib/services/storage-limits', () => ({
  resolveUploadQuotaTarget: vi.fn(),
  checkUploadQuotaTarget: vi.fn(),
  reserveConcurrentUploadSlot: vi.fn(),
}));

vi.mock('@pagespace/lib/services/pending-uploads', () => ({
  releasePendingUpload: vi.fn(),
}));

vi.mock('@pagespace/lib/services/upload-semaphore', () => ({
  uploadSemaphore: { acquireUploadSlot: vi.fn(), releaseUploadSlot: vi.fn() },
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

vi.mock('@pagespace/lib/content-safety/upload-gate', () => ({ isUploadBlocked: vi.fn() }));

vi.mock('@/lib/upload/s3-effects', () => ({
  checkObjectExists: vi.fn(),
  issuePresignedPutUrl: vi.fn(),
}));

vi.mock('@/lib/upload/stored-file-access', () => ({ canReuseDriveFile: vi.fn() }));

import { POST } from '../route';
import { canReuseDriveFile } from '@/lib/upload/stored-file-access';
import { authenticateRequestWithOptions, checkMCPCreateScope } from '@/lib/auth';
import { getUserDrivePermissions } from '@pagespace/lib/permissions/permissions';
import { resolveUploadQuotaTarget, checkUploadQuotaTarget, reserveConcurrentUploadSlot } from '@pagespace/lib/services/storage-limits';
import { uploadSemaphore } from '@pagespace/lib/services/upload-semaphore';
import { checkObjectExists, issuePresignedPutUrl } from '@/lib/upload/s3-effects';
import { isUploadBlocked } from '@pagespace/lib/content-safety/upload-gate';

const VALID_HASH = 'a'.repeat(64);
const MOCK_URL = 'https://tigris.example.com/files/aaa.../original?X-Amz-Signature=abc';
const MOCK_SLOT = 'user-1-slot-abc';

function makeAuth(userId = 'user-1') {
  return { userId, tokenType: 'session' as const, tokenVersion: 0, sessionId: 's', role: 'user' as const, adminRoleVersion: 0 };
}

function makeQuota(tier = 'free' as const) {
  return { userId: 'user-1', tier, quotaBytes: 500 * 1024 * 1024, usedBytes: 0, availableBytes: 500 * 1024 * 1024, utilizationPercent: 0, warningLevel: 'none' as const };
}

function makeTarget(tier = 'free' as const) {
  return { payer: { kind: 'user' as const, userId: 'user-1' }, quota: makeQuota(tier) };
}

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/upload/presign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  contentHash: VALID_HASH,
  driveId: 'drive-1',
  filename: 'photo.jpg',
  mimeType: 'image/jpeg',
  fileSize: 1024,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue(makeAuth());
  vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: true, isAdmin: false, isMember: false, canEdit: true });
  vi.mocked(resolveUploadQuotaTarget).mockResolvedValue(makeTarget());
  vi.mocked(checkUploadQuotaTarget).mockResolvedValue({ allowed: true });
  vi.mocked(checkObjectExists).mockResolvedValue(false);
  vi.mocked(issuePresignedPutUrl).mockResolvedValue(MOCK_URL);
  vi.mocked(uploadSemaphore.acquireUploadSlot).mockResolvedValue(MOCK_SLOT);
  vi.mocked(reserveConcurrentUploadSlot).mockResolvedValue(true);
  // Default: the caller may reuse the stored file; the tests about who may not override this.
  vi.mocked(canReuseDriveFile).mockResolvedValue(true);
  vi.mocked(isUploadBlocked).mockResolvedValue(false);
});

describe('POST /api/upload/presign', () => {
  describe('authentication', () => {
    it('returns 401 when the request is not authenticated', async () => {
      vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ error: new Response(null, { status: 401 }) } as never);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(401);
    });
  });

  describe('scoped MCP tokens', () => {
    it('returns the scope error when the MCP token is not scoped to the drive', async () => {
      vi.mocked(checkMCPCreateScope).mockReturnValueOnce(
        new Response(JSON.stringify({ error: 'scope' }), { status: 403 }) as never,
      );
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(403);
      expect(issuePresignedPutUrl).not.toHaveBeenCalled();
    });
  });

  describe('storage quota', () => {
    it('returns 413 when the remaining storage/file-count quota is exceeded', async () => {
      vi.mocked(checkUploadQuotaTarget).mockResolvedValue({ allowed: false, reason: 'Quota exceeded' });
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(413);
      expect(uploadSemaphore.acquireUploadSlot).not.toHaveBeenCalled();
    });

    it('WAL-9 (partial) checks the quota of the drive being uploaded into, so an org drive checks the org, not the uploader', async () => {
      await POST(makeRequest(VALID_BODY));
      expect(resolveUploadQuotaTarget).toHaveBeenCalledWith(expect.any(String), VALID_BODY.driveId);
    });

    it('WAL-9 (partial) resolves the payer and its usage once per request and checks against that same read (#2719 review P2-2)', async () => {
      const orgTarget = {
        payer: { kind: 'org' as const, orgId: 'org-1' },
        quota: { orgId: 'org-1', tier: 'business' as const, quotaBytes: 50 * 1024 ** 3, usedBytes: 0, availableBytes: 50 * 1024 ** 3, utilizationPercent: 0, warningLevel: 'none' as const },
      };
      vi.mocked(resolveUploadQuotaTarget).mockResolvedValue(orgTarget);

      const res = await POST(makeRequest(VALID_BODY));

      expect(res.status).toBe(200);
      expect(resolveUploadQuotaTarget).toHaveBeenCalledTimes(1);
      expect(checkUploadQuotaTarget).toHaveBeenCalledTimes(1);
      expect(checkUploadQuotaTarget).toHaveBeenCalledWith(orgTarget, VALID_BODY.fileSize);
      expect(uploadSemaphore.acquireUploadSlot).toHaveBeenCalledWith('user-1', 'business', VALID_BODY.fileSize, expect.anything());
    });
  });

  describe('drive access', () => {
    it('returns 404 when the drive does not exist', async () => {
      vi.mocked(getUserDrivePermissions).mockResolvedValue(null);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(404);
    });

    it('returns 403 when the user cannot edit the drive', async () => {
      vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: false, isAdmin: false, isMember: true, canEdit: false });
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(403);
    });

    it('does not issue a presigned URL when drive access is denied', async () => {
      vi.mocked(getUserDrivePermissions).mockResolvedValue(null);
      await POST(makeRequest(VALID_BODY));
      expect(issuePresignedPutUrl).not.toHaveBeenCalled();
    });
  });

  describe('validation', () => {
    it('returns 400 when contentHash is not valid hex', async () => {
      const res = await POST(makeRequest({ ...VALID_BODY, contentHash: 'not-a-hash' }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/hex/i);
    });

    it('returns 400 when mimeType is blocked', async () => {
      const res = await POST(makeRequest({ ...VALID_BODY, mimeType: 'text/html' }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/not allowed/i);
    });

    it('returns 400 when required fields are missing', async () => {
      const { contentHash: _, ...incomplete } = VALID_BODY;
      const res = await POST(makeRequest(incomplete));
      expect(res.status).toBe(400);
    });

    it('returns 413 when file size exceeds the tier limit', async () => {
      vi.mocked(resolveUploadQuotaTarget).mockResolvedValue(makeTarget('free'));
      const overFreeLimit = { ...VALID_BODY, fileSize: 500 * 1024 * 1024 + 1 };
      const res = await POST(makeRequest(overFreeLimit));
      expect(res.status).toBe(413);
    });

    it('returns 500 when resolveUploadQuotaTarget returns null', async () => {
      vi.mocked(resolveUploadQuotaTarget).mockResolvedValue(null);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(500);
    });
  });

  describe('deduplication', () => {
    it('returns alreadyExists true without issuing a URL when the object already exists in S3', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(true);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.alreadyExists).toBe(true);
      expect(issuePresignedPutUrl).not.toHaveBeenCalled();
    });

    it('returns the S3 key so the client can call complete directly on dedup', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(true);
      const res = await POST(makeRequest(VALID_BODY));
      const body = await res.json();
      expect(body.key).toBe(`files/${VALID_HASH}/original`);
    });

    it('still reserves a slot and returns a jobId on dedup so the client can call complete', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(true);
      const res = await POST(makeRequest(VALID_BODY));
      const body = await res.json();
      expect(body.jobId).toBe(MOCK_SLOT);
      expect(uploadSemaphore.acquireUploadSlot).toHaveBeenCalled();
    });
  });

  describe('happy path', () => {
    it('issues a presigned PUT URL via issuePresignedPutUrl', async () => {
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(200);
      expect(issuePresignedPutUrl).toHaveBeenCalledWith(
        `uploads/staging/${MOCK_SLOT}`,
        'image/jpeg',
        1024,
        900,
      );
    });

    it('never signs a PUT for the content-addressed key itself (a re-PUT after /complete must not reach served bytes)', async () => {
      await POST(makeRequest(VALID_BODY));
      const signedKeys = vi.mocked(issuePresignedPutUrl).mock.calls.map((call) => call[0]);
      expect(signedKeys).not.toContain(`files/${VALID_HASH}/original`);
    });

    it('returns url, jobId, key, and expiresAt in the response', async () => {
      const res = await POST(makeRequest(VALID_BODY));
      const body = await res.json();
      expect(body.url).toBe(MOCK_URL);
      expect(body.jobId).toBe(MOCK_SLOT);
      expect(body.key).toBe(`files/${VALID_HASH}/original`);
      expect(typeof body.expiresAt).toBe('string');
    });

    it('reserves an upload slot via acquireUploadSlot with the server-trusted parameters', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(false);
      vi.mocked(canReuseDriveFile).mockResolvedValue(false);
      await POST(makeRequest(VALID_BODY));
      expect(uploadSemaphore.acquireUploadSlot).toHaveBeenCalledWith('user-1', 'free', 1024, {
        contentHash: VALID_HASH,
        driveId: 'drive-1',
        fileSize: 1024,
        mimeType: 'image/jpeg',
        filename: VALID_BODY.filename,
      });
    });

    it('reserves the pending-upload slot atomically after acquiring the semaphore permit', async () => {
      await POST(makeRequest(VALID_BODY));
      expect(reserveConcurrentUploadSlot).toHaveBeenCalledWith(MOCK_SLOT, 'user-1', 1024);
    });
  });

  describe('H3 — cross-tenant file claim defense', () => {
    it('honors the dedup fast-path when the object exists AND the caller already references the hash', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(true);
      vi.mocked(canReuseDriveFile).mockResolvedValue(true);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.alreadyExists).toBe(true);
      expect(issuePresignedPutUrl).not.toHaveBeenCalled();
    });

    it('answers alike whether or not the file is stored, when the caller may not reuse it: send the bytes', async () => {
      vi.mocked(canReuseDriveFile).mockResolvedValue(false);
      const answers = [];
      for (const stored of [true, false]) {
        vi.mocked(checkObjectExists).mockResolvedValue(stored);
        const res = await POST(makeRequest(VALID_BODY));
        const { expiresAt: _expiresAt, ...body } = await res.json();
        answers.push({ status: res.status, body });
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]).toMatchObject({ status: 200, body: { url: MOCK_URL } });
      // The bytes go to a key of this job's own, never to the stored file's.
      expect(vi.mocked(issuePresignedPutUrl).mock.calls[0][0]).toMatch(/^uploads\/staging\//);
      expect(checkObjectExists).not.toHaveBeenCalled();
    });

    it('issues a real PUT URL (no fast-path) when the object does not yet exist, even for a non-referencing caller', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(false);
      vi.mocked(canReuseDriveFile).mockResolvedValue(false);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.url).toBe(MOCK_URL);
      expect(body.alreadyExists).toBeUndefined();
    });

    it('checks references against the canonicalized (lowercased) hash', async () => {
      vi.mocked(checkObjectExists).mockResolvedValue(false);
      await POST(makeRequest({ ...VALID_BODY, contentHash: 'A'.repeat(64) }));
      expect(canReuseDriveFile).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }), 'a'.repeat(64), 'drive-1');
    });
  });

  describe('slot exhaustion', () => {
    it('returns 429 when no upload slot is available', async () => {
      vi.mocked(uploadSemaphore.acquireUploadSlot).mockResolvedValue(null);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(429);
    });

    it('does not attempt the atomic reservation when slot acquisition fails', async () => {
      vi.mocked(uploadSemaphore.acquireUploadSlot).mockResolvedValue(null);
      await POST(makeRequest(VALID_BODY));
      expect(reserveConcurrentUploadSlot).not.toHaveBeenCalled();
    });
  });

  describe('#2154/#2225 — cross-process concurrency gate (atomic pending_uploads reserve)', () => {
    it('returns 429 when the atomic reservation is denied (user at their live-upload limit on another process)', async () => {
      vi.mocked(reserveConcurrentUploadSlot).mockResolvedValue(false);
      const res = await POST(makeRequest(VALID_BODY));
      expect(res.status).toBe(429);
    });

    it('releases the in-process semaphore slot when the atomic reservation is denied', async () => {
      vi.mocked(reserveConcurrentUploadSlot).mockResolvedValue(false);
      await POST(makeRequest(VALID_BODY));
      expect(uploadSemaphore.releaseUploadSlot).toHaveBeenCalledWith(MOCK_SLOT);
    });
  });
});

describe('POST /api/upload/presign — content blocklist', () => {
  it('refuses a blocked hash with a neutral 422, before touching storage or reserving a slot', async () => {
    vi.mocked(isUploadBlocked).mockResolvedValue(true);

    const res = await POST(makeRequest(VALID_BODY));

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "This file can't be uploaded" });
    expect(checkObjectExists).not.toHaveBeenCalled();
    expect(uploadSemaphore.acquireUploadSlot).not.toHaveBeenCalled();
    expect(issuePresignedPutUrl).not.toHaveBeenCalled();
  });

  it('refuses a blocked hash even when the caller already references it (dedup fast-path)', async () => {
    vi.mocked(isUploadBlocked).mockResolvedValue(true);
    vi.mocked(checkObjectExists).mockResolvedValue(true);
    vi.mocked(canReuseDriveFile).mockResolvedValue(true);

    const res = await POST(makeRequest(VALID_BODY));

    expect(res.status).toBe(422);
    expect(uploadSemaphore.acquireUploadSlot).not.toHaveBeenCalled();
  });

  it('checks the canonical hash and names the user and drive for the audit trail', async () => {
    const request = makeRequest({ ...VALID_BODY, contentHash: VALID_HASH.toUpperCase() });

    await POST(request);

    expect(isUploadBlocked).toHaveBeenCalledWith({
      contentHash: VALID_HASH,
      userId: 'user-1',
      entryPoint: 'upload.presign',
      request,
      details: { driveId: 'drive-1' },
    });
  });

  it('does not consult the blocklist for a caller without edit access to the drive', async () => {
    vi.mocked(getUserDrivePermissions).mockResolvedValue({ hasAccess: true, isOwner: false, isAdmin: false, isMember: true, canEdit: false });

    const res = await POST(makeRequest(VALID_BODY));

    expect(res.status).toBe(403);
    expect(isUploadBlocked).not.toHaveBeenCalled();
  });

  it('leaves an unblocked hash unaffected', async () => {
    const res = await POST(makeRequest(VALID_BODY));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ url: MOCK_URL, jobId: MOCK_SLOT });
  });
});
