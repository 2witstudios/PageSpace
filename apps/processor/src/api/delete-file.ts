import { Router, type Router as RouterType } from 'express';
import { contentStore } from '../server';
import { isValidContentHash } from '../cache/content-store';
import { isHeldForTakedown } from '../services/takedown-guard';
import {
  assertDeleteFileAccess,
  DeleteFileAuthorizationError,
  DeleteFileReferencedError,
} from '../services/rbac';

const router: RouterType = Router();

/**
 * DELETE /:contentHash
 * Deletes the original file and its cache for the given content hash.
 * Requires files:delete scope.
 */
router.delete('/:contentHash', async (req, res) => {
  const { contentHash } = req.params;
  const auth = req.auth;

  if (!contentHash || !isValidContentHash(contentHash)) {
    return res.status(400).json({ error: 'Invalid content hash format' });
  }

  if (!auth?.userId) {
    return res.status(401).json({ error: 'Service authentication required' });
  }

  try {
    await assertDeleteFileAccess(auth, contentHash);

    // A blocked hash is deleted only by its content takedown, which preserves a
    // copy first. Reaping it here could destroy the only copy while a case is
    // still waiting to preserve it. The caller keeps its row and moves on.
    if (await isHeldForTakedown(contentHash)) {
      return res.status(409).json({ error: 'File is held and cannot be hard deleted', held: true });
    }

    const { originalDeleted, cacheDeleted } = await contentStore.deleteOriginalAndCache(contentHash);

    console.log(
      `[delete-file] contentHash=${contentHash} originalDeleted=${originalDeleted} cacheDeleted=${cacheDeleted}`
    );

    // Storage confirms the delete of an object that was not there, so this is a
    // failure. The caller keeps its record then, or nothing would find the bytes again.
    if (!originalDeleted) {
      return res.status(502).json({
        success: false,
        contentHash,
        originalDeleted,
        cacheDeleted,
      });
    }

    return res.json({
      success: true,
      contentHash,
      originalDeleted,
      cacheDeleted,
    });
  } catch (error) {
    if (error instanceof DeleteFileAuthorizationError) {
      return res.status(403).json({ error: 'Access denied for requested file' });
    }

    if (error instanceof DeleteFileReferencedError) {
      return res.status(409).json({ error: 'File is still referenced and cannot be hard deleted' });
    }

    console.error('[delete-file] Error:', error);
    return res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to delete file',
    });
  }
});

export const deleteFileRouter: RouterType = router;
