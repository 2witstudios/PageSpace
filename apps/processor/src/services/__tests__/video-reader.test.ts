import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import http from 'http';
import https from 'https';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  presignOriginal: vi.fn(),
  headOriginalSize: vi.fn(),
  streamOriginalToFile: vi.fn(),
  saveCache: vi.fn(),
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../server', () => ({ contentStore: store }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { processor: { info: vi.fn(), warn, error: vi.fn() } } }));

import { probeVideo, readStoredVideo, renderVideoThumbnail } from '../video-reader';

const HASH = 'a'.repeat(64);

const encoders = (() => {
  try {
    return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    return '';
  }
})();
const hasFfmpeg = encoders !== '';
/** Not every ffmpeg build can write webp; the one in the image can. */
const itWithWebp = it.skipIf(!encoders.includes('webp'));

beforeEach(() => {
  vi.clearAllMocks();
  store.saveCache.mockResolvedValue({});
});

describe('readStoredVideo, whatever ffmpeg does', () => {
  it('never throws, and keeps the presigned URL out of the log', async () => {
    store.presignOriginal.mockResolvedValue('http://127.0.0.1:1/video?X-Amz-Signature=secret-signature');
    expect(await readStoredVideo(HASH, false)).toEqual({});
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-signature');
  });

  it('does not decrypt an enormous video to disk', async () => {
    store.headOriginalSize.mockResolvedValue(5 * 1024 ** 3);
    expect(await readStoredVideo(HASH, true)).toEqual({});
    expect(store.streamOriginalToFile).not.toHaveBeenCalled();
    expect(store.presignOriginal).not.toHaveBeenCalled();
  });
});

// The image installs ffmpeg; a machine without it cannot run these.
describe.skipIf(!hasFfmpeg)('with the real ffmpeg', () => {
  let dir: string;
  let server: http.Server;
  let origin: string;
  const requested: string[] = [];
  let sent = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-reader-'));
    const make = (name: string, args: string[]) =>
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=2', ...args, path.join(dir, name)]);
    make('video.mp4', ['-c:v', 'mpeg4']);
    make('video.mkv', ['-c:v', 'mpeg4']);
    make('video.avi', ['-c:v', 'mpeg4']);
    // An mp4 whose index is at the end, behind 40 MB nobody needs: what a camera writes.
    const mp4 = await fs.readFile(path.join(dir, 'video.mp4'));
    const moov = mp4.lastIndexOf(Buffer.from('moov')) - 4;
    const padding = Buffer.alloc(40 * 1024 * 1024);
    padding.writeUInt32BE(padding.length, 0);
    padding.write('free', 4);
    await fs.writeFile(path.join(dir, 'large.mp4'), Buffer.concat([mp4.subarray(0, moov), padding, mp4.subarray(moov)]));

    server = http.createServer(async (req, res) => {
      requested.push(req.url!);
      const file = await fs.readFile(path.join(dir, path.basename(req.url!.split('?')[0]))).catch(() => null);
      if (!file) return void res.writeHead(404).end();
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
      const from = range ? Number(range[1]) : 0;
      const to = range?.[2] ? Number(range[2]) : file.length - 1;
      res.writeHead(range ? 206 : 200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': to - from + 1,
        ...(range ? { 'Content-Range': `bytes ${from}-${to}/${file.length}` } : {}),
      });
      for (let at = from; at <= to && !res.destroyed; at += 65_536) {
        const chunk = file.subarray(at, Math.min(at + 65_536, to + 1));
        sent += chunk.length;
        if (!res.write(chunk)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    requested.length = 0;
    sent = 0;
  });

  it('sends no signed request to a server whose certificate is not trusted', async () => {
    const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const reached = vi.fn();
    const impostor = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, (_req, res) => {
      reached();
      res.end();
    });
    await new Promise<void>((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    try {
      await expect(probeVideo(`https://localhost:${(impostor.address() as AddressInfo).port}/video.mp4?signature=x`)).rejects.toThrow();
      expect(reached).not.toHaveBeenCalled();
    } finally {
      impostor.close();
    }
  });

  itWithWebp.each(['video.mp4', 'video.mkv', 'video.avi'])('reads %s from a URL', async (name) => {
    store.presignOriginal.mockResolvedValue(`${origin}/${name}?signature=x`);
    const reading = await readStoredVideo(HASH, false);
    expect(reading).toEqual({ duration: expect.closeTo(2, 0), width: 320, height: 240, thumbnailKey: `cache/${HASH}/thumbnail.webp` });
    const [, preset, image, mimeType] = store.saveCache.mock.calls[0];
    expect([preset, mimeType]).toEqual(['thumbnail.webp', 'image/webp']);
    expect((image as Buffer).subarray(8, 12).toString()).toBe('WEBP');
  }, 20_000);

  itWithWebp('downloads only a small part of a large video', async () => {
    store.presignOriginal.mockResolvedValue(`${origin}/large.mp4`);
    expect((await readStoredVideo(HASH, false)).thumbnailKey).toBeDefined();
    expect(sent).toBeLessThan(20 * 1024 * 1024);
  }, 20_000);

  itWithWebp('reads an encrypted video from a decrypted copy, and removes it', async () => {
    let copy = '';
    store.headOriginalSize.mockResolvedValue(1000);
    store.streamOriginalToFile.mockImplementation(async (_hash: string, dest: string) => {
      copy = dest;
      await fs.copyFile(path.join(dir, 'video.mp4'), dest);
    });
    expect(await readStoredVideo(HASH, true)).toMatchObject({ width: 320, thumbnailKey: expect.any(String) });
    await expect(fs.stat(copy)).rejects.toThrow();
  }, 20_000);

  it.each(['video.mp4', 'video.mkv', 'video.avi', 'large.mp4'])('reads the metadata of %s without downloading all of it', async (name) => {
    expect(await probeVideo(`${origin}/${name}`)).toEqual({ duration: expect.closeTo(2, 0), width: 320, height: 240 });
    expect(sent).toBeLessThan(20 * 1024 * 1024);
  }, 20_000);

  it.each([
    ['an HLS playlist', () => `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${origin}/internal-secret\n#EXT-X-ENDLIST\n`],
    ['a concat script', () => `ffconcat version 1.0\nfile ${origin}/internal-secret\n`],
    ['a DASH manifest', () => `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="1"><BaseURL>${origin}/internal-secret</BaseURL></Representation></AdaptationSet></Period></MPD>`],
  ])('does not follow the addresses in %s', async (_name, content) => {
    await fs.writeFile(path.join(dir, 'crafted.mp4'), content());
    await expect(probeVideo(`${origin}/crafted.mp4`)).rejects.toThrow();
    await expect(renderVideoThumbnail(`${origin}/crafted.mp4`)).rejects.toThrow();
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((url) => url.startsWith('/crafted.mp4'))).toBe(true);
  }, 20_000);
});
