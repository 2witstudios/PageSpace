import { Router } from 'express';
import type { Router as ExpressRouter } from 'express';
import { isHashBlocked } from '@pagespace/lib/content-safety/blocklist';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { contentStore } from '../server';
import { getPageForIngestion } from '../db';
import { OriginalTooLargeError, isValidContentHash } from '../cache/content-store';
import { rateLimitRead } from '../middleware/rate-limit';
import { assertFileAccess } from '../services/authorization';
import { EXTRACTION_LIMIT_BYTES } from '../services/extraction-limits';
import { FileMemoryLimitError, FileTimeLimitError } from '../services/file-child';
import { DocumentLineBusyError, convertStoredWord } from '../services/word-renderer';

const router = Router();

/**
 * A page's Word file as HTML, for the web server's "Convert to document". It
 * takes a token bound to that very page. The `error` of a 413, 503 or 504 is written
 * for the person waiting.
 */
router.post('/word/:pageId', rateLimitRead, async (req, res) => {
  // Nobody is left to answer once the connection closes, so the work ends too.
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  if (res.destroyed) gone.abort();

  try {
    const auth = req.auth;
    if (!auth) {
      return res.status(401).json({ error: 'Service authentication required' });
    }

    const pageId = req.params.pageId as string;
    const binding = auth.resourceBinding;
    if (binding?.type !== 'page' || binding.id !== pageId) {
      loggers.security.warn('convert denied: token is not bound to the page', {
        userId: auth.userId,
        requestedPageId: pageId,
        bindingType: binding?.type,
        bindingId: binding?.id,
      });
      return res.status(403).json({ error: 'Access denied: token is not bound to this page' });
    }

    const page = await getPageForIngestion(pageId);
    if (!page) {
      return res.status(404).json({ error: 'Page not found' });
    }
    const { contentHash } = page;
    if (!contentHash || !isValidContentHash(contentHash)) {
      return res.status(400).json({ error: 'Page content hash is invalid' });
    }

    try {
      await assertFileAccess(auth, contentHash, 'view');
    } catch {
      return res.status(403).json({ error: 'Access denied for requested file' });
    }

    if (await isHashBlocked(contentHash)) {
      return res.status(410).json({ error: 'This file has been removed' });
    }

    const converted = await convertStoredWord((signal) => contentStore.getOriginal(contentHash, EXTRACTION_LIMIT_BYTES.word, signal), gone.signal);
    if (!converted) {
      return res.status(404).json({ error: 'Original file not found' });
    }
    if (converted.warningCount > 0) {
      loggers.processor.warn('Word conversion warnings', { pageId, messageCount: converted.warningCount });
    }

    // Plain text: this HTML comes from an untrusted file, and only the web server reads it.
    return res.type('text/plain').set('X-Content-Type-Options', 'nosniff').send(converted.html);
  } catch (error) {
    if (gone.signal.aborted) return;
    if (error instanceof DocumentLineBusyError) {
      return res.status(503).json({ error: error.message });
    }
    if (error instanceof OriginalTooLargeError) {
      const limitMb = error.limitBytes / (1024 * 1024);
      return res.status(413).json({ error: `Word documents over ${limitMb} MB can't be converted. You can still download the file.` });
    }
    if (error instanceof FileMemoryLimitError) {
      return res.status(413).json({ error: "This Word document is too large to convert. You can still download the file." });
    }
    if (error instanceof FileTimeLimitError) {
      return res.status(504).json({ error: error.message });
    }
    loggers.processor.error('Word conversion failed', error instanceof Error ? error : undefined, { pageId: req.params.pageId });
    return res.status(500).json({ error: 'Failed to convert document' });
  }
});

export const convertRouter: ExpressRouter = router;
