/** Reading originals without holding them: hashing, sampling, copying to disk, and the size limit. */
import { createHash } from 'crypto';
import { mkdtemp, readFile, rm, stat } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { ContentStore, OriginalTooLargeError } from '../content-store';
import { encryptBuffer } from '../envelope-crypto';

const KEY = 'content-store-master-key-at-least-32-chars!!';
const HASH = 'a'.repeat(64);
const FILE = Buffer.from(Array.from({ length: 30_000 }, (_, i) => (i * 31) % 251));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** One stored object, sent in small chunks. `reads` counts the bytes handed out. */
function storeWith(object: Buffer | null, masterKey = KEY, chunkSize = 1000) {
  const seen = { reads: 0, closed: 0, ranges: [] as string[] };
  const send = vi.fn(async (command: { constructor: { name: string }; input: { Range?: string } }) => {
    if (!object) throw Object.assign(new Error('Not found'), { name: 'NoSuchKey' });
    if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: object.length };
    const { Range } = command.input;
    if (Range) seen.ranges.push(Range);
    const [from, to] = Range ? Range.replace('bytes=', '').split('-').map(Number) : [0, object.length - 1];
    const body = object.subarray(from, to + 1);
    return {
      ContentLength: body.length,
      Body: (async function* () {
        try {
          for (let at = 0; at < body.length; at += chunkSize) {
            const chunk = body.subarray(at, at + chunkSize);
            seen.reads += chunk.length;
            yield chunk;
          }
        } finally {
          seen.closed++;
        }
      })(),
    };
  });
  return { store: new ContentStore({ send } as unknown as S3Client, 'bucket', { enabled: false, masterKey }), seen };
}

const tampered = () => {
  const envelope = encryptBuffer(FILE, KEY);
  envelope[envelope.length - 1] ^= 1;
  return envelope;
};

describe('openOriginal', () => {
  it.each([
    ['stored as it is', FILE, false],
    ['encrypted', encryptBuffer(FILE, KEY), true],
    ['shorter than an encryption header', FILE.subarray(0, 10), false],
    ['empty', Buffer.alloc(0), false],
  ])('%s: streams the file and tells its size', async (_name, object, encrypted) => {
    const plain = encrypted ? FILE : object;
    for (const chunkSize of [1, 63, 64, 65, 1000, 100_000]) {
      const original = await storeWith(object, KEY, chunkSize).store.openOriginal(HASH);
      const chunks: Buffer[] = [];
      for await (const chunk of original!.stream) chunks.push(chunk);
      expect(Buffer.concat(chunks).equals(plain)).toBe(true);
      expect(original).toMatchObject({ size: plain.length, encrypted });
    }
  });

  it('never hands over the end of a tampered file', async () => {
    const original = await storeWith(tampered()).store.openOriginal(HASH);
    let received = 0;
    await expect((async () => {
      for await (const chunk of original!.stream) received += chunk.length;
    })()).rejects.toThrow();
    expect(received).toBeLessThan(FILE.length);
  });

  it('ends the download when the reader stops early', async () => {
    const { store, seen } = storeWith(FILE);
    for await (const _chunk of (await store.openOriginal(HASH))!.stream) break;
    expect(seen.closed).toBe(1);
    expect(seen.reads).toBeLessThan(FILE.length);
  });

  it('is null for an absent object, and throws when storage fails', async () => {
    expect(await storeWith(null).store.openOriginal(HASH)).toBeNull();
    const send = vi.fn().mockRejectedValue(new Error('connection reset'));
    await expect(new ContentStore({ send } as unknown as S3Client, 'bucket').openOriginal(HASH)).rejects.toThrow('connection reset');
  });
});

describe('getOriginal', () => {
  it('returns a file of exactly the limit', async () => {
    expect((await storeWith(FILE).store.getOriginal(HASH, FILE.length))!.equals(FILE)).toBe(true);
    expect((await storeWith(encryptBuffer(FILE, KEY)).store.getOriginal(HASH, FILE.length))!.equals(FILE)).toBe(true);
  });

  it('refuses a larger file after its first bytes', async () => {
    const { store, seen } = storeWith(FILE);
    await expect(store.getOriginal(HASH, FILE.length - 1)).rejects.toBeInstanceOf(OriginalTooLargeError);
    expect(seen.reads).toBeLessThanOrEqual(1000);
    expect(seen.closed).toBe(1);
  });

  it('is null when a tampered file fails decryption', async () => {
    expect(await storeWith(tampered()).store.getOriginal(HASH, FILE.length)).toBeNull();
  });
});

describe('inspectOriginal', () => {
  it.each([['plain', FILE, false], ['encrypted', encryptBuffer(FILE, KEY), true]])('%s: hashes the file itself', async (_name, object, encrypted) => {
    expect(await storeWith(object).store.inspectOriginal(HASH)).toEqual({
      contentHash: sha256(FILE),
      size: FILE.length,
      sample: Buffer.concat([FILE.subarray(0, 4096), FILE.subarray(-4096)]),
      encrypted,
    });
  });

  it('is null for an absent object', async () => {
    expect(await storeWith(null).store.inspectOriginal(HASH)).toBeNull();
  });
});

describe('sampleOriginal', () => {
  it('reads only the two ends', async () => {
    const { store, seen } = storeWith(FILE);
    const sampled = await store.sampleOriginal(HASH);
    expect(seen.ranges).toEqual(['bytes=0-4095', 'bytes=25904-29999']);
    expect(seen.reads).toBe(8192);
    expect(sampled).toEqual({ sample: Buffer.concat([FILE.subarray(0, 4096), FILE.subarray(-4096)]), encrypted: false });
  });

  it.each([1, 100, 5000])('returns a file of %i bytes whole', async (length) => {
    const file = FILE.subarray(0, length);
    expect((await storeWith(file).store.sampleOriginal(HASH))!.sample.equals(file)).toBe(true);
  });

  it('samples the file inside an encrypted object', async () => {
    const sampled = await storeWith(encryptBuffer(FILE, KEY)).store.sampleOriginal(HASH);
    expect(sampled!.encrypted).toBe(true);
    expect(sampled!.sample.subarray(0, 4096).equals(FILE.subarray(0, 4096))).toBe(true);
  });

  it('is null for an absent object', async () => {
    expect(await storeWith(null).store.sampleOriginal(HASH)).toBeNull();
  });
});

describe('streamOriginalToFile', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'content-store-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it.each([['plain', FILE], ['encrypted', encryptBuffer(FILE, KEY)]])('%s: writes the file itself', async (_name, object) => {
    const dest = path.join(dir, 'nested', 'out');
    await storeWith(object).store.streamOriginalToFile(HASH, dest);
    expect((await readFile(dest)).equals(FILE)).toBe(true);
  });

  it('leaves nothing behind when decryption fails', async () => {
    const dest = path.join(dir, 'out');
    await expect(storeWith(tampered()).store.streamOriginalToFile(HASH, dest)).rejects.toThrow();
    await expect(stat(dest)).rejects.toThrow();
  });

  it('throws for an absent object', async () => {
    await expect(storeWith(null).store.streamOriginalToFile(HASH, path.join(dir, 'out'))).rejects.toThrow('not found');
  });
});
