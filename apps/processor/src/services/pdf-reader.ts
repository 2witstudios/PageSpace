import { fileChildPath, runFileChild, type FileChildOverrides } from './file-child';
import type { PdfText, RasterizedPdfPage } from './pdf-pipeline';
import type { PdfValue } from './pdf-reader-child';

/**
 * Longest one PDF may be worked on.
 *
 * Long enough: on a busy laptop, 50 rendered pages (the most one PDF gets) of a
 * 155 MB scan at 300 dpi took 31 seconds, and 5,000 pages of dense text 26. That
 * leaves about ten times as long for a slow shared CPU, and a scan that runs out
 * of time keeps the pages it has.
 *
 * Short enough: waiting for one other document and then reading its own takes a
 * job 10 minutes (see document-line), with room to spare for fetching the file
 * and recording the result.
 */
export const PDF_TIME_LIMIT_MS = 5 * 60 * 1000;

export interface PdfReading extends PdfText {
  /** Pages rendered and saved, in order. */
  renderedPages: number[];
  /** Why rendering stopped early, if it did. The text is complete either way. */
  renderError?: string;
}

export interface PdfReaderOptions extends FileChildOverrides {
  maxPages: number;
  /** Saves one rendered page. */
  onPage: (page: RasterizedPdfPage) => Promise<void>;
}

/**
 * Read a PDF in a process of its own (see runFileChild).
 *
 * If the text was read before things went wrong, it is returned with the pages
 * saved so far, so only a PDF whose text cannot be read is an error.
 */
export async function readPdfInChild(bytes: Buffer, options: PdfReaderOptions): Promise<PdfReading> {
  const { maxPages, onPage, timeLimitMs = PDF_TIME_LIMIT_MS, childPath = fileChildPath('pdf-reader-child') } = options;
  const found: { text?: PdfText } = {};
  const savedPages: number[] = [];

  let renderError: string | undefined;
  try {
    await runFileChild<PdfValue>({
      file: 'PDF',
      verb: 'read',
      childPath,
      args: [String(maxPages)],
      bytes,
      timeLimitMs,
      onValue: async (value) => {
        if (value.kind === 'text') {
          found.text = value.text;
          return;
        }
        await onPage(value.page);
        savedPages.push(value.page.pageNumber);
      },
    });
  } catch (error) {
    if (!found.text) throw error;
    renderError = error instanceof Error ? error.message : String(error);
  }

  if (!found.text) throw new Error('The PDF reader returned nothing');
  // A copy: a page still being saved when time ran out adds itself later.
  return { ...found.text, renderedPages: [...savedPages], ...(renderError ? { renderError } : {}) };
}
