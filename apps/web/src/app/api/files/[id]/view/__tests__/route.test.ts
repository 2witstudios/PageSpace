import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  verifyAuth: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      pages: { findFirst: vi.fn() },
      files: { findFirst: vi.fn() },
    },
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
}));
vi.mock('@pagespace/db/schema/storage', () => ({
  files: { id: 'id' },
}));

vi.mock('@pagespace/lib/utils/enums', () => ({
    PageType: { FILE: 'FILE' },
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserViewPage: vi.fn().mockResolvedValue(true),
}));
vi.mock('@pagespace/lib/content/page-types.config', () => ({
    isFilePage: vi.fn().mockReturnValue(true),
}));

vi.mock('@pagespace/lib/permissions/file-access', () => ({
    canUserAccessFile: vi.fn().mockResolvedValue(true),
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

const mockGeneratePresignedUrl = vi.fn().mockResolvedValue('https://fly.storage.tigris.dev/presigned-url');
vi.mock('@/lib/presigned-url', () => ({
  generatePresignedUrl: (...args: unknown[]) => mockGeneratePresignedUrl(...args),
  getPresignedUrlTtl: vi.fn().mockReturnValue(3600),
}));

const mockIsHashBlocked = vi.fn().mockResolvedValue(false);
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({
  isHashBlocked: (...args: unknown[]) => mockIsHashBlocked(...args),
}));

import { GET } from '../route';
import { verifyAuth } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { canUserAccessFile } from '@pagespace/lib/permissions/file-access';

const mockUserId = 'user_123';
const mockFileId = 'file-1';
const VALID_HASH = 'a'.repeat(64);

describe('GET /api/files/[id]/view', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsHashBlocked.mockResolvedValue(false);
    vi.mocked(verifyAuth).mockResolvedValue({ id: mockUserId, email: 'test@test.com' } as unknown as Awaited<ReturnType<typeof verifyAuth>>);
    mockGeneratePresignedUrl.mockResolvedValue('https://fly.storage.tigris.dev/presigned-url');
    vi.mocked(db.query.pages.findFirst).mockResolvedValue({
      id: mockFileId,
      title: 'test.pdf',
      type: 'FILE',
      filePath: VALID_HASH,
      mimeType: 'application/pdf',
      originalFileName: 'test.pdf',
      fileSize: 1024,
    } as never);
  });

  it('logs read audit event on file view', async () => {
    const request = new Request('http://localhost/api/files/file-1/view');

    await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(auditRequest).toHaveBeenCalledWith(
      request,
      { eventType: 'data.read', userId: mockUserId, resourceType: 'file', resourceId: mockFileId }
    );
  });

  it('redirects to presigned URL for file page', async () => {
    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://fly.storage.tigris.dev/presigned-url');
    // disposition=undefined (safe type), mimeType passed for ResponseContentType
    expect(mockGeneratePresignedUrl).toHaveBeenCalledWith(VALID_HASH, 'original', expect.any(Number), undefined, 'application/pdf');
  });

  it('redirects to presigned URL for DM-linked null-drive file', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
    vi.mocked(db.query.files.findFirst).mockResolvedValue({
      id: mockFileId,
      driveId: null,
      storagePath: VALID_HASH,
      mimeType: 'image/png',
      sizeBytes: 10,
    } as never);
    vi.mocked(canUserAccessFile).mockResolvedValue(true);

    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(307);
    expect(mockGeneratePresignedUrl).toHaveBeenCalledWith(VALID_HASH, 'original', expect.any(Number), undefined, 'image/png');
  });

  it('returns JSON url when Accept: application/json for file page', async () => {
    const request = new Request('http://localhost/api/files/file-1/view', {
      headers: { Accept: 'application/json' },
    });
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(200);
    const body = await response.json() as { url: string };
    expect(body.url).toBe('https://fly.storage.tigris.dev/presigned-url');
  });

  it('returns JSON url when Accept: application/json for attachment file', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
    vi.mocked(db.query.files.findFirst).mockResolvedValue({
      id: mockFileId,
      driveId: null,
      storagePath: VALID_HASH,
      mimeType: 'image/png',
      sizeBytes: 10,
    } as never);
    vi.mocked(canUserAccessFile).mockResolvedValue(true);

    const request = new Request('http://localhost/api/files/file-1/view', {
      headers: { Accept: 'application/json' },
    });
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(200);
    const body = await response.json() as { url: string };
    expect(body.url).toBe('https://fly.storage.tigris.dev/presigned-url');
  });

  it('normalizes legacy storagePath files/{hash}/original before presigning', async () => {
    const LEGACY_PATH = `files/${VALID_HASH}/original`;
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
    vi.mocked(db.query.files.findFirst).mockResolvedValue({
      id: mockFileId,
      driveId: null,
      storagePath: LEGACY_PATH,
      mimeType: 'image/png',
      sizeBytes: 10,
    } as never);
    vi.mocked(canUserAccessFile).mockResolvedValue(true);

    const request = new Request('http://localhost/api/files/file-1/view');
    await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    // Must pass bare hash, not the full legacy path
    expect(mockGeneratePresignedUrl).toHaveBeenCalledWith(VALID_HASH, 'original', expect.any(Number), undefined, 'image/png');
  });

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(verifyAuth).mockResolvedValue(null as never);

    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(401);
  });

  it('returns 403 when user lacks access to file page', async () => {
    const { canUserViewPage } = await import('@pagespace/lib/permissions/permissions');
    vi.mocked(canUserViewPage).mockResolvedValueOnce(false);

    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(403);
  });

  it('returns 403 when user lacks access to attachment file', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
    vi.mocked(db.query.files.findFirst).mockResolvedValue({
      id: mockFileId, driveId: null, storagePath: VALID_HASH, mimeType: 'image/png', sizeBytes: 10,
    } as never);
    vi.mocked(canUserAccessFile).mockResolvedValue(false);

    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(403);
  });

  it('returns 404 when file not found in either table', async () => {
    vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
    vi.mocked(db.query.files.findFirst).mockResolvedValue(null as never);

    const request = new Request('http://localhost/api/files/file-1/view');
    const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(404);
  });

  // An SVG or HTML file runs its scripts when a browser opens it, so storage must send it as a download.
  describe.each([
    ['image/svg+xml', /^attachment; filename="/],
    ['text/html', /^attachment; filename="/],
    ['image/png', undefined],
  ])('a file of type %s', (mimeType, disposition) => {
    const expected = disposition === undefined ? undefined : expect.stringMatching(disposition);

    it('is signed with the right disposition as a file page', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue({
        id: mockFileId, title: 'drawing', type: 'FILE', filePath: VALID_HASH, mimeType, originalFileName: 'drawing', fileSize: 10,
      } as never);
      await GET(new Request('http://localhost/api/files/file-1/view') as never, { params: Promise.resolve({ id: mockFileId }) });
      expect(mockGeneratePresignedUrl).toHaveBeenCalledWith(VALID_HASH, 'original', expect.any(Number), expected, mimeType);
    });

    it('is signed with the right disposition as a channel or DM attachment', async () => {
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
      vi.mocked(db.query.files.findFirst).mockResolvedValue({
        id: mockFileId, driveId: null, storagePath: VALID_HASH, mimeType, sizeBytes: 10,
      } as never);
      vi.mocked(canUserAccessFile).mockResolvedValue(true);
      await GET(new Request('http://localhost/api/files/file-1/view') as never, { params: Promise.resolve({ id: mockFileId }) });
      expect(mockGeneratePresignedUrl).toHaveBeenCalledWith(VALID_HASH, 'original', expect.any(Number), expected, mimeType);
    });
  });

  describe('content that was taken down', () => {
    it('answers a neutral 410 for a file page whose hash is blocked, and signs no URL', async () => {
      mockIsHashBlocked.mockResolvedValue(true);
      const request = new Request('http://localhost/api/files/file-1/view');

      const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ error: 'This file has been removed' });
      expect(mockIsHashBlocked).toHaveBeenCalledWith(VALID_HASH);
      expect(mockGeneratePresignedUrl).not.toHaveBeenCalled();
    });

    it('answers 410 for a channel or DM attachment whose hash is blocked, resolving the legacy key form', async () => {
      mockIsHashBlocked.mockResolvedValue(true);
      vi.mocked(db.query.pages.findFirst).mockResolvedValue(null as never);
      vi.mocked(db.query.files.findFirst).mockResolvedValue({
        id: 'legacy-file',
        driveId: 'drive-1',
        mimeType: 'image/png',
        storagePath: `files/${VALID_HASH}/original`,
      } as never);
      vi.mocked(canUserAccessFile).mockResolvedValue(true);
      const request = new Request('http://localhost/api/files/legacy-file/view', { headers: { Accept: 'application/json' } });

      const response = await GET(request as never, { params: Promise.resolve({ id: 'legacy-file' }) });

      expect(response.status).toBe(410);
      expect(mockIsHashBlocked).toHaveBeenCalledWith(VALID_HASH);
      expect(mockGeneratePresignedUrl).not.toHaveBeenCalled();
    });

    it('still answers 403, not 410, to someone with no access to the file', async () => {
      mockIsHashBlocked.mockResolvedValue(true);
      const { canUserViewPage } = await import('@pagespace/lib/permissions/permissions');
      vi.mocked(canUserViewPage).mockResolvedValueOnce(false);
      const request = new Request('http://localhost/api/files/file-1/view');

      const response = await GET(request as never, { params: Promise.resolve({ id: mockFileId }) });

      expect(response.status).toBe(403);
      expect(mockIsHashBlocked).not.toHaveBeenCalled();
    });
  });
});
