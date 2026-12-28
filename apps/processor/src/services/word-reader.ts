import { documentLine } from './document-line';
import { fileChildPath, valueFromFileChild, type FileChildOverrides } from './file-child';
import type { WordText } from './word-reader-child';

/**
 * Longest one Word document may be worked on. One with 15 million characters
 * took a busy laptop 4 seconds, so this is long even for a slow shared CPU. It is
 * shorter than a PDF's limit, which is what a job waiting its turn is counted on
 * (see document-line).
 */
export const WORD_TIME_LIMIT_MS = 2 * 60 * 1000;

/** Read a Word document's text in a process of its own (see runFileChild). */
export function readWordInChild(bytes: Buffer, options: FileChildOverrides = {}): Promise<WordText> {
  const { timeLimitMs = WORD_TIME_LIMIT_MS, childPath = fileChildPath('word-reader-child') } = options;
  return valueFromFileChild<WordText>({ file: 'Word document', verb: 'read', childPath, args: [], bytes, timeLimitMs });
}

/** The same, when no other document is being worked on. */
export const readWordDocument = (bytes: Buffer, options?: FileChildOverrides): Promise<WordText> =>
  documentLine.run(() => readWordInChild(bytes, options));
