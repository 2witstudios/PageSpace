import { Router } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { Router as ExpressRouter } from 'express';
import { contentStore } from '../server';
import { InvalidContentHashError, isValidContentHash, isValidPreset, type OpenedOriginal } from '../cache/content-store';
import { authorizeFileAccess, assertFileAccess, type AuthorizationDecision } from '../services/authorization';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { files } from '@pagespace/db/schema/storage';
import { pages } from '@pagespace/db/schema/core';
import { sanitizeFilename, isDangerousMimeType } from '../utils/security';
import { rateLimitRead } from '../middleware/rate-limit';
import { isHashBlocked } from '@pagespace/lib/content-safety/blocklist';

const router = Router();

/**
 * Content safety: nothing is served for a hash on the content blocklist — not
 * the original, not a preset, not its metadata. This matters most while a
 * takedown is still waiting to delete the bytes (a case held for evidence
 * storage): they exist, and must not be readable. One guard on the route
 * parameter covers every route in this router, present and future.
 *
 * A failed lookup is passed to the error handler (500): "couldn't check" is
 * never treated as "not blocked".
 */
router.param('contentHash', async (_req, res, next, contentHash: string) => {
  try {
    if (isValidContentHash(contentHash) && (await isHashBlocked(contentHash))) {
      res.status(410).json({ error: 'This file has been removed' });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
});

// Get file metadata (must come before generic preset route)
router.get('/:contentHash/metadata', rateLimitRead, async (req, res) => {
  try {
    const { contentHash } = req.params as { contentHash: string };
    const auth = req.auth;

    if (!auth) {
      return res.status(401).json({ error: 'Service authentication required' });
    }

    if (!isValidContentHash(contentHash)) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    try {
      await assertFileAccess(auth, contentHash, 'view');
    } catch {
      return res.status(403).json({ error: 'Access denied for requested file' });
    }

    const metadata = await contentStore.getCacheMetadata(contentHash);
    if (!metadata || Object.keys(metadata).length === 0) {
      return res.status(404).json({ error: 'Metadata not found' });
    }

    const sanitized = Object.fromEntries(
      Object.entries(metadata).map(([preset, entry]) => [
        preset,
        {
          preset: entry.preset,
          size: entry.size,
          mimeType: entry.mimeType,
          createdAt: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : String(entry.createdAt),
          lastAccessed:
            entry.lastAccessed instanceof Date
              ? entry.lastAccessed.toISOString()
              : String(entry.lastAccessed)
        }
      ])
    );

    res.json({ presets: sanitized });

  } catch (error) {
    if (error instanceof InvalidContentHashError) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    console.error('Metadata fetch error:', error);
    res.status(500).json({ error: 'Failed to load metadata' });
  }
});

// Serve original files (must come before generic preset route)
// codeql[js/missing-rate-limiting] Rate limiting is applied via rateLimitRead middleware
router.get('/:contentHash/original', rateLimitRead, async (req, res) => {
  let original: OpenedOriginal | null = null;
  try {
    const { contentHash } = req.params as { contentHash: string };
    const auth = req.auth;

    if (!auth) {
      return res.status(401).json({ error: 'Service authentication required' });
    }

    if (!isValidContentHash(contentHash)) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    let decision: AuthorizationDecision | undefined;
    try {
      decision = await authorizeFileAccess(auth, contentHash, 'view');
      if (!decision.allowed) {
        return res.status(403).json({ error: 'Access denied for requested file' });
      }
    } catch {
      return res.status(403).json({ error: 'Access denied for requested file' });
    }

    original = await contentStore.openOriginal(contentHash);

    if (!original) {
      return res.status(404).json({ error: 'Original file not found' });
    }

    let originalName = 'file';

    const fileRecord = await db.query.files.findFirst({
      where: eq(files.id, contentHash),
    });

    let storedMime = '';
    if (typeof fileRecord?.mimeType === 'string') {
      storedMime = fileRecord.mimeType.trim();
    }

    const linkedPageId = decision?.context?.pageId;
    if (linkedPageId) {
      const pageRecord = await db.query.pages.findFirst({
        where: eq(pages.id, linkedPageId),
      });

      if (pageRecord?.originalFileName) {
        originalName = pageRecord.originalFileName;
      } else if (pageRecord?.title) {
        originalName = pageRecord.title;
      }

      if (storedMime === '' && typeof pageRecord?.mimeType === 'string') {
        storedMime = pageRecord.mimeType.trim();
      }
    }

    const hasStoredMime = storedMime !== '';
    const contentType = hasStoredMime ? storedMime : 'application/octet-stream';

    // Sanitize filename to prevent header injection
    const sanitizedFilename = sanitizeFilename(originalName);
    const isDangerous = isDangerousMimeType(contentType);
    const forceAttachment = isDangerous || !hasStoredMime;

    res.set({
      'Content-Type': contentType,
      'Content-Length': original.size.toString(),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'ETag': `"${contentHash}-original"`,
      'X-Content-Hash': contentHash,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    });

    if (forceAttachment) {
      res.set({
        'Content-Disposition': `attachment; filename="${sanitizedFilename}"`,
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox;"
      });
      if (isDangerous) {
        console.warn(
          '[Security] Forcing download for dangerous MIME type: hash=%s type=%s filename=%s',
          contentHash, contentType, sanitizedFilename
        );
      }
    } else {
      res.set({
        'Content-Disposition': `inline; filename="${sanitizedFilename}"`,
        'Content-Security-Policy': "default-src 'none';"
      });
    }

    // The reader already has this file: its ETag names the content.
    if (req.fresh) {
      await original.close();
      res.removeHeader('Content-Type');
      res.removeHeader('Content-Length');
      return res.status(304).end();
    }
    if (req.method === 'HEAD') {
      await original.close();
      return res.end();
    }
    await pipeline(Readable.from(original.stream), res);

  } catch (error) {
    if (res.headersSent) {
      // Part of the file is already out. pipeline has cut the connection, so the
      // reader sees a download that broke off, not a complete file.
      if (!res.destroyed) res.destroy();
      if ((error as NodeJS.ErrnoException)?.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error('Serve original stopped part way:', error);
      }
      return;
    }
    await original?.close().catch(() => {});
    for (const name of res.getHeaderNames()) res.removeHeader(name);

    if (error instanceof InvalidContentHashError) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    console.error('Serve original error:', error);
    res.status(500).json({
      error: 'Failed to serve original file',
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// Serve cached files (generic route comes after specific routes)
router.get('/:contentHash/:preset', rateLimitRead, async (req, res) => {
  try {
    const contentHash = req.params.contentHash as string;
    const preset = req.params.preset as string;
    const auth = req.auth;

    if (!auth) {
      return res.status(401).json({ error: 'Service authentication required' });
    }

    if (!isValidContentHash(contentHash)) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    if (!isValidPreset(preset)) {
      return res.status(400).json({ error: 'Invalid preset name' });
    }

    try {
      await assertFileAccess(auth, contentHash, 'view');
    } catch {
      return res.status(403).json({ error: 'Access denied for requested file' });
    }

    // Get cached file
    const buffer = await contentStore.getCache(contentHash, preset);

    if (!buffer) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Determine content type based on preset or file extension
    let contentType = 'image/jpeg'; // Default

    if (preset.endsWith('.webp')) {
      contentType = 'image/webp';
    } else if (preset.endsWith('.png')) {
      contentType = 'image/png';
    } else if (preset === 'extracted-text.txt') {
      contentType = 'text/plain';
    } else if (preset === 'ocr-text.txt') {
      contentType = 'text/plain';
    }

    // Set cache headers for efficient caching
    res.set({
      'Content-Type': contentType,
      'Content-Length': buffer.length.toString(),
      'Cache-Control': 'public, max-age=31536000, immutable', // 1 year cache
      'ETag': `"${contentHash}-${preset}"`,
      'X-Content-Hash': contentHash,
      'X-Content-Type-Options': 'nosniff'
    });

    // Check if client has cached version
    const clientETag = req.headers['if-none-match'];
    if (clientETag === `"${contentHash}-${preset}"`) {
      return res.status(304).end(); // Not Modified
    }

    res.send(buffer);

  } catch (error) {
    if (error instanceof InvalidContentHashError) {
      return res.status(400).json({ error: 'Invalid content hash' });
    }

    console.error('Serve error:', error);
    res.status(500).json({
      error: 'Failed to serve file',
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

export const cacheRouter: ExpressRouter = router;
