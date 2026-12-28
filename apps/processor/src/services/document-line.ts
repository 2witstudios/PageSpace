import { createSemaphore, positiveIntOr } from '../utils/semaphore';

/**
 * PDFs and Word documents are worked on one at a time: either can take hundreds
 * of MB, and both the upload queue (pull-verify) and Reprocess (ingest-file)
 * send them. One process-wide limit covers the whole pass, so a document
 * waiting its turn holds no parsed file.
 *
 * Only those two workers send documents, each one at a time, so a job waits for
 * one other document at most and then works on its own. Twice the longest limit
 * (PDF_TIME_LIMIT_MS, WORD_TIME_LIMIT_MS) must therefore stay under the 15
 * minutes after which pg-boss gives up on a job.
 */
export const documentLine = createSemaphore(positiveIntOr(process.env.PDF_RASTER_CONCURRENCY, 1));
