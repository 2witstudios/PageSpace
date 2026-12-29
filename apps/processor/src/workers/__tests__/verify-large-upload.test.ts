import { beforeEach, describe, expect, it, vi } from 'vitest';

const HASH = 'a'.repeat(64);
const mocks = vi.hoisted(() => ({
  rows: {
    beatMultipartVerification: vi.fn(),
    claimSilentVerifications: vi.fn(),
    failMultipartUpload: vi.fn(),
    findMultipartUpload: vi.fn(),
    recordVerifiedContent: vi.fn(),
  },
  store: { inspect: vi.fn(), publish: vi.fn(), discard: vi.fn() },
  originalExists: vi.fn(),
  detectContentType: vi.fn(),
  isAllowedContentType: vi.fn(),
  isHashBlocked: vi.fn(),
  requestFinalize: vi.fn(),
  deleteOriginalUnlessHeld: vi.fn(),
  owners: vi.fn(),
}));

vi.mock('@pagespace/lib/services/multipart-uploads', () => mocks.rows);
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({ isHashBlocked: mocks.isHashBlocked }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { processor: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, security: { warn: vi.fn() } },
}));
vi.mock('@pagespace/db/db', () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.owners }) }) }) } }));
vi.mock('@pagespace/db/operators', () => ({ eq: vi.fn() }));
vi.mock('@pagespace/db/schema/storage', () => ({ files: {} }));
vi.mock('../../cache/upload-store', () => ({ UploadStore: class { constructor() { return mocks.store; } } }));
vi.mock('../../s3-client', () => ({ createS3Client: vi.fn(), getS3Bucket: vi.fn() }));
vi.mock('../../server', () => ({ contentStore: { originalExists: mocks.originalExists } }));
vi.mock('../../services/processing-pipeline', () => ({ detectContentType: mocks.detectContentType, isAllowedContentType: mocks.isAllowedContentType }));
vi.mock('../../services/takedown-guard', () => ({ deleteOriginalUnlessHeld: mocks.deleteOriginalUnlessHeld }));
vi.mock('../../services/upload-finalize-client', () => ({ requestFinalize: mocks.requestFinalize }));

import { requeueSilentUploads, verifyLargeUpload } from '../verify-large-upload';

const UPLOAD = { id: 'up1', userId: 'u1', fileSize: 500, status: 'verifying', contentHash: null, detectedMimeType: null };
const enqueue = vi.fn();
const verify = () => verifyLargeUpload({ uploadId: 'up1' }, enqueue);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.rows.beatMultipartVerification.mockResolvedValue(undefined);
  mocks.rows.findMultipartUpload.mockResolvedValue(UPLOAD);
  mocks.store.inspect.mockResolvedValue({ contentHash: HASH, size: 500, sample: Buffer.from('x') });
  mocks.store.publish.mockResolvedValue(true);
  mocks.store.discard.mockResolvedValue(undefined);
  mocks.originalExists.mockResolvedValue(false);
  mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4' });
  mocks.isAllowedContentType.mockReturnValue(true);
  mocks.isHashBlocked.mockResolvedValue(false);
  mocks.requestFinalize.mockResolvedValue({ outcome: 'done', pageId: 'page-1' });
  mocks.owners.mockResolvedValue([]);
});

describe('verifyLargeUpload', () => {
  it('records the hash, publishes, finalizes, drops the staged copy and processes the page without reading it again', async () => {
    await verify();
    expect(mocks.rows.recordVerifiedContent).toHaveBeenCalledWith('up1', { contentHash: HASH, detectedMimeType: 'video/mp4' });
    expect(mocks.store.publish).toHaveBeenCalledWith('up1', HASH, 500);
    expect(mocks.requestFinalize).toHaveBeenCalledWith({ uploadId: 'up1', userId: 'u1', published: true });
    expect(mocks.store.discard).toHaveBeenCalledWith('up1');
    expect(enqueue).toHaveBeenCalledWith({ pageId: 'page-1', contentHash: HASH, verified: { size: 500, mimeType: 'video/mp4' } });
  });

  it.each([null, { ...UPLOAD, status: 'done' }, { ...UPLOAD, status: 'failed' }, { ...UPLOAD, status: 'uploading' }])('does nothing for %j', async (row) => {
    mocks.rows.findMultipartUpload.mockResolvedValue(row);
    await verify();
    expect(mocks.store.inspect).not.toHaveBeenCalled();
    expect(mocks.requestFinalize).not.toHaveBeenCalled();
  });

  it('does not read the file again on a retry', async () => {
    mocks.rows.findMultipartUpload.mockResolvedValue({ ...UPLOAD, contentHash: HASH, detectedMimeType: 'video/mp4' });
    await verify();
    expect(mocks.store.inspect).not.toHaveBeenCalled();
    expect(mocks.requestFinalize).toHaveBeenCalled();
  });

  it('refuses a file of another size than declared, or of a type that is not allowed, without publishing it', async () => {
    mocks.store.inspect.mockResolvedValueOnce({ contentHash: HASH, size: 499, sample: Buffer.alloc(0) });
    await verify();
    expect(mocks.rows.failMultipartUpload).toHaveBeenLastCalledWith('up1', expect.stringContaining('incomplete'));

    mocks.isAllowedContentType.mockReturnValue(false);
    await verify();
    expect(mocks.rows.failMultipartUpload).toHaveBeenLastCalledWith('up1', expect.stringContaining('not allowed'));

    expect(mocks.store.publish).not.toHaveBeenCalled();
    expect(mocks.store.discard).toHaveBeenCalledTimes(2);
  });

  it('never publishes a blocked file, but has the web app record the attempt', async () => {
    mocks.isHashBlocked.mockResolvedValue(true);
    await verify();
    expect(mocks.store.publish).not.toHaveBeenCalled();
    expect(mocks.requestFinalize).toHaveBeenCalledWith({ uploadId: 'up1', userId: 'u1', published: false });
    expect(mocks.store.discard).toHaveBeenCalled();
  });

  it('keeps the staged copy when the web app gave no answer, so a retry can finish', async () => {
    mocks.requestFinalize.mockRejectedValue(new Error('down'));
    await expect(verify()).rejects.toThrow('down');
    expect(mocks.store.discard).not.toHaveBeenCalled();
    expect(mocks.deleteOriginalUnlessHeld).not.toHaveBeenCalled();
  });

  describe('when the web app refuses the upload', () => {
    beforeEach(() => { mocks.requestFinalize.mockResolvedValue({ outcome: 'refused' }); });

    it('removes the bytes it had just published', async () => {
      await verify();
      expect(mocks.deleteOriginalUnlessHeld).toHaveBeenCalledWith(HASH);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('leaves bytes that were stored before', async () => {
      mocks.originalExists.mockResolvedValue(true);
      await verify();
      expect(mocks.deleteOriginalUnlessHeld).not.toHaveBeenCalled();
    });

    it('leaves bytes another upload of the same file has come to own', async () => {
      mocks.owners.mockResolvedValue([{ id: HASH }]);
      await verify();
      expect(mocks.deleteOriginalUnlessHeld).not.toHaveBeenCalled();
    });
  });

  it('tells the uploader when the staged file is gone', async () => {
    mocks.store.inspect.mockResolvedValue(null);
    await verify();
    expect(mocks.rows.failMultipartUpload).toHaveBeenCalledWith('up1', expect.stringContaining('could not be found'));
  });

  it('a staged copy it could not remove does not fail a finished upload', async () => {
    mocks.store.discard.mockRejectedValue(new Error('storage is down'));
    await verify();
    expect(enqueue).toHaveBeenCalled();
  });
});

it('requeueSilentUploads queues each silent upload, whatever happens to the others', async () => {
  mocks.rows.claimSilentVerifications.mockResolvedValue(['a', 'b']);
  const queue = vi.fn().mockRejectedValueOnce(new Error('queue')).mockResolvedValue('job');
  const now = new Date('2026-12-28T12:00:00Z');
  await requeueSilentUploads(queue, now);
  expect(queue.mock.calls).toEqual([[{ uploadId: 'a' }], [{ uploadId: 'b' }]]);
  expect(mocks.rows.claimSilentVerifications).toHaveBeenCalledWith(new Date('2026-12-28T11:57:00Z'), now);
});
