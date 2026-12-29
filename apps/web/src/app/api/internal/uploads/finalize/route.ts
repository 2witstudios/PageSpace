import { z } from 'zod/v4';
import { authenticateServiceSecret } from '@/lib/auth/service-secret';
import { finalizeLargeUpload } from '@/lib/upload/finalize-large-upload';
import { safeParseBody } from '@/lib/validation/parse-body';
import { loggers } from '@pagespace/lib/logging/logger-config';

const bodySchema = z.object({ uploadId: z.string().min(1), published: z.boolean() });

/**
 * POST /api/internal/uploads/finalize
 *
 * The processor calls this once it has read a large upload through and put it in
 * its place (apps/processor/src/services/upload-finalize-client.ts). The answer
 * is `{ outcome }`; any other status means "try again".
 *
 * Auth: the shared service secret. Nothing about the file is taken from the
 * request: who, where, hash, type and size are all in the upload's own row.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = authenticateServiceSecret(request);
  if (!auth.ok) return auth.response;
  const parsed = await safeParseBody(request, bodySchema);
  if (!parsed.success) return parsed.response;
  try {
    return Response.json(await finalizeLargeUpload(parsed.data.uploadId, parsed.data.published));
  } catch (error) {
    loggers.api.error('Finalizing a large upload failed', error instanceof Error ? error : new Error(String(error)), { uploadId: parsed.data.uploadId });
    return Response.json({ error: 'Could not finalize the upload' }, { status: 503 });
  }
}
