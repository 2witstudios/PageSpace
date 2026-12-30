import { createHash, randomBytes } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { UploadStore } from '../upload-store';

const HASH = 'a'.repeat(64);
const SERVED = `files/${HASH}/original`;
const LIMITS = { singleCopyMaxBytes: 100, copyPartBytes: 40, stalledMs: 50 };

type Input = Record<string, unknown>;
type Handler = (input: Input, options?: { abortSignal?: AbortSignal }) => unknown;

function storeWith(handlers: Record<string, Handler>) {
  const sent: Array<{ name: string; input: Input }> = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: Input }, options?: { abortSignal?: AbortSignal }) => {
    const name = command.constructor.name.replace('Command', '');
    sent.push({ name, input: command.input });
    limits.push([name, options?.abortSignal?.aborted === false]);
    return handlers[name]?.(command.input, options) ?? {};
  });
  return { store: new UploadStore({ send } as unknown as S3Client, 'bucket', LIMITS), sent };
}

/** No request may wait for storage forever, nor start on a limit that has already run out. */
const limits: Array<[name: string, limited: boolean]> = [];
afterEach(() => {
  const unlimited = limits.splice(0).filter(([, limited]) => !limited);
  expect(unlimited).toEqual([]);
});

const missing = () => { throw Object.assign(new Error('missing'), { name: 'NoSuchKey' }); };

describe('inspect', () => {
  it('hashes the staged object and counts its bytes', async () => {
    const bytes = Buffer.from('the whole file, in chunks');
    const { store, sent } = storeWith({ GetObject: () => ({ Body: (async function* () { yield bytes.subarray(0, 5); yield bytes.subarray(5); })() }) });
    expect(await store.inspect('up1', 10)).toMatchObject({ contentHash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length });
    expect(sent[0].input).toEqual({ Bucket: 'bucket', Key: 'uploads/staging/up1' });
  });

  it.each([[25, 7], [30, 10], [9, 9], [10, 3]])('works out the proof of the parts, however %i bytes arrive (%i at a time)', async (length, chunk) => {
    const bytes = randomBytes(length);
    const { store } = storeWith({ GetObject: () => ({ Body: (async function* () { for (let i = 0; i < length; i += chunk) yield bytes.subarray(i, i + chunk); })() }) });
    const sha = (...parts: Array<string | Buffer>) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest('hex');
    const digests = [0, 10, 20].filter((from) => from < length).map((from) => sha('up1', bytes.subarray(from, from + 10)));
    expect((await store.inspect('up1', 10))?.proof).toBe(sha(digests.join('')));
  });

  it('is null when there is no staged object', async () => {
    expect(await storeWith({ GetObject: missing }).store.inspect('up1', 10)).toBeNull();
  });

  it('gives up on a download that stops sending', async () => {
    const { store } = storeWith({
      GetObject: (_input, options) => ({
        Body: (async function* () {
          yield Buffer.from('start');
          await new Promise((_, reject) => options?.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason)));
        })(),
      }),
    });
    await expect(store.inspect('up1', 10)).rejects.toThrow('Storage stopped sending the file');
  });

  it('stops reading once told to', async () => {
    const stop = new AbortController();
    let sent = 0;
    const { store } = storeWith({
      GetObject: () => ({ Body: (async function* () { for (; sent < 100; sent += 1) { if (sent === 2) stop.abort(); yield Buffer.from('more'); } })() }),
    });
    await expect(store.inspect('up1', 10, stop.signal)).rejects.toThrow();
    expect(sent).toBe(2);
  });
});

describe('publish', () => {
  it('copies up to the limit in one request', async () => {
    const { store, sent } = storeWith({});
    expect(await store.publish('up1', HASH, 100)).toBe(true);
    expect(sent).toEqual([{ name: 'CopyObject', input: { Bucket: 'bucket', Key: SERVED, CopySource: 'bucket/uploads/staging/up1' } }]);
  });

  it('copies a larger one in ranges that cover it exactly, joined in order', async () => {
    const { store, sent } = storeWith({
      CreateMultipartUpload: () => ({ UploadId: 's3' }),
      UploadPartCopy: async (input) => {
        // The first range finishes last.
        await new Promise((resolve) => setTimeout(resolve, input.PartNumber === 1 ? 20 : 1));
        return { CopyPartResult: { ETag: `e${input.PartNumber}` } };
      },
    });
    expect(await store.publish('up1', HASH, 101)).toBe(true);
    expect(sent.filter((c) => c.name === 'UploadPartCopy').map((c) => c.input.CopySourceRange)).toEqual(['bytes=0-39', 'bytes=40-79', 'bytes=80-100']);
    expect(sent.at(-1)).toMatchObject({
      name: 'CompleteMultipartUpload',
      input: { Key: SERVED, MultipartUpload: { Parts: [{ ETag: 'e1', PartNumber: 1 }, { ETag: 'e2', PartNumber: 2 }, { ETag: 'e3', PartNumber: 3 }] } },
    });
  });

  it('drops a copy in ranges that fails, and serves nothing', async () => {
    const { store, sent } = storeWith({
      CreateMultipartUpload: () => ({ UploadId: 's3' }),
      UploadPartCopy: (input) => {
        if (input.PartNumber === 2) throw new Error('storage is down');
        return { CopyPartResult: { ETag: 'e' } };
      },
    });
    await expect(store.publish('up1', HASH, 101)).rejects.toThrow('storage is down');
    expect(sent.at(-1)).toMatchObject({ name: 'AbortMultipartUpload', input: { Key: SERVED, UploadId: 's3' } });
    expect(sent.some((c) => c.name === 'CompleteMultipartUpload')).toBe(false);
  });

  it('is false when the staged object is gone', async () => {
    expect(await storeWith({ CopyObject: missing }).store.publish('up1', HASH, 1)).toBe(false);
  });
});

it('discard removes the staged object', async () => {
  const { store, sent } = storeWith({});
  await store.discard('up1');
  expect(sent).toEqual([{ name: 'DeleteObject', input: { Bucket: 'bucket', Key: 'uploads/staging/up1' } }]);
});
