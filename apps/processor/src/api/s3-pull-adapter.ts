import { deleteOriginalUnlessHeld } from '../services/takedown-guard';
import { contentStore } from '../server';
import {
  setPageProcessing,
  setPageCompleted,
  setPageVisual,
  setPageVisualWithContent,
  setPageVisualVideo,
  setPageTooLargeToExtract,
  setPageFailed,
} from '../db';
import { OriginalTooLargeError, type OriginalInspection } from '../cache/content-store';
import {
  detectContentType,
  isAllowedContentType,
  extractTextContent,
  generateImageVariants,
} from '../services/processing-pipeline';
import { documentLine, inLineIfLarge } from '../services/document-line';
import { extractionLimitFor, isTooLargeToExtract } from '../services/extraction-limits';
import { readStoredVideo } from '../services/video-reader';
import { pdfPagePreset, resolveMaxRasterizedPdfPages } from '../services/pdf-pipeline';
import { readPdfInChild } from '../services/pdf-reader';
import { loggers } from '@pagespace/lib/logging/logger-config';

/**
 * S3 pull adapter — reads the stored object through once to check it, runs the
 * pure pipeline, and handles rejection/deletion. No processing logic lives here;
 * transformation is delegated to processing-pipeline. A file is held in memory
 * only to extract something from it, and only up to extractionLimitFor its type.
 */

export interface PullJob {
  pageId: string;
  contentHash: string;
  /** What verify-large-upload found when it read these bytes, a moment ago. */
  verified?: { size: number; mimeType: string };
}

interface FetchOptions {
  maxAttempts?: number;
  delayMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Read an object, retrying on a not-yet-committed one. The object may not be
 * readable the instant the job fires (read-after-write lag), and a long download
 * can be cut off, so retry up to 3 times with a 1s backoff before giving up.
 */
async function withRetries<T>(contentHash: string, opts: FetchOptions, read: () => Promise<T | null>): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const delayMs = opts.delayMs ?? 1000;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const found = await read();
      if (found !== null) return found;
      lastError = undefined;
    } catch (err) {
      if (err instanceof OriginalTooLargeError) throw err;
      lastError = err;
    }
    if (attempt < maxAttempts) await sleep(delayMs);
  }
  if (lastError) throw lastError;
  throw new Error(`Object not found in S3 after ${maxAttempts} attempts: ${contentHash}`);
}

/** The object's bytes. Throws OriginalTooLargeError above `maxBytes`. */
export function fetchObjectFromS3(contentHash: string, maxBytes: number, opts: FetchOptions = {}): Promise<Buffer> {
  return withRetries(contentHash, opts, () => contentStore.getOriginal(contentHash, maxBytes));
}

// PDFs are processed on their own (processPdfPage): a scan is visual, not text.
// .docx only — mammoth cannot read legacy binary .doc (application/msword)
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const TEXT_EXTRACTABLE = new Set([
  DOCX,
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
]);

export async function runPullPipeline(job: PullJob, fetchOpts: FetchOptions = {}): Promise<void> {
  const { pageId, contentHash } = job;

  const stored = job.verified
    ? { ...job.verified, encrypted: false }
    : await verifyStored(pageId, contentHash, fetchOpts);
  if (!stored) return;

  try {
    if (job.verified) await setPageProcessing(pageId);
    await dispatch(pageId, contentHash, stored, fetchOpts);
  } catch (err) {
    if (isTooLargeToExtract(err)) {
      await setPageTooLargeToExtract(pageId, 'sizeBytes' in err ? err : { sizeBytes: stored.size });
      return;
    }
    loggers.processor.error('Processing failed', err instanceof Error ? err : undefined, { pageId, contentHash });
    await setPageFailed(pageId, err instanceof Error ? err.message : 'Processing failed');
  }
}

interface VerifiedObject {
  size: number;
  mimeType: string;
  encrypted: boolean;
}

/** Read a stored object through and check it. Null when it was refused, or could not be read, and its page says so. */
async function verifyStored(pageId: string, contentHash: string, fetchOpts: FetchOptions): Promise<VerifiedObject | null> {
  let stored: OriginalInspection;
  try {
    await setPageProcessing(pageId);
    stored = await withRetries(contentHash, fetchOpts, () => contentStore.inspectOriginal(contentHash));
  } catch (err) {
    loggers.processor.error('S3 pull failed', err instanceof Error ? err : undefined, { pageId, contentHash });
    await setPageFailed(pageId, err instanceof Error ? err.message : 'Failed to fetch object');
    return null;
  }

  // Zero-trust: the stored bytes must hash to the declared content hash.
  if (stored.contentHash !== contentHash.toLowerCase()) {
    loggers.processor.warn('Content hash mismatch — deleting object', { pageId, contentHash });
    await rejectAndFail(pageId, contentHash, 'Stored content does not match the declared hash');
    return null;
  }

  // Zero-trust: Magika on the actual bytes overrides the declared MIME type.
  const detected = await detectContentType(stored.sample);
  if (!isAllowedContentType(detected)) {
    loggers.processor.warn('Disallowed content type — deleting object', { pageId, contentHash, label: detected.label });
    await rejectAndFail(pageId, contentHash, `Disallowed content type: ${detected.label}`);
    return null;
  }
  return { size: stored.size, mimeType: detected.mimeType, encrypted: stored.encrypted };
}

/**
 * Delete the rejected object and mark the page failed. The delete is best-effort
 * — a storage error must not prevent the page from being marked failed, or a
 * rejected upload would linger in 'processing' forever.
 */
async function rejectAndFail(pageId: string, contentHash: string, reason: string): Promise<void> {
  try {
    await deleteOriginalUnlessHeld(contentHash);
  } catch (err) {
    loggers.processor.error('Failed to delete rejected object', err instanceof Error ? err : undefined, { pageId, contentHash });
  }
  await setPageFailed(pageId, reason);
}

async function dispatch(
  pageId: string,
  contentHash: string,
  stored: VerifiedObject,
  fetchOpts: FetchOptions,
): Promise<void> {
  const { mimeType } = stored;
  const load = () => fetchObjectFromS3(contentHash, extractionLimitFor(mimeType), fetchOpts);

  if (mimeType.startsWith('image/')) {
    const variants = await inLineIfLarge(stored.size, async () => generateImageVariants(await load()));
    await Promise.all(
      Object.entries(variants).map(([preset, variant]) =>
        contentStore.saveCache(contentHash, preset, variant.buffer, variant.mimeType),
      ),
    );
    await setPageVisual(pageId);
    return;
  }

  if (mimeType.startsWith('video/')) {
    await setPageVisualVideo(pageId, await documentLine.run(() => readStoredVideo(contentHash, stored.encrypted)));
    return;
  }

  if (mimeType === 'application/pdf') {
    await processPdfPage(pageId, contentHash, load);
    return;
  }

  if (TEXT_EXTRACTABLE.has(mimeType)) {
    const extract = async () => extractTextContent(await load(), mimeType);
    // A Word document takes its turn while it is read (word-reader).
    const text = await (mimeType === DOCX ? extract() : inLineIfLarge(stored.size, extract));
    await setPageCompleted(pageId, text ?? '', { mimeType }, 'text');
    return;
  }

  // Allowed but not specifically processable — keep the file, mark visual.
  await setPageVisual(pageId);
}

/**
 * A PDF with a real text layer stays a `completed` text document with all its
 * text, so every text reader (read_page, MCP, search) keeps it. Its low-text
 * pages that paint an image — scanned exhibits, photos — are still rendered to
 * `pdf-page-{n}` JPEG presets, listed in extractionMetadata.renderedPages, so
 * read_page can offer those pages to vision models.
 *
 * A PDF with no real text layer — a scan — is marked `visual`, keeping
 * whatever text it had, and its leading pages are rendered.
 *
 * Shared by the upload pipeline and the ingest-file worker (Reprocess), so a
 * reprocessed file gets the same status and page images as a new upload.
 * Returns the status it recorded.
 *
 * The PDF is loaded only when its turn comes, so one that waits holds no memory.
 */
export async function processPdfPage(pageId: string, contentHash: string, load: () => Promise<Buffer>): Promise<'completed' | 'visual'> {
  const mimeType = 'application/pdf';
  const { text, pageCount, scan, renderedPages, renderError } = await documentLine.run(async () =>
    readPdfInChild(await load(), {
      maxPages: resolveMaxRasterizedPdfPages(),
      // Each page is cached as soon as it is rendered, and one at a time:
      // saveCache read-modify-writes the hash's cache metadata.
      onPage: async (page) => {
        await contentStore.saveCache(contentHash, pdfPagePreset(page.pageNumber), page.buffer, page.mimeType);
      },
    }),
  );
  if (renderError) {
    // The page stays readable (as a PDF, or by its text) with the images it got.
    loggers.processor.warn('PDF page rendering stopped early', {
      pageId,
      contentHash,
      renderedPages: renderedPages.length,
      error: renderError,
    });
  }

  if (!scan) {
    await setPageCompleted(pageId, text, { mimeType, pageCount, ...(renderedPages.length > 0 ? { renderedPages } : {}) }, 'text');
    return 'completed';
  }
  // A scan always records its list, even empty: "processed, nothing rendered"
  // is different from a PDF processed before page images existed.
  await setPageVisualWithContent(pageId, text, { mimeType, pageCount, renderedPages });
  return 'visual';
}
