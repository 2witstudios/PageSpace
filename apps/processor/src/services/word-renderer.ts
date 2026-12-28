import { documentLine } from './document-line';
import { FileTimeLimitError, fileChildPath, valueFromFileChild, type FileChildOverrides, type FileChildRun } from './file-child';
import type { WordHtml } from './word-renderer-child';

/**
 * "Convert to document" is answered while a person waits, and a proxy in front
 * of the web server may close a request that has been silent for 60 seconds. So
 * a conversion waits this long at most for other documents, and then has the
 * time below to fetch its file and convert it. The web server hangs up shortly
 * after the two together (PROCESSOR_TIMEOUT_MS in its convert-to-document route).
 */
export const CONVERSION_WAIT_MS = 15_000;

/** 16 million characters took a laptop less than a second. */
export const CONVERSION_TIME_LIMIT_MS = 30_000;

export class DocumentLineBusyError extends Error {
  constructor() {
    super('The server is busy with other files right now. Please try again in a few minutes.');
    this.name = 'DocumentLineBusyError';
  }
}

type RenderOptions = FileChildOverrides & Pick<FileChildRun<WordHtml>, 'signal'>;

/** Make a Word document into HTML in a process of its own (see runFileChild). */
export function renderWordInChild(bytes: Buffer, options: RenderOptions = {}): Promise<WordHtml> {
  const { timeLimitMs = CONVERSION_TIME_LIMIT_MS, childPath = fileChildPath('word-renderer-child'), signal } = options;
  return valueFromFileChild<WordHtml>({ file: 'Word document', verb: 'convert', childPath, args: [], bytes, timeLimitMs, signal });
}

/** Aborts when `signal` does, or with `reason` when the time is up. */
function limited(signal: AbortSignal, ms: number, reason: Error): AbortSignal {
  const timeUp = new AbortController();
  setTimeout(() => timeUp.abort(reason), ms).unref();
  return AbortSignal.any([signal, timeUp.signal]);
}

/**
 * Convert a stored file when no other document is being worked on. It is loaded
 * only then, so that requests waiting their turn hold no files in memory.
 * Everything stops when `signal` aborts. Null when there is no such file.
 */
export function convertStoredWord(
  load: (signal: AbortSignal) => Promise<Buffer | null>,
  signal: AbortSignal,
  options: FileChildOverrides & { waitMs?: number } = {},
): Promise<WordHtml | null> {
  const { waitMs = CONVERSION_WAIT_MS, timeLimitMs = CONVERSION_TIME_LIMIT_MS, childPath } = options;

  return documentLine.run(async () => {
    const turn = limited(signal, timeLimitMs, new FileTimeLimitError('Word document', 'convert', timeLimitMs));
    const bytes = await load(turn);
    turn.throwIfAborted();
    return bytes && renderWordInChild(bytes, { timeLimitMs, childPath, signal: turn });
  }, limited(signal, waitMs, new DocumentLineBusyError()));
}
