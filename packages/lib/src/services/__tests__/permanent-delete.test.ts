import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';
import { deletePermanently } from '../permanent-delete';

interface Version { key: string; id: string; latest?: boolean; etag?: string }

/** Storage as far as this needs it, over HTTP: the header only exists in a real request. */
let server: Server;
let client: S3Client;
let kept: Version[];
let live: Version[];
/** Storage that knows Tigris's header, or ignores it. */
let tigris: boolean;
let refuse: { method: string; status: number; code: string } | null;
let purged: string[];

beforeEach(async () => {
  [kept, live, tigris, refuse, purged] = [[], [], true, null, []];
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://storage');
    const soft = req.headers['x-tigris-soft-delete'] === 'true';
    res.setHeader('content-type', 'application/xml');
    if (refuse && refuse.method === req.method) {
      res.statusCode = refuse.status;
      return res.end(`<Error><Code>${refuse.code}</Code><Message>no</Message></Error>`);
    }
    if (req.method === 'DELETE') {
      const key = decodeURIComponent(url.pathname.slice('/bucket/'.length));
      const id = url.searchParams.get('versionId');
      if (tigris && !soft) res.statusCode = 400;
      else {
        purged.push(`${key}@${id}`);
        kept = kept.filter((v) => v.key !== key || v.id !== id);
        res.statusCode = 204;
      }
      return res.end();
    }
    const all = (tigris ? (soft ? kept : live) : [...live, ...kept]).filter((v) => v.key.startsWith(url.searchParams.get('prefix') ?? ''));
    // A page of two.
    const from = url.searchParams.has('key-marker') ? all.findIndex((v) => v.id === url.searchParams.get('version-id-marker')) + 1 : 0;
    const page = all.slice(from, from + 2);
    const more = from + 2 < all.length;
    const last = page[page.length - 1];
    return res.end(`<ListVersionsResult><IsTruncated>${more}</IsTruncated>${more && last ? `<NextKeyMarker>${last.key}</NextKeyMarker><NextVersionIdMarker>${last.id}</NextVersionIdMarker>` : ''}${
      page.map((v) => `<Version><Key>${v.key}</Key><VersionId>${v.id}</VersionId><IsLatest>${v.latest ?? false}</IsLatest>${v.etag ? `<ETag>${v.etag}</ETag>` : ''}</Version>`).join('')}</ListVersionsResult>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  client = new S3Client({
    region: 'auto', forcePathStyle: true, maxAttempts: 1, credentials: { accessKeyId: 'k', secretAccessKey: 's' },
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  });
});
afterEach(async () => {
  client.destroy();
  await new Promise((resolve) => server.close(resolve));
});

const run = (keys: string[], remove: () => Promise<unknown>) =>
  deletePermanently({ client, bucket: 'bucket', folders: ['a/', 'b/'], objects: keys.map((key) => ({ key })) }, remove);

describe('deletePermanently', () => {
  it('purges every version its own delete left, page by page, and leaves and counts the older ones', async () => {
    kept = [{ key: 'a/1', id: 'old' }, { key: 'c/1', id: 'other' }];
    const outcome = await run(['a/1', 'b/1'], async () => {
      kept.push(...['x', 'y', 'z'].map((id) => ({ key: 'a/1', id })), { key: 'b/1', id: 'w' });
      return 'removed';
    });
    expect(outcome).toEqual({ result: 'removed', purged: true, earlier: 1 });
    expect(kept.map((v) => v.id)).toEqual(['old', 'other']);
  });

  it('touches nothing but the exact keys being removed', async () => {
    live = [{ key: 'a/1', id: 'live', latest: true }, { key: 'a/2', id: 'live', latest: true }];
    const outcome = await run(['a/1'], async () => {
      // Deleted by others at the same moment: in the same folder, starting the same, and further down.
      kept.push(...['a/1', 'a/2', 'a/10', 'a/1.png', 'a/1/x', 'ab/1', 'b/1'].map((key, i) => ({ key, id: `v${i}` })));
    });
    expect(purged).toEqual(['a/1@v0']);
    expect(outcome.purged).toBe(false);
  });

  it('leaves an object that was replaced after it was listed, and says so', async () => {
    const outcome = await deletePermanently({ client, bucket: 'bucket', folders: ['a/'], objects: [{ key: 'a/1', etag: 'listed' }, { key: 'a/2', etag: 'listed' }] }, async () => {
      kept.push({ key: 'a/1', id: 'x', etag: 'replaced' }, { key: 'a/2', id: 'y', etag: 'listed' });
    });
    expect(outcome).toMatchObject({ purged: false });
    expect(purged).toEqual(['a/2@y']);
  });

  it('refuses a folder that could match its neighbours', async () => {
    const remove = vi.fn();
    await expect(deletePermanently({ client, bucket: 'bucket', folders: ['avatars/u1'], objects: [] }, remove)).rejects.toThrow('must end in');
    expect(remove).not.toHaveBeenCalled();
  });

  it('never deletes an object that is being served, on storage that ignores the header', async () => {
    tigris = false;
    await run(['a/new', 'a/current', 'a/1'], async () => {
      // Stored again at once under the keys being removed.
      live.push({ key: 'a/new', id: 'null', latest: true }, { key: 'a/current', id: 'v9', latest: true });
      kept.push({ key: 'a/1', id: 'v1' });
    });
    expect(purged).toEqual(['a/1@v1']);
  });

  it('does the delete on storage that has no versions', async () => {
    refuse = { method: 'GET', status: 501, code: 'NotImplemented' };
    const remove = vi.fn(async () => undefined);
    expect(await run(['a/1'], remove)).toMatchObject({ purged: true });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['listing', { method: 'GET', status: 403, code: 'AccessDenied' }],
    ['purging', { method: 'DELETE', status: 403, code: 'AccessDenied' }],
  ])('still deletes when %s is refused, and says that storage may keep it', async (_what, refusal) => {
    refuse = refusal;
    const remove = vi.fn(async () => void kept.push({ key: 'a/1', id: 'x' }));
    expect(await run(['a/1'], remove)).toMatchObject({ purged: false });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('purges nothing when the delete itself fails', async () => {
    kept = [{ key: 'a/1', id: 'old' }];
    await expect(run(['a/1'], () => Promise.reject(new Error('storage is down')))).rejects.toThrow('storage is down');
    expect(purged).toEqual([]);
  });
});
