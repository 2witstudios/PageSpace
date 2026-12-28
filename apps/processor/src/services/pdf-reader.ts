import { fork } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';
import type { PdfText, RasterizedPdfPage } from './pdf-pipeline';
import type { ChildMessage, PageSaved } from './pdf-reader-child';

/**
 * Longest one PDF may be worked on.
 *
 * Long enough: on a busy laptop, 50 rendered pages (the most one PDF gets) of a
 * 155 MB scan at 300 dpi took 31 seconds, and 5,000 pages of dense text 26. That
 * leaves about ten times as long for a slow shared CPU, and a scan that runs out
 * of time keeps the pages it has.
 *
 * Short enough: pg-boss gives up on a job after 15 minutes. PDFs are read one at
 * a time and only two workers send them (uploads and Reprocess), so a job can
 * wait for one other PDF and then read its own: 10 minutes, with room to spare
 * for fetching the file and recording the result.
 */
export const PDF_TIME_LIMIT_MS = 5 * 60 * 1000;

/** The PDF took too long. Trying again would take as long, so callers should not. */
export class PdfTimeLimitError extends Error {
  constructor(limitMs: number) {
    const minutes = Math.round(limitMs / 60_000);
    super(
      `This PDF took longer than ${minutes > 1 ? `${minutes} minutes` : 'a minute'} to read, so processing was stopped. The file itself is kept.`,
    );
    this.name = 'PdfTimeLimitError';
  }
}

export interface PdfReading extends PdfText {
  /** Pages rendered and saved, in order. */
  renderedPages: number[];
  /** Why rendering stopped early, if it did. The text is complete either way. */
  renderError?: string;
}

export interface PdfReaderOptions {
  maxPages: number;
  /** Saves one rendered page. */
  onPage: (page: RasterizedPdfPage) => Promise<void>;
  timeLimitMs?: number;
  /** The program to run, replaced by tests. */
  childPath?: string;
}

const CHILD_PATH = path.join(__dirname, `pdf-reader-child${path.extname(__filename)}`);

/** In development and tests the child is TypeScript and needs tsx to run; the build has plain JS. */
const loaderFor = (childPath: string) =>
  childPath.endsWith('.ts') ? ['--import', pathToFileURL(require.resolve('tsx')).href] : [];

/**
 * Read a PDF in a process of its own, and end that process when the PDF is done
 * or its time is up.
 *
 * pdf.js cannot be stopped from inside: in Node it parses on the calling thread,
 * and a file that keeps it busy never lets a timer run, so a timeout around it
 * would not fire and the whole processor, /health included, would stand still.
 * Killing the process leaves no work or memory behind (#3561).
 *
 * If the text was read before things went wrong, it is returned with the pages
 * saved so far, so only a PDF whose text cannot be read is an error.
 */
export function readPdfInChild(bytes: Buffer, options: PdfReaderOptions): Promise<PdfReading> {
  const { maxPages, onPage, timeLimitMs = PDF_TIME_LIMIT_MS, childPath = CHILD_PATH } = options;

  return new Promise((resolve, reject) => {
    const child = fork(childPath, [String(bytes.length), String(maxPages)], {
      // Nothing of ours: it handles untrusted files and needs no secrets.
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV },
      execArgv: loaderFor(childPath),
      serialization: 'advanced',
      stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
    });
    const kill = () => void child.kill('SIGKILL');

    let text: PdfText | null = null;
    const renderedPages: number[] = [];
    let settled = false;

    const settle = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('exit', kill);
      kill();
      if (text) resolve({ ...text, renderedPages, ...(error ? { renderError: error.message } : {}) });
      else reject(error ?? new Error('The PDF reader returned nothing'));
    };

    const timer = setTimeout(() => settle(new PdfTimeLimitError(timeLimitMs)), timeLimitMs);
    // A child stuck in a loop would not notice the processor leaving.
    process.on('exit', kill);

    const savePage = async (page: RasterizedPdfPage) => {
      await onPage(page);
      if (settled) return;
      renderedPages.push(page.pageNumber);
      child.send({ type: 'page-saved' } satisfies PageSaved, () => undefined);
    };

    child.on('message', (message: ChildMessage) => {
      if (settled) return;
      if (message.type === 'text') text = message.value;
      else if (message.type === 'page') savePage(message.value).catch(settle);
      else if (message.type === 'done') settle(null);
      else settle(Object.assign(new Error(message.message), { name: message.name }));
    });
    child.on('error', settle);
    child.on('exit', (code, signal) => {
      settle(new Error(`The PDF reader stopped unexpectedly (${signal ?? `exit code ${code}`})`));
    });
    // The child can be gone before it has read everything; 'exit' reports that.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(bytes);
  });
}
