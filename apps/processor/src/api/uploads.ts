import { Router, type Router as RouterType } from 'express';
import { findMultipartUpload } from '@pagespace/lib/services/multipart-uploads';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { queueManager } from '../server';

const router: RouterType = Router();

/**
 * Queue the check of a large upload whose parts are all in. Takes only a token
 * bound to the uploader, and nothing about the file: the job reads the upload's row.
 */
router.post('/:uploadId/verify', async (req, res) => {
  const auth = req.auth;
  if (!auth?.userId) return res.status(401).json({ error: 'Service authentication required' });
  const binding = auth.resourceBinding;
  if (binding?.type !== 'user' || binding.id !== auth.userId) {
    return res.status(403).json({ error: 'Token missing valid resource binding' });
  }

  const { uploadId } = req.params;
  try {
    const upload = await findMultipartUpload(uploadId, auth.userId);
    if (!upload) return res.status(404).json({ error: 'Upload not found' });
    if (upload.status !== 'verifying') return res.status(409).json({ error: 'Upload is not waiting to be checked' });
    await queueManager.addJob('verify-large-upload', { uploadId }, { singletonKey: uploadId });
    return res.status(202).json({ success: true });
  } catch (error) {
    // Already queued is what the caller wants.
    if (error instanceof Error && error.message.includes('duplicate or rejected')) return res.status(202).json({ success: true });
    loggers.processor.error('Failed to queue the check of a large upload', error as Error, { uploadId });
    return res.status(500).json({ error: 'Failed to queue the check' });
  }
});

export const uploadsRouter: RouterType = router;
