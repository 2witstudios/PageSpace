import { OriginalTooLargeError } from '../cache/content-store';
import { FileMemoryLimitError } from './file-child';

/**
 * The largest file of each kind the processor opens to read text or make
 * previews from it. A larger one is stored, viewed and downloaded as usual; it
 * only goes without extracted text and previews (setPageTooLargeToExtract).
 *
 * Files at these limits went through a 1280 MB processor with room to spare,
 * see __tests__/large-files/measure.ts. Size alone does not tell what a document
 * takes: one that is nearly all text needs far more than one that is mostly
 * pictures. Those end at the child's own memory limit (file-child) instead.
 */
const MIB = 1024 * 1024;

export const EXTRACTION_LIMIT_BYTES = {
  image: 100 * MIB,
  pdf: 100 * MIB,
  word: 50 * MIB,
  text: 50 * MIB,
} as const;

/** The limit for a MIME type. Types nothing is extracted from have none: they are never loaded. */
export function extractionLimitFor(mimeType: string): number {
  if (mimeType.startsWith('image/')) return EXTRACTION_LIMIT_BYTES.image;
  if (mimeType === 'application/pdf') return EXTRACTION_LIMIT_BYTES.pdf;
  if (mimeType === 'application/msword' || mimeType.startsWith('application/vnd.openxmlformats')) {
    return EXTRACTION_LIMIT_BYTES.word;
  }
  return EXTRACTION_LIMIT_BYTES.text;
}

/** Whether a file could not be read for its size: too many bytes, or too much memory once opened. */
export const isTooLargeToExtract = (error: unknown): error is OriginalTooLargeError | FileMemoryLimitError =>
  error instanceof OriginalTooLargeError || error instanceof FileMemoryLimitError;
