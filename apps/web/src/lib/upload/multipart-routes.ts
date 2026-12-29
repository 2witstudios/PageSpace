import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { authenticateRequestWithOptions, checkMCPCreateScope, isAuthError, isScopedMCPAuth, isSessionAuthResult, type AuthResult } from '@/lib/auth';
import { safeParseBody } from '@/lib/validation/parse-body';
import type { AttachmentTarget } from '@pagespace/lib/services/attachment-upload-core';
import { MAX_PARTS_PER_REQUEST, PROOF_PATTERN } from '@pagespace/lib/services/multipart-upload-core';
import { findMultipartUpload, uploadDriveId, type MultipartUpload } from '@pagespace/lib/services/multipart-uploads';
import type { EnforcedAuthContext } from '@pagespace/lib/permissions/enforced-context';
import { startMultipartUpload, type MultipartResult } from './multipart-service';

const AUTH_WRITE = { allow: ['session', 'mcp'] as const, requireCSRF: true };
const AUTH_READ = { allow: ['session', 'mcp'] as const, requireCSRF: false };

export const respond = (result: MultipartResult): NextResponse => NextResponse.json(result.body, { status: result.status });

const fileFields = {
  filename: z.string().min(1).max(1024),
  mimeType: z.string().min(1).max(255),
  fileSize: z.number().int().positive(),
};

export const driveStartSchema = z.object({
  ...fileFields,
  driveId: z.string().min(1),
  title: z.string().min(1).max(1024).optional(),
  parentId: z.string().min(1).nullish(),
  position: z.enum(['before', 'after']).nullish(),
  afterNodeId: z.string().min(1).nullish(),
});
const attachmentStartSchema = z.object(fileFields);
export const partsSchema = z.object({
  jobId: z.string().min(1),
  partNumbers: z.array(z.number().int().positive()).max(MAX_PARTS_PER_REQUEST),
  includeReceived: z.boolean().optional(),
});
export const jobSchema = z.object({ jobId: z.string().min(1) });
export const finishSchema = jobSchema.extend({ proof: z.string().regex(PROOF_PATTERN) });

/** Start a channel or DM attachment, once its route has authorized the target. */
export async function handleAttachmentStart(
  request: Request,
  resolved: { ctx: EnforcedAuthContext; target: AttachmentTarget },
): Promise<Response> {
  const parsed = await safeParseBody(request, attachmentStartSchema);
  if (!parsed.success) return parsed.response;
  return respond(await startMultipartUpload({
    request,
    userId: resolved.ctx.userId,
    target: resolved.target,
    scopedTokenId: null,
    ...parsed.data,
  }));
}

export type OwnedUpload = { ok: true; auth: AuthResult; upload: MultipartUpload } | { ok: false; response: NextResponse };

/** The caller, for the steps after start. */
export const authenticateUploader = (request: Request, access: 'read' | 'write') =>
  authenticateRequestWithOptions(request, access === 'read' ? AUTH_READ : AUTH_WRITE);

/**
 * The caller's own upload. Someone else's looks like none at all. A drive-scoped
 * token reaches only uploads into its drives, and attachments, like the routes
 * that start them, take no token.
 */
export async function loadOwnUpload(auth: AuthResult, jobId: string): Promise<OwnedUpload> {
  const upload = await findMultipartUpload(jobId, auth.userId);
  if (!upload || (upload.target.type !== 'drive' && !isSessionAuthResult(auth))) {
    return { ok: false, response: NextResponse.json({ error: 'This upload has expired or was cancelled. Please upload the file again.' }, { status: 404 }) };
  }
  const scopeError = checkMCPCreateScope(auth, uploadDriveId(upload.target));
  return scopeError ? { ok: false, response: scopeError } : { ok: true, auth, upload };
}

export const scopedTokenIdOf = (auth: AuthResult): string | null => (isScopedMCPAuth(auth) ? auth.tokenId : null);

/** Authenticate, parse `{ jobId }`-shaped bodies and load the caller's upload. */
export async function resolveOwnUpload<T extends { jobId: string }>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<{ ok: true; auth: AuthResult; upload: MultipartUpload; body: T } | { ok: false; response: Response }> {
  const auth = await authenticateUploader(request, 'write');
  if (isAuthError(auth)) return { ok: false, response: auth.error };
  const parsed = await safeParseBody(request, schema);
  if (!parsed.success) return { ok: false, response: parsed.response };
  const owned = await loadOwnUpload(auth, parsed.data.jobId);
  return owned.ok ? { ...owned, body: parsed.data } : owned;
}
