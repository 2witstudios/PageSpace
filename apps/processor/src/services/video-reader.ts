import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { contentStore } from '../server';

export interface VideoMetadata {
  duration?: number;
  width?: number;
  height?: number;
}

export interface VideoReading extends VideoMetadata {
  /** Storage key of the saved thumbnail, when one could be made. */
  thumbnailKey?: string;
}

const FFMPEG_TIMEOUT_MS = 120_000;
const FFPROBE_TIMEOUT_MS = 30_000;
/** Outlives the two programs above, one after the other. */
const VIDEO_URL_TTL_SECONDS = 300;
/** An encrypted video has to be decrypted to disk first; past this it goes without a thumbnail. */
const MAX_DECRYPTED_VIDEO_BYTES = 1024 * 1024 * 1024;

/**
 * The containers of the video types content-detector knows (mp4, mov, m4v,
 * webm, mkv, avi). ffmpeg also reads playlist formats such as HLS and DASH,
 * which name other files and URLs to open; those are never allowed here.
 */
const ALLOWED_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi';

/** What ffmpeg may open: this one input, over the one kind of connection it needs. */
function inputArgs(input: string): string[] {
  const protocols = input.startsWith('https:') ? 'https,tls,tcp' : input.startsWith('http:') ? 'http,tcp' : 'file';
  // By default ffmpeg accepts any certificate, and so would hand the signed URL to anyone posing as storage.
  const tls = input.startsWith('https:') ? ['-tls_verify', '1'] : [];
  return ['-protocol_whitelist', protocols, ...tls, '-format_whitelist', ALLOWED_FORMATS, '-i', input];
}

/** Runs ffmpeg or ffprobe. Its errors quote the command line, so the presigned URL is taken out of them. */
function run(program: 'ffmpeg' | 'ffprobe', args: string[], input: string, timeout: number, maxBuffer: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // Nothing of ours in its environment: it opens untrusted files and needs no secrets.
    execFile(program, args, { env: { PATH: process.env.PATH }, timeout, killSignal: 'SIGKILL', maxBuffer }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout));
      const reason = error.killed ? `stopped after ${timeout / 1000} seconds` : `failed (${error.code ?? error.signal ?? 'unknown'})`;
      const detail = String(stderr ?? '').split(input).join('[video]').trim().slice(-500);
      reject(new Error(`${program} ${reason}${detail ? `: ${detail}` : ''}`));
    });
  });
}

/** Dimensions and duration of the video at `input`, a path or a URL. */
export async function probeVideo(input: string): Promise<VideoMetadata> {
  const stdout = await run(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', '-select_streams', 'v:0', ...inputArgs(input)],
    input,
    FFPROBE_TIMEOUT_MS,
    5 * 1024 * 1024,
  );
  const probe = JSON.parse(stdout) as {
    streams?: Array<{ duration?: string; width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const stream = probe.streams?.[0];
  // Matroska and WebM keep the duration of the file, not of each stream.
  const duration = parseFloat(stream?.duration ?? (stream && probe.format?.duration) ?? '');
  return {
    duration: Number.isFinite(duration) ? duration : undefined,
    width: stream?.width,
    height: stream?.height,
  };
}

/** The first frame of the video at `input` as webp. */
export async function renderVideoThumbnail(input: string): Promise<Buffer> {
  // mkdtemp makes a private (0700), unpredictably named directory.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-'));
  const thumbPath = path.join(dir, 'thumbnail.webp');
  try {
    await run(
      'ffmpeg',
      ['-nostdin', '-y', '-v', 'error', '-threads', '1', ...inputArgs(input), '-vf', 'select=eq(n\\,0)', '-frames:v', '1', '-f', 'webp', thumbPath],
      input,
      FFMPEG_TIMEOUT_MS,
      1024 * 1024,
    );
    return await fs.readFile(thumbPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Hands `work` something ffmpeg can open: a URL to the stored file, or a decrypted copy of it. */
async function withVideoInput<T>(contentHash: string, encrypted: boolean, work: (input: string) => Promise<T>): Promise<T> {
  if (!encrypted) return work(await contentStore.presignOriginal(contentHash, VIDEO_URL_TTL_SECONDS));

  const size = await contentStore.headOriginalSize(contentHash);
  if (size === null || size > MAX_DECRYPTED_VIDEO_BYTES) throw new Error('Encrypted video is too large to make a thumbnail of');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-'));
  try {
    const inputPath = path.join(dir, 'input.video');
    await contentStore.streamOriginalToFile(contentHash, inputPath);
    return await work(inputPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Read a stored video's metadata and save its thumbnail. ffmpeg opens the file
 * where it is stored and fetches only the parts it needs, so the size of the
 * video does not matter.
 *
 * Call it only for a file whose bytes were detected as video. Never throws: a
 * video ffmpeg cannot open still plays and downloads, so whatever could not be
 * read is left out.
 */
export async function readStoredVideo(contentHash: string, encrypted: boolean): Promise<VideoReading> {
  const warn = (message: string, error: unknown) =>
    loggers.processor.warn(message, { contentHash, error: error instanceof Error ? error.message : String(error) });
  const reading: VideoReading = {};
  try {
    await withVideoInput(contentHash, encrypted, async (input) => {
      try {
        Object.assign(reading, await probeVideo(input));
      } catch (error) {
        warn('Video metadata could not be read', error);
      }
      const thumbnail = await renderVideoThumbnail(input);
      await contentStore.saveCache(contentHash, 'thumbnail.webp', thumbnail, 'image/webp');
      reading.thumbnailKey = `cache/${contentHash}/thumbnail.webp`;
    });
  } catch (error) {
    warn('Video thumbnail could not be made', error);
  }
  return reading;
}
