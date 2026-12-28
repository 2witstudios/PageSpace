import { createSemaphore, positiveIntOr } from '../utils/semaphore';

/**
 * PDFs and Word documents are worked on one at a time: either can take hundreds
 * of MB, and both the upload queue (pull-verify) and Reprocess (ingest-file)
 * send them. One process-wide limit covers the whole pass, so a document
 * waiting its turn holds no parsed file.
 *
 * Those two workers send documents one at a time each, so a job waits for one
 * other job at most and then works on its own. "Convert to document" sends its
 * own while a person waits, any number at once, but each leaves the line after
 * CONVERSION_WAIT_MS or is done CONVERSION_TIME_LIMIT_MS later. Conversions that
 * were ahead of a job have therefore all ended within those two together. Twice
 * the longest limit of a job (PDF_TIME_LIMIT_MS, WORD_TIME_LIMIT_MS) plus that
 * must stay under the 15 minutes after which pg-boss gives up on a job.
 */
export const documentLine = createSemaphore(positiveIntOr(process.env.PDF_RASTER_CONCURRENCY, 1));
