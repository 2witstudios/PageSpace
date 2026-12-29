import type { PDFDataRangeTransport } from 'pdfjs-dist';
import { FileUnavailableError, fileViewUrl } from './download-file';

type TransportClass = new (length: number, initialData: Uint8Array | null) => PDFDataRangeTransport;

const MIB = 1024 * 1024;
/** Up to this size a PDF is loaded whole, so that turning a page never waits. */
const WHOLE_BYTES = 25 * MIB;
/** What a browser can hold when storage cannot be read in ranges. */
const WHOLE_WITHOUT_RANGES_BYTES = 200 * MIB;
const FIRST_BYTES = MIB;
const TRIES = 4;

export class PdfTooLargeError extends Error {
  constructor() {
    super('This PDF is too large to show here. Download it to read it.');
    this.name = 'PdfTooLargeError';
  }
}

/** pdf.js asks for the ranges it needs, and only those. The same object each time: a new one reloads the PDF. */
export const PDF_BY_RANGE_OPTIONS = { disableAutoFetch: true, disableStream: true, rangeChunkSize: 256 * 1024 } as const;

export interface PdfSource {
  file: ArrayBuffer | { range: PDFDataRangeTransport };
  close: () => void;
}

/**
 * Open a stored PDF: whole when it is small, else by range, so that a file of
 * any size opens at once and only the pages looked at are fetched. Storage URLs
 * last minutes and a PDF stays open for hours, so an expired one is replaced.
 * `onError` hears of a range that could not be had after the PDF has opened:
 * pdf.js itself would wait for it forever.
 */
export async function openPdf(
  fileId: string,
  options: { /** Roughly. */ fileSize?: number | null; Transport: TransportClass; onError: (error: Error) => void; retryDelayMs?: number },
): Promise<PdfSource> {
  const { fileSize, Transport, onError, retryDelayMs = 500 } = options;
  const closed = new AbortController();
  const { signal } = closed;
  const close = () => closed.abort();

  let url: Promise<string> | null = null;
  const currentUrl = () => (url ??= fileViewUrl(fileId));

  const fetchBytes = async (range?: [begin: number, end: number]): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      const used = currentUrl();
      try {
        const headers: HeadersInit = range ? { Range: `bytes=${range[0]}-${range[1] - 1}` } : {};
        const response = await fetch(await used, { headers, signal });
        if (response.ok) return response;
        throw new Error(`Failed to fetch PDF bytes: ${response.status}`);
      } catch (error) {
        if (signal.aborted || attempt === TRIES || error instanceof FileUnavailableError) throw error;
        // One new URL for all the ranges that failed with the old one.
        if (url === used) url = null;
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
  };
  const whole = async (): Promise<PdfSource> => ({ file: await (await fetchBytes()).arrayBuffer(), close });

  if (fileSize && fileSize <= WHOLE_BYTES) return whole();

  let first: Response;
  try {
    first = await fetchBytes([0, FIRST_BYTES]);
  } catch (error) {
    // The bucket's CORS rules may not allow ranges (a TypeError is all a page is told).
    if (!(error instanceof TypeError)) throw error;
    if (!fileSize || fileSize > WHOLE_WITHOUT_RANGES_BYTES) throw new PdfTooLargeError();
    return whole();
  }

  // Not `fileSize`: a page's is a 32-bit float, some bytes off for a file this large.
  const length = Number(/\/(\d+)$/.exec(first.headers.get('Content-Range') ?? '')?.[1]);
  if (first.status !== 206 || !length) {
    // The whole file is coming, however large, or the bucket's CORS rules hide its length.
    await first.body?.cancel();
    if (!fileSize || fileSize > WHOLE_WITHOUT_RANGES_BYTES) throw new PdfTooLargeError();
    return whole();
  }

  const start = new Uint8Array(await first.arrayBuffer());
  if (start.length >= length) return { file: start.buffer, close };

  class RangeTransport extends Transport {
    requestDataRange(begin: number, end: number): void {
      void fetchBytes([begin, end])
        .then(async (response) => {
          if (response.status !== 206) throw new Error('Storage did not send the range asked for');
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (!signal.aborted) this.onDataRange(begin, bytes);
        })
        .catch((error: unknown) => {
          if (!signal.aborted) onError(error instanceof Error ? error : new Error(String(error)));
        });
    }
    abort(): void {
      close();
    }
  }
  return { file: { range: new RangeTransport(length, start) }, close };
}
