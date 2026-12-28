import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import { PDF_TIME_LIMIT_MS, PdfTimeLimitError, readPdfInChild } from '../pdf-reader';
import { buildPdf } from './build-pdf';

const BROKEN = path.join(__dirname, 'fixtures/broken-pdf-reader.mjs');
const BLUE_SQUARE = '0 0 1 rg 100 100 200 200 re f';
const text = (s: string) => `BT /F1 12 Tf 72 700 Td (${s}) Tj ET`;

const readBroken = (how: string, timeLimitMs = 1500, onPage = vi.fn().mockResolvedValue(undefined)) =>
  readPdfInChild(Buffer.from(how), { maxPages: 50, onPage, timeLimitMs, childPath: BROKEN });

const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe('readPdfInChild (real child process)', () => {
  it('reads the text of a real PDF', async () => {
    const pdf = buildPdf([text('The quarterly figures and the commentary that explains them')]);

    const reading = await readPdfInChild(pdf, { maxPages: 50, onPage: vi.fn() });

    expect(reading).toEqual({
      text: 'The quarterly figures and the commentary that explains them', pageCount: 1, scan: false, renderedPages: [],
    });
  }, 30_000);

  it('hands over the rendered pages of a scan one at a time', async () => {
    const saved: number[] = [];
    let saving = 0;
    const reading = await readPdfInChild(buildPdf([BLUE_SQUARE, BLUE_SQUARE, BLUE_SQUARE]), {
      maxPages: 2,
      onPage: async (page) => {
        expect(++saving).toBe(1);
        expect(page.buffer.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8])); // a JPEG
        await new Promise((resolve) => setTimeout(resolve, 50));
        saved.push(page.pageNumber);
        saving--;
      },
    });

    expect(saved).toEqual([1, 2]);
    expect(reading).toMatchObject({ scan: true, pageCount: 3, renderedPages: [1, 2] });
  }, 30_000);

  it('says what is wrong with a file that is not a PDF', async () => {
    await expect(readPdfInChild(Buffer.from('not a pdf'), { maxPages: 50, onPage: vi.fn() })).rejects.toThrow(/PDF/);
  }, 30_000);

  it('keeps the text and the saved pages when saving one fails', async () => {
    const onPage = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('S3 down'));

    const reading = await readPdfInChild(buildPdf([BLUE_SQUARE, BLUE_SQUARE, BLUE_SQUARE]), { maxPages: 50, onPage });

    expect(reading).toMatchObject({ scan: true, renderedPages: [1], renderError: 'S3 down' });
    expect(onPage).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('ends a PDF that never returns, and the processor keeps running meanwhile', async () => {
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 50);

    await expect(readBroken('never returns')).rejects.toBeInstanceOf(PdfTimeLimitError);

    clearInterval(ticking);
    expect(ticks).toBeGreaterThan(5);
  }, 30_000);

  it('keeps what a PDF gave before its time ran out, and leaves no process behind', async () => {
    const reading = await readBroken('never finishes rendering');

    expect(reading).toMatchObject({ pageCount: 3, scan: true, renderedPages: [1] });
    expect(reading.renderError).toContain('took longer than');
    const pid = Number(reading.text.split(' ')[1]);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5000 });
  }, 30_000);

  it('reports a reader that dies', async () => {
    await expect(readBroken('crashes', 20_000)).rejects.toThrow('The PDF reader stopped unexpectedly (exit code 7)');
  }, 30_000);

  it('gives the reader none of the processor\'s secrets', async () => {
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('DATABASE_URL', 'postgresql://secret');
    try {
      const { text: names } = await readBroken('shows its environment', 20_000);
      expect(names).toContain('PATH');
      expect(names).not.toMatch(/AWS|DATABASE/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
});

describe('PDF_TIME_LIMIT_MS', () => {
  it('lets a job wait for one other PDF and read its own before pg-boss gives up on it', () => {
    const PG_BOSS_DEFAULT_EXPIRY_MS = 15 * 60 * 1000;
    expect(2 * PDF_TIME_LIMIT_MS).toBeLessThan(PG_BOSS_DEFAULT_EXPIRY_MS);
  });

  it('is told to the user in words', () => {
    expect(new PdfTimeLimitError(PDF_TIME_LIMIT_MS).message).toBe(
      'This PDF took longer than 5 minutes to read, so processing was stopped. The file itself is kept.',
    );
  });
});
