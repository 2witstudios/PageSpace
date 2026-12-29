import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { Operation } from '../../registry/define.js';
import { NetworkError, NotFoundError } from '../../errors.js';
import { uploadFile, type OperationInvoker } from '../upload-file.js';
import { LargeUploadError, MULTIPART_THRESHOLD_BYTES, type UploadProgress } from '../upload-large-file.js';

const PART = 16 * 1024 * 1024;
const SIZE = MULTIPART_THRESHOLD_BYTES + 10;
const PARTS = 5;
const HASH = 'a'.repeat(64);
const PAGE = { id: 'pg_1', contentHash: HASH };

/** A server that signs parts and a storage that keeps them. */
function fakeServer(over: Record<string, (input: never) => unknown> = {}) {
  const calls: string[] = [];
  const stored = new Map<number, number>();
  let signature = 0;
  const handlers: Record<string, (input: never) => unknown> = {
    'uploads.startMultipart': () => ({ jobId: 'job_1', partSize: PART, partCount: PARTS, expiresAt: 'later' }),
    'uploads.signParts': ({ partNumbers }: { partNumbers: number[] }) => ({
      parts: partNumbers.map((n) => ({ partNumber: n, size: 0, url: `https://storage.example/${n}?s=${++signature}` })),
      headers: { 'x-signed': 'yes' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      received: [...stored.keys()],
    }),
    'uploads.finishMultipart': () => ({ status: 'verifying' }),
    'uploads.multipartStatus': () => ({ status: 'done', page: PAGE, contentHash: HASH }),
    'uploads.cancelMultipart': () => ({ success: true }),
    ...over,
  };
  const client: OperationInvoker = {
    async invoke<TIn extends z.ZodType, TOut extends z.ZodType>(op: Operation<string, TIn, TOut>, input: z.infer<TIn>): Promise<z.infer<TOut>> {
      calls.push(op.name);
      const handler = handlers[op.name];
      if (!handler) throw new Error(`unexpected operation ${op.name}`);
      return handler(input as never) as z.infer<TOut>;
    },
  };
  const put = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    stored.set(Number(new URL(String(url)).pathname.slice(1)), (init?.body as Uint8Array).byteLength);
    return new Response(null, { status: 200 });
  });
  return { client, calls, stored, put };
}

const file = new Blob([new Uint8Array(SIZE)]);
/** Runs the clock until the upload settles, so waits between attempts take no time. */
async function upload(server: ReturnType<typeof fakeServer>, onProgress?: (p: UploadProgress) => void) {
  let settled = false;
  const result = uploadFile(server.client, { driveId: 'd', bytes: file, filename: 'a.mp4', mimeType: 'video/mp4' }, { fetch: server.put as unknown as typeof fetch, onProgress })
    .finally(() => { settled = true; });
  result.catch(() => undefined);
  while (!settled) await vi.advanceTimersByTimeAsync(1000);
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('uploadFile, above the threshold', () => {
  it('sends every byte once, a part at a time, with the signed headers alone, and returns the finished page', async () => {
    let proof = '';
    const server = fakeServer({ 'uploads.finishMultipart': (input: { proof: string }) => { proof = input.proof; return { status: 'verifying' }; } });
    const wholeFile = vi.spyOn(file, 'arrayBuffer');
    const progress: UploadProgress[] = [];

    const result = await upload(server, (p) => progress.push(p));

    expect(result).toEqual({ page: PAGE, contentHash: HASH, deduplicated: false });
    expect([...server.stored].sort(([a], [b]) => a - b)).toEqual([[1, PART], [2, PART], [3, PART], [4, PART], [5, 10]]);
    expect(server.put.mock.calls[0][1]?.headers).toEqual({ 'x-signed': 'yes' });
    expect(wholeFile).not.toHaveBeenCalled();
    expect(progress[progress.length - 2]).toEqual({ phase: 'uploading', sentBytes: SIZE, totalBytes: SIZE });
    expect(progress[progress.length - 1]).toEqual({ phase: 'checking' });
    expect(server.calls).not.toContain('uploads.presign');
    const sha = (...parts: Array<string | Uint8Array>) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest('hex');
    const digests = [PART, PART, PART, PART, 10].map((length) => sha('job_1', new Uint8Array(length)));
    expect(proof).toBe(sha(digests.join('')));
  });

  it('sends a failed part again, with a new URL, and only that part', async () => {
    const server = fakeServer();
    const good = server.put.getMockImplementation() as typeof server.put;
    let refused = '';
    server.put.mockImplementation(async (url, init) => {
      if (!refused && String(url).includes('/2?')) {
        refused = String(url);
        return new Response('expired', { status: 403 });
      }
      return good(url, init);
    });

    await upload(server);

    expect(server.put).toHaveBeenCalledTimes(PARTS + 1);
    const second = server.put.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/2?'));
    expect(second).toHaveLength(2);
    expect(second[1]).not.toBe(refused);
  });

  it('gives up on a part that never arrives, and cancels the upload', async () => {
    const server = fakeServer();
    server.put.mockRejectedValue(new TypeError('fetch failed'));
    await expect(upload(server)).rejects.toThrow('fetch failed');
    expect(server.calls[server.calls.length - 1]).toBe('uploads.cancelMultipart');
    expect(server.calls).not.toContain('uploads.finishMultipart');
  });

  it('sends the parts the server says did not arrive', async () => {
    let finishes = 0;
    const server: ReturnType<typeof fakeServer> = fakeServer({
      'uploads.finishMultipart': () => {
        if (++finishes > 1) return { status: 'verifying' };
        server.stored.delete(3);
        throw new Error('Some parts of the file have not arrived');
      },
    });
    await upload(server);
    expect(server.put).toHaveBeenCalledTimes(PARTS + 1);
    expect(server.stored.size).toBe(PARTS);
  });

  it('is left to the server when no answer comes to its finish, which may have arrived', async () => {
    const server = fakeServer({ 'uploads.finishMultipart': () => { throw new NetworkError('fetch failed'); } });
    await expect(upload(server)).rejects.toThrow('fetch failed');
    expect(server.calls).not.toContain('uploads.cancelMultipart');
  });

  it('asks again which parts arrived when the connection drops', async () => {
    let finishes = 0;
    let lookups = 0;
    const server: ReturnType<typeof fakeServer> = fakeServer();
    const invoke = server.client.invoke.bind(server.client);
    server.client.invoke = (async (op: { name: string }, input: { includeReceived?: boolean }) => {
      if (op.name === 'uploads.finishMultipart' && ++finishes === 1) {
        server.stored.delete(3);
        throw new Error('Some parts of the file have not arrived');
      }
      if (input.includeReceived && ++lookups === 1) throw new NetworkError('fetch failed');
      return invoke(op as never, input as never);
    }) as typeof server.client.invoke;
    await upload(server);
    expect(lookups).toBe(2);
    expect(server.stored.size).toBe(PARTS);
  });

  it('reports why the server refused the file, and does not cancel what is already decided', async () => {
    const server = fakeServer({ 'uploads.multipartStatus': () => ({ status: 'failed', error: 'This file type is not allowed' }) });
    await expect(upload(server)).rejects.toThrow(new LargeUploadError('This file type is not allowed'));
    expect(server.calls).not.toContain('uploads.cancelMultipart');
  });

  it('never sends bytes over plain http, and does not keep trying to', async () => {
    const server = fakeServer({
      'uploads.signParts': () => ({ parts: [1, 2, 3, 4, 5].map((n) => ({ partNumber: n, size: 0, url: `http://storage.example/${n}` })), headers: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    });
    await expect(upload(server)).rejects.toThrow(/insecure/);
    expect(server.put).not.toHaveBeenCalled();
    expect(server.calls.filter((name) => name === 'uploads.signParts')).toHaveLength(1);
  });

  it('uses the single PUT on a server from before uploads in parts', async () => {
    const server = fakeServer({
      'uploads.startMultipart': () => { throw new NotFoundError('Not found'); },
      'uploads.presign': () => ({ url: 'https://storage.example/1', jobId: 'j', key: 'k', expiresAt: 'later' }),
      'uploads.complete': () => ({ success: true, page: PAGE }),
    });
    expect((await upload(server)).page).toEqual(PAGE);
    expect(server.stored.get(1)).toBe(SIZE);
  });
});
