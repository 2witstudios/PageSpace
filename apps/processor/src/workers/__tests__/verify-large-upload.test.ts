import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HASH = 'a'.repeat(64);
const mocks = vi.hoisted(() => ({
  rows: {
    beatMultipartVerification: vi.fn(),
    claimSilentVerifications: vi.fn(),
    failMultipartUpload: vi.fn(),
    findMultipartUpload: vi.fn(),
    recordVerifiedContent: vi.fn(),
    markUnownedCopy: vi.fn(),
    removeUnownedCopy: vi.fn(),
    listUnownedCopies: vi.fn(),
  },
  store: { inspect: vi.fn(), publish: vi.fn(), discard: vi.fn() },
  detectContentType: vi.fn(),
  isAllowedContentType: vi.fn(),
  isHashBlocked: vi.fn(),
  requestFinalize: vi.fn(),
  deleteOriginalUnlessHeld: vi.fn(),
  isHeldForTakedown: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({ db: { execute: mocks.execute } }));

vi.mock('@pagespace/lib/services/multipart-uploads', () => mocks.rows);
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({ isHashBlocked: mocks.isHashBlocked }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { processor: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, security: { warn: vi.fn() } },
}));
vi.mock('../../cache/upload-store', () => ({ UploadStore: class { constructor() { return mocks.store; } } }));
vi.mock('../../s3-client', () => ({ createS3Client: vi.fn(), getS3Bucket: vi.fn() }));
vi.mock('../../server', () => ({}));
vi.mock('../../services/processing-pipeline', () => ({ detectContentType: mocks.detectContentType, isAllowedContentType: mocks.isAllowedContentType }));
vi.mock('../../services/takedown-guard', () => ({ deleteOriginalUnlessHeld: mocks.deleteOriginalUnlessHeld, isHeldForTakedown: mocks.isHeldForTakedown }));
vi.mock('../../services/upload-finalize-client', () => ({ requestFinalize: mocks.requestFinalize }));

import { removeUnownedCopies, requeueSilentUploads, verifyLargeUpload } from '../verify-large-upload';

const PROOF = 'c'.repeat(64);
const UPLOAD = { id: 'up1', userId: 'u1', fileSize: 500, target: { type: 'drive', driveId: 'd1' }, resultId: null, status: 'verifying', proof: PROOF, contentHash: null, detectedMimeType: null };
const enqueue = vi.fn();
const verify = () => verifyLargeUpload({ uploadId: 'up1' }, enqueue);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.rows.beatMultipartVerification.mockResolvedValue(true);
  mocks.execute.mockResolvedValue({ rows: [] });
  mocks.rows.findMultipartUpload.mockResolvedValue(UPLOAD);
  mocks.rows.markUnownedCopy.mockResolvedValue(true);
  mocks.store.inspect.mockResolvedValue({ contentHash: HASH, size: 500, proof: PROOF, sample: Buffer.from('x') });
  mocks.store.publish.mockResolvedValue(true);
  mocks.store.discard.mockResolvedValue(undefined);
  mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4' });
  mocks.isAllowedContentType.mockReturnValue(true);
  mocks.isHashBlocked.mockResolvedValue(false);
  mocks.isHeldForTakedown.mockResolvedValue(false);
  mocks.deleteOriginalUnlessHeld.mockResolvedValue(true);
  mocks.requestFinalize.mockResolvedValue({ outcome: 'done', pageId: 'page-1' });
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

  it('queues the page again when an earlier attempt finalized it but could not', async () => {
    enqueue.mockRejectedValueOnce(new Error('queue is down'));
    await expect(verify()).rejects.toThrow('queue is down');

    const done = { ...UPLOAD, status: 'done', resultId: 'page-1', contentHash: HASH, detectedMimeType: 'video/mp4' };
    mocks.rows.findMultipartUpload.mockResolvedValue(done);
    await verify();
    expect(enqueue).toHaveBeenLastCalledWith({ pageId: 'page-1', contentHash: HASH, verified: { size: 500, mimeType: 'video/mp4' } });
    expect(mocks.requestFinalize).toHaveBeenCalledTimes(1);

    mocks.rows.findMultipartUpload.mockResolvedValue({ ...done, target: { type: 'conversation', conversationId: 'c' }, resultId: HASH });
    await verify();
    expect(enqueue).toHaveBeenCalledTimes(2);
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

  it('refuses bytes the uploader did not prove to have, such as another object copied into a part', async () => {
    mocks.store.inspect.mockResolvedValue({ contentHash: HASH, size: 500, proof: 'd'.repeat(64), sample: Buffer.from('x') });
    await verify();
    expect(mocks.rows.failMultipartUpload).toHaveBeenCalledWith('up1', expect.stringContaining('not the one that was sent'));
    expect(mocks.rows.recordVerifiedContent).not.toHaveBeenCalled();
    expect(mocks.store.publish).not.toHaveBeenCalled();
    expect(mocks.requestFinalize).not.toHaveBeenCalled();
    expect(mocks.store.discard).toHaveBeenCalled();
  });

  describe('cancelled while it is read', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const reading = () => mocks.store.inspect.mockImplementation((_id: string, _partSize: number, signal: AbortSignal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));

    it('stops reading, and is not tried again', async () => {
      reading();
      const done = verify();
      await vi.advanceTimersByTimeAsync(10_000);
      mocks.rows.beatMultipartVerification.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(done).resolves.toBeUndefined();
      expect(mocks.rows.failMultipartUpload).not.toHaveBeenCalled();
      expect(mocks.rows.recordVerifiedContent).not.toHaveBeenCalled();
      expect(mocks.store.publish).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('goes on when the database does not answer', async () => {
      reading();
      void verify();
      await vi.advanceTimersByTimeAsync(0);
      mocks.rows.beatMultipartVerification.mockRejectedValue(new Error('down'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.store.inspect.mock.calls[0][2].aborted).toBe(false);
    });
  });

  it('writes down that it is about to publish, and does not once the upload is cancelled', async () => {
    mocks.store.publish.mockImplementation(async () => {
      expect(mocks.rows.markUnownedCopy).toHaveBeenCalledWith('up1', HASH);
      return true;
    });
    await verify();
    expect(mocks.store.publish).toHaveBeenCalledTimes(1);

    mocks.rows.markUnownedCopy.mockResolvedValue(false);
    await verify();
    expect(mocks.store.publish).toHaveBeenCalledTimes(1);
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
    expect(mocks.rows.removeUnownedCopy).not.toHaveBeenCalled();
  });

  describe('when the web app refuses the upload', () => {
    beforeEach(() => { mocks.requestFinalize.mockResolvedValue({ outcome: 'refused' }); });

    it('drops what was published', async () => {
      await verify();
      expect(mocks.rows.removeUnownedCopy).toHaveBeenCalledWith('up1', HASH, expect.any(Function));
      expect(enqueue).not.toHaveBeenCalled();
      const tx = {};
      await mocks.rows.removeUnownedCopy.mock.calls[0][2](tx);
      expect(mocks.isHeldForTakedown).toHaveBeenCalledWith(HASH, tx);
      expect(mocks.deleteOriginalUnlessHeld).toHaveBeenCalledWith(HASH, tx);
    });

    it('goes on looking for what storage did not remove, but leaves what a takedown holds', async () => {
      await verify();
      const remove = mocks.rows.removeUnownedCopy.mock.calls[0][2];
      mocks.deleteOriginalUnlessHeld.mockResolvedValue(false);
      await expect(remove()).rejects.toThrow('Storage did not remove the copy');
      mocks.isHeldForTakedown.mockResolvedValue(true);
      await expect(remove()).resolves.toBeUndefined();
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

it('requeueSilentUploads queues each silent upload that does not wait in the queue already, whatever happens to the others', async () => {
  const queue = vi.fn().mockRejectedValueOnce(new Error('queue')).mockResolvedValue('job');
  const now = new Date('2026-12-28T12:00:00Z');
  mocks.rows.claimSilentVerifications.mockResolvedValue(['a', 'waiting', 'b']);
  mocks.execute.mockResolvedValue({ rows: [{ uploadId: 'waiting' }] });
  await requeueSilentUploads(queue, now);
  expect(queue.mock.calls).toEqual([[{ uploadId: 'a' }], [{ uploadId: 'b' }]]);
  expect(mocks.rows.claimSilentVerifications).toHaveBeenCalledWith(new Date('2026-12-28T11:57:00Z'), now);
});

it('removeUnownedCopies drops each copy no job is working on, whatever happens to the others', async () => {
  mocks.rows.listUnownedCopies.mockResolvedValue([{ id: 'a', contentHash: HASH }, { id: 'b', contentHash: HASH }]);
  mocks.rows.removeUnownedCopy.mockRejectedValueOnce(new Error('storage is down')).mockResolvedValue(undefined);
  const now = new Date('2026-12-28T12:00:00Z');
  await removeUnownedCopies(now);
  expect(mocks.rows.removeUnownedCopy.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
  expect(mocks.rows.listUnownedCopies).toHaveBeenCalledWith(new Date('2026-12-28T11:57:00Z'), now);
});
