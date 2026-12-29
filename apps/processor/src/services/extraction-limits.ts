/**
 * The largest file of each kind the processor opens to read text or make
 * previews from it. A larger one is stored, viewed and downloaded as usual; it
 * only goes without extracted text and previews (setPageTooLargeToExtract).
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
