/**
 * Whether the processor left a file unread because it is over the size limit
 * for its kind (pages.extractionMetadata, written by setPageTooLargeToExtract).
 * Such a file opens and downloads as usual; it only has no extracted text.
 */
export function wasTooLargeToExtract(extractionMetadata: unknown): boolean {
  return (
    typeof extractionMetadata === 'object' &&
    extractionMetadata !== null &&
    (extractionMetadata as Record<string, unknown>).skippedReason === 'too_large'
  );
}

/** Said with text that was extracted before the file became too large to process again. */
export const EARLIER_TEXT_NOTE =
  'This text was extracted earlier. The file is now over the size limit for processing, so the text may be incomplete.';

/** Said to agents, which would otherwise be told to look at the file with a vision model. */
export const TOO_LARGE_TO_EXTRACT_MESSAGE =
  'This file is too large for its text to be extracted, so its content cannot be read or searched here. It can still be opened and downloaded.';
