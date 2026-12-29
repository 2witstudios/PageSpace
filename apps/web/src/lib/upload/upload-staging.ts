import { randomUUID } from 'crypto';
import { SAFE_UPLOAD_ID, buildUploadStagingKey } from '@pagespace/lib/services/multipart-upload-core';

export { buildUploadStagingKey };

/**
 * Server-only copy of a job's staged bytes, hashed before publication. Never
 * signed for a client. Unique per promotion attempt: two concurrent completions
 * of one job must never share it, or one could overwrite the copy the other
 * already hashed before it is published.
 */
export function buildUploadHoldingKey(jobId: string): string {
  if (!SAFE_UPLOAD_ID.test(jobId)) {
    throw new Error('Refusing to build a holding key from an unsafe job id');
  }
  return `uploads/verifying/${jobId}/${randomUUID()}`;
}
