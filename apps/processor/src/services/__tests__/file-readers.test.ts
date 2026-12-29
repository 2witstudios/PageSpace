import path from 'path';
import sharp from 'sharp';
import { describe, it, expect, vi } from 'vitest';
import { FileTimeLimitError } from '../file-child';
import { IMAGE_TIME_LIMIT_MS, renderImageInChild } from '../image-renderer';
import { documentLine } from '../document-line';
import { OCR_TIME_LIMIT_MS, readImageTextInChild } from '../ocr-reader';
import { PDF_TIME_LIMIT_MS } from '../pdf-reader';
import { WORD_TIME_LIMIT_MS, readWordInChild } from '../word-reader';
import { CONVERSION_TIME_LIMIT_MS, CONVERSION_WAIT_MS } from '../word-renderer';
import { buildDocx } from './build-docx';

const BROKEN = { childPath: path.join(__dirname, 'fixtures/broken-file-child.mjs'), timeLimitMs: 1500 };

const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A real 300x300 image: wider than the thumbnail, narrower than the other sizes. */
const image = () =>
  sharp({ create: { width: 300, height: 300, channels: 3, background: { r: 120, g: 80, b: 200 } } }).png().toBuffer();

describe('readWordInChild (real child process)', () => {
  it('reads the text of a real Word document', async () => {
    const reading = await readWordInChild(buildDocx(['First paragraph', 'Second paragraph']));

    expect(reading.text.trim()).toBe('First paragraph\n\nSecond paragraph');
  }, 30_000);

  it('says what is wrong with a file that is not a Word document', async () => {
    await expect(readWordInChild(Buffer.from('not a document'))).rejects.toThrow(/zip/);
  }, 30_000);
});

describe('renderImageInChild (real child process)', () => {
  it('makes each size it is asked for, in its own format and width', async () => {
    const variants = await renderImageInChild(await image(), ['thumbnail', 'preview']);

    expect(Object.keys(variants)).toEqual(['thumbnail', 'preview']);
    expect(variants.thumbnail.mimeType).toBe('image/webp');
    expect(await sharp(variants.thumbnail.buffer).metadata()).toMatchObject({ format: 'webp', width: 200 });
    expect(variants.preview.mimeType).toBe('image/jpeg');
    expect(await sharp(variants.preview.buffer).metadata()).toMatchObject({ format: 'jpeg', width: 300 });
  }, 30_000);

  it('says what is wrong with a file that is not an image', async () => {
    await expect(renderImageInChild(Buffer.from('not an image'), ['thumbnail'])).rejects.toThrow(/unsupported image format/);
  }, 30_000);
});

describe('readImageTextInChild (real child process)', () => {
  // Tesseract throws where nobody can catch it as well as rejecting, which ended the processor.
  it('reports a Tesseract failure as an error', async () => {
    await expect(readImageTextInChild(await image(), 'no-such-language')).rejects.toThrow(/no-such-language|fetch|network/i);
  }, 60_000);
});

describe.each([
  ['Word document', 'read', (how: string) => readWordInChild(Buffer.from(how), BROKEN)],
  ['image', 'process', (how: string) => renderImageInChild(Buffer.from(how), ['thumbnail'], BROKEN)],
  ['image', 'read', (how: string) => readImageTextInChild(Buffer.from(how), 'eng', BROKEN)],
] as const)('a %s that goes wrong while the processor tries to %s it', (file, verb, run) => {
  it('is ended when it never returns, and the processor keeps running meanwhile', async () => {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 50);

    const error = await run('never returns').then(() => null, (e: unknown) => e);

    clearInterval(ticking);
    expect(error).toBeInstanceOf(FileTimeLimitError);
    expect(String(error)).toContain(`This ${file} took longer than 2 seconds to ${verb}, so processing was stopped.`);
    expect(ticks).toBeGreaterThan(5);
  }, 30_000);

  it('says so when the file takes more memory than it may have', async () => {
    const { FileMemoryLimitError, runFileChild } = await import('../file-child');
    const childPath = path.join(__dirname, 'fixtures/broken-file-child.mjs');
    const run = runFileChild({ file: 'PDF', verb: 'read', childPath, args: [], bytes: Buffer.from('takes all memory'), timeLimitMs: 25_000, onValue: () => undefined });
    await expect(run).rejects.toBeInstanceOf(FileMemoryLimitError);
  }, 30_000);

  it('is not held against the file when the machine runs out of memory: another job may be why', async () => {
    const { isTooLargeToExtract } = await import('../extraction-limits');
    const error = await run('is killed').then(() => null, (e: unknown) => e);
    expect(String(error)).toContain(`The ${file} reader stopped unexpectedly (SIGKILL)`);
    expect(isTooLargeToExtract(error)).toBe(false);
  }, 30_000);

  it('is reported when its process dies', async () => {
    await expect(run('crashes')).rejects.toThrow(`The ${file} reader stopped unexpectedly (exit code 7)`);
  }, 30_000);
});

describe('a file that ran out of time', () => {
  it('leaves no process behind', async () => {
    const { runFileChild } = await import('../file-child');
    let given = '';
    await expect(
      runFileChild<{ text: string }>({
        ...BROKEN, file: 'image', verb: 'read', args: [], bytes: Buffer.from('gives its pid and never returns'),
        onValue: ({ text }) => { given = text; },
      }),
    ).rejects.toBeInstanceOf(FileTimeLimitError);

    const pid = Number(given.split(' ')[1]);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5000 });
  }, 30_000);
});

describe('a file nobody waits for any more', () => {
  it('leaves no process behind', async () => {
    const { runFileChild } = await import('../file-child');
    const leaving = new AbortController();
    let pid = 0;
    await expect(
      runFileChild<{ text: string }>({
        ...BROKEN, timeLimitMs: 20_000, file: 'Word document', verb: 'convert', args: [],
        bytes: Buffer.from('gives its pid and never returns'), signal: leaving.signal,
        onValue: ({ text }) => {
          pid = Number(text.split(' ')[1]);
          leaving.abort(new Error('gone'));
        },
      }),
    ).rejects.toThrow('gone');

    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5000 });
  }, 30_000);
});

describe('a document in line', () => {
  it('lets the next document through after one that never returns', async () => {
    const stuck = documentLine.run(() => readWordInChild(Buffer.from('never returns'), BROKEN));
    const next = documentLine.run(() => readWordInChild(buildDocx(['The next one'])));

    await expect(stuck).rejects.toBeInstanceOf(FileTimeLimitError);
    expect((await next).text.trim()).toBe('The next one');
  }, 30_000);
});

describe('the time limits', () => {
  const PG_BOSS_DEFAULT_EXPIRY_MS = 15 * 60 * 1000;

  it('let a document wait for another, and for any conversions, before pg-boss gives up on its job', () => {
    const longest = Math.max(PDF_TIME_LIMIT_MS, WORD_TIME_LIMIT_MS);
    const conversions = CONVERSION_WAIT_MS + CONVERSION_TIME_LIMIT_MS;
    expect(2 * longest + conversions).toBeLessThan(PG_BOSS_DEFAULT_EXPIRY_MS);
  });

  it('let an image, which waits for nothing, end before pg-boss gives up on its job', () => {
    expect(IMAGE_TIME_LIMIT_MS).toBeLessThan(PG_BOSS_DEFAULT_EXPIRY_MS);
    expect(OCR_TIME_LIMIT_MS).toBeLessThan(PG_BOSS_DEFAULT_EXPIRY_MS);
  });
});
