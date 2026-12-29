import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@aws-sdk/client-s3', () => ({
  ListObjectsV2Command: class {
    kind = 'list';
    constructor(public input: Record<string, unknown>) {}
  },
  DeleteObjectsCommand: class {
    kind = 'delete';
    constructor(public input: Record<string, unknown>) {}
  },
}));

const mockSend = vi.fn();
vi.mock('@/lib/presigned-url', () => ({
  getS3Client: () => ({ send: mockSend }),
  getS3Bucket: () => 'test-bucket',
}));

const rows = vi.hoisted(() => ({
  listExpiredMultipartUploads: vi.fn(),
  claimExpiredMultipartUpload: vi.fn(),
  deleteExpiredMultipartUpload: vi.fn(),
  liveUploadIds: vi.fn(),
}));
vi.mock('@pagespace/lib/services/multipart-uploads', () => rows);
const storage = vi.hoisted(() => ({ abortStorageUpload: vi.fn(), listUnfinishedStorageUploads: vi.fn() }));
vi.mock('../multipart-storage', () => storage);
const deleteStoredObject = vi.hoisted(() => vi.fn());
vi.mock('../s3-effects', () => ({ deleteStoredObject }));

import { sweepAbandonedMultipartUploads, sweepStaleUploadStaging } from '../upload-staging-sweep';

// The sweep's documented max age: a day.
const UPLOAD_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const NOW = new Date('2026-11-17T12:00:00Z');
const old = new Date(NOW.getTime() - UPLOAD_STAGING_MAX_AGE_MS - 1000);
const fresh = new Date(NOW.getTime() - 60_000);

type Sent = { kind: string; input: Record<string, unknown> };
const sent = (): Sent[] => mockSend.mock.calls.map((c) => c[0] as Sent);

beforeEach(() => {
  vi.clearAllMocks();
  rows.listExpiredMultipartUploads.mockResolvedValue([]);
  rows.claimExpiredMultipartUpload.mockResolvedValue(true);
  rows.deleteExpiredMultipartUpload.mockResolvedValue(true);
  rows.liveUploadIds.mockResolvedValue(new Set());
  storage.abortStorageUpload.mockResolvedValue(undefined);
  storage.listUnfinishedStorageUploads.mockResolvedValue({ uploads: [], next: null });
  deleteStoredObject.mockResolvedValue(undefined);
});

describe('sweepStaleUploadStaging', () => {
  it('deletes staging and holding objects older than the max age, and leaves fresh ones', async () => {
    mockSend.mockImplementation(async (cmd: Sent) => {
      if (cmd.kind === 'delete') return {};
      if (cmd.input.Prefix === 'uploads/staging/') {
        return { Contents: [{ Key: 'uploads/staging/old-1', LastModified: old }, { Key: 'uploads/staging/new-1', LastModified: fresh }] };
      }
      return { Contents: [{ Key: 'uploads/verifying/old-2', LastModified: old }] };
    });

    expect(await sweepStaleUploadStaging(NOW)).toBe(2);

    const deletes = sent().filter((c) => c.kind === 'delete');
    const keys = deletes.flatMap((c) => (c.input.Delete as { Objects: Array<{ Key: string }> }).Objects.map((o) => o.Key));
    expect(keys.sort()).toEqual(['uploads/staging/old-1', 'uploads/verifying/old-2']);
  });

  it('counts only objects actually deleted, and reports per-object delete errors as a failure', async () => {
    mockSend.mockImplementation(async (cmd: Sent) => {
      if (cmd.kind === 'delete') return { Errors: [{ Key: 'uploads/staging/old-2', Code: 'AccessDenied', Message: 'denied' }] };
      if (cmd.input.Prefix === 'uploads/staging/') {
        return { Contents: [{ Key: 'uploads/staging/old-1', LastModified: old }, { Key: 'uploads/staging/old-2', LastModified: old }] };
      }
      return { Contents: [] };
    });

    await expect(sweepStaleUploadStaging(NOW)).rejects.toThrow(/1 of 2 .*not deleted.*AccessDenied/);
  });

  it('only ever lists the two per-job prefixes, never the served files/ keys', async () => {
    mockSend.mockResolvedValue({ Contents: [] });

    await sweepStaleUploadStaging(NOW);

    const prefixes = sent().filter((c) => c.kind === 'list').map((c) => c.input.Prefix);
    expect(prefixes.sort()).toEqual(['uploads/staging/', 'uploads/verifying/']);
  });

  it('never deletes a key outside the per-job prefixes, even if a listing returns one', async () => {
    mockSend.mockImplementation(async (cmd: Sent) =>
      cmd.kind === 'delete' ? {} : { Contents: [{ Key: `files/${'a'.repeat(64)}/original`, LastModified: old }] });

    expect(await sweepStaleUploadStaging(NOW)).toBe(0);
    expect(sent().some((c) => c.kind === 'delete')).toBe(false);
  });

  it('reaches stale objects past many pages of fresh ones within a single run', async () => {
    const PAGES = 15;
    let staged = 0;
    mockSend.mockImplementation(async (cmd: Sent) => {
      if (cmd.kind === 'delete') return {};
      if (cmd.input.Prefix !== 'uploads/staging/') return { Contents: [] };
      const page = cmd.input.ContinuationToken ? Number(String(cmd.input.ContinuationToken).slice(1)) : 0;
      staged += 1;
      const last = page === PAGES - 1;
      return {
        Contents: [{ Key: `uploads/staging/p${page}`, LastModified: last ? old : fresh }],
        IsTruncated: !last,
        NextContinuationToken: last ? undefined : `t${page + 1}`,
      };
    });

    expect(await sweepStaleUploadStaging(NOW)).toBe(1);
    expect(staged).toBe(PAGES);
    const keys = sent().filter((c) => c.kind === 'delete')
      .flatMap((c) => (c.input.Delete as { Objects: Array<{ Key: string }> }).Objects.map((o) => o.Key));
    expect(keys).toEqual([`uploads/staging/p${PAGES - 1}`]);
  });

  it('leaves an old object whose large upload is still being checked', async () => {
    rows.liveUploadIds.mockResolvedValue(new Set(['busy']));
    mockSend.mockImplementation(async (cmd: Sent) =>
      cmd.kind === 'delete' || cmd.input.Prefix !== 'uploads/staging/' ? {} : { Contents: [{ Key: 'uploads/staging/busy', LastModified: old }] });

    expect(await sweepStaleUploadStaging(NOW)).toBe(0);
    expect(sent().some((c) => c.kind === 'delete')).toBe(false);
  });
});

describe('sweepAbandonedMultipartUploads', () => {
  it('removes the parts and the object before the row that knows of them', async () => {
    const order: string[] = [];
    rows.listExpiredMultipartUploads.mockResolvedValue([{ id: 'gone', storageUploadId: 's3-1' }]);
    storage.abortStorageUpload.mockImplementation(async () => { order.push('abort'); });
    deleteStoredObject.mockImplementation(async () => { order.push('object'); });
    rows.deleteExpiredMultipartUpload.mockImplementation(async () => { order.push('row'); return true; });

    expect(await sweepAbandonedMultipartUploads(NOW)).toBe(1);

    expect(order).toEqual(['abort', 'object', 'row']);
    expect(storage.abortStorageUpload).toHaveBeenCalledWith('uploads/staging/gone', 's3-1');
  });

  it('touches nothing of an upload that came back to life first', async () => {
    rows.listExpiredMultipartUploads.mockResolvedValue([{ id: 'back', storageUploadId: 's3-1' }]);
    rows.claimExpiredMultipartUpload.mockResolvedValue(false);
    expect(await sweepAbandonedMultipartUploads(NOW)).toBe(0);
    expect(storage.abortStorageUpload).not.toHaveBeenCalled();
    expect(deleteStoredObject).not.toHaveBeenCalled();
  });

  it('keeps the row when storage could not drop the parts, goes on with the others, and says so', async () => {
    rows.listExpiredMultipartUploads.mockResolvedValue([{ id: 'stuck', storageUploadId: 's3-1' }, { id: 'fine', storageUploadId: null }]);
    storage.abortStorageUpload.mockRejectedValue(new Error('storage is down'));

    await expect(sweepAbandonedMultipartUploads(NOW)).rejects.toThrow(/1 abandoned uploads were not removed \(1 were\)/);

    expect(rows.deleteExpiredMultipartUpload.mock.calls.map(([id]) => id)).toEqual(['fine']);
  });

  it('aborts old uploads no row knows of, on every page, and leaves fresh and live ones', async () => {
    const upload = (id: string, initiatedAt: Date) => ({ key: `uploads/staging/${id}`, storageUploadId: `s3-${id}`, initiatedAt });
    rows.liveUploadIds.mockResolvedValue(new Set(['live']));
    const next = { key: 'uploads/staging/orphan-1', storageUploadId: 's3-orphan-1' };
    storage.listUnfinishedStorageUploads
      .mockResolvedValueOnce({ uploads: [upload('orphan-1', old), upload('fresh', fresh), upload('live', old)], next })
      .mockResolvedValueOnce({ uploads: [upload('orphan-2', old)], next: null });

    expect(await sweepAbandonedMultipartUploads(NOW)).toBe(2);

    expect(storage.listUnfinishedStorageUploads).toHaveBeenNthCalledWith(2, 'uploads/staging/', next);
    expect(storage.abortStorageUpload.mock.calls.map(([, id]) => id)).toEqual(['s3-orphan-1', 's3-orphan-2']);
  });

  it('aborts a copy to the served key that was cut off, once it is a day old', async () => {
    const served = `files/${'a'.repeat(64)}/original`;
    storage.listUnfinishedStorageUploads.mockImplementation(async (prefix: string) => ({
      uploads: prefix === 'files/' ? [{ key: served, storageUploadId: 'cut-off', initiatedAt: old }, { key: served, storageUploadId: 'copying', initiatedAt: fresh }] : [],
      next: null,
    }));
    expect(await sweepAbandonedMultipartUploads(NOW)).toBe(1);
    expect(storage.abortStorageUpload.mock.calls).toEqual([[served, 'cut-off']]);
    expect(deleteStoredObject).not.toHaveBeenCalled();
  });
});
