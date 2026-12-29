import { createSemaphore, positiveIntOr } from '../utils/semaphore';

/**
 * Work that can take hundreds of MB is done one at a time: every PDF, Word
 * document and video, and any other large file (inLineIfLarge). The upload
 * queue (pull-verify), Reprocess (ingest-file) and the image, OCR and video
 * queues all send it, and two at their peaks together do not fit the machine.
 * One process-wide limit covers the whole pass, so work waiting its turn holds
 * no opened file.
 *
 * Each worker sends one job at a time, so a job waits for one of each other
 * kind at most and then works on its own. "Convert to document" sends its own
 * while a person waits, any number at once, but each leaves the line after
 * CONVERSION_WAIT_MS or is done CONVERSION_TIME_LIMIT_MS later. The time limits
 * of all of those together must stay under FILE_JOB_EXPIRES_SECONDS, after
 * which pg-boss gives up on a job and starts it again beside itself.
 */
export const documentLine = createSemaphore(positiveIntOr(process.env.PDF_RASTER_CONCURRENCY, 1));

export const FILE_JOB_EXPIRES_SECONDS = 45 * 60;

/** Up to this size, a file other than a document is cheap enough to work on beside one. */
const BESIDE_A_DOCUMENT_BYTES = 10 * 1024 * 1024;

/** Do `work` on an image or text file, in turn when it is large. Load the file inside `work`, never before: one that waits then holds no memory. */
export function inLineIfLarge<T>(sizeBytes: number, work: () => Promise<T>): Promise<T> {
  return sizeBytes > BESIDE_A_DOCUMENT_BYTES ? documentLine.run(work) : work();
}
