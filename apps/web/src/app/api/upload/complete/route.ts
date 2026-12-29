import { NextResponse } from 'next/server';
import { eq } from '@pagespace/db/operators';
import { authenticateRequestWithOptions, isAuthError, checkMCPCreateScope, isScopedMCPAuth } from '@/lib/auth';
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import { getUserDrivePermissions } from '@pagespace/lib/permissions/permissions';
import { getAppDriveAccessLevel } from '@pagespace/lib/permissions/app-permissions';
import { chargeStorageForStore, shouldChargeForStore } from '@pagespace/lib/services/storage-limits';
import { releasePendingUpload } from '@pagespace/lib/services/pending-uploads';
import { uploadSemaphore } from '@pagespace/lib/services/upload-semaphore';
import { buildS3Key } from '@pagespace/lib/services/upload-validation';
import { isUploadBlocked } from '@pagespace/lib/content-safety/upload-gate';
import { contentBlockedResponse } from '@/lib/upload/content-blocked-response';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { enqueueProcessorJob } from '@/lib/upload/processor-effects';
import { CrossTenantClaimError, createUploadedPageInTx, recordPageUpload } from '@/lib/upload/finalize-page-upload';
import { digestStoredObject } from '@/lib/upload/s3-effects';
import { promoteStagedUpload } from '@/lib/upload/promote-staged-upload';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

interface CompleteRequestBody {
  jobId: string;
  title: string;
  parentId?: string | null;
  // Tree ordering: drop a file before/after a sibling. Omitted = append at end.
  position?: 'before' | 'after' | null;
  afterNodeId?: string | null;
  // contentHash / driveId / mimeType / fileSize are intentionally NOT read from
  // the body — they are taken from the presign-reserved slot (see getSlotMetadata).
}

export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const { userId } = auth;

  let body: CompleteRequestBody;
  try {
    body = await request.json() as CompleteRequestBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { jobId, title, parentId, position, afterNodeId } = body;

  if (!jobId || !title) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // contentHash / driveId / fileSize / mimeType come from the slot reserved at
  // presign time — never from the client body — so a verified jobId can't be
  // replayed against a different drive, hash, size, or MIME type.
  const reserved = uploadSemaphore.getSlotMetadata(jobId, userId);
  if (!reserved) {
    return NextResponse.json({ error: 'Invalid or expired jobId' }, { status: 403 });
  }
  const { contentHash, driveId, fileSize, mimeType } = reserved;
  // H3 hint captured at presign (server-trusted). The authoritative anti-claim
  // check is the atomic `files`-row ownership claim in the transaction below;
  // this only short-circuits the legitimate-dedup case. Default to the safe
  // (most restrictive) value if an older slot lacks it.
  const callerAlreadyReferences = reserved.callerAlreadyReferences ?? false;

  // Scoped MCP tokens may only act on the drive they were granted for.
  const scopeError = checkMCPCreateScope(auth, driveId);
  if (scopeError) return scopeError;

  // A scoped MCP token is its own drive member — uploads require the TOKEN's
  // role to grant edit, not the owning user's.
  if (isScopedMCPAuth(auth)) {
    const level = await getAppDriveAccessLevel(actorFromAuth(auth), auth.tokenId, driveId);
    if (!level?.canEdit) {
      return NextResponse.json({ error: 'You do not have permission to upload to this drive' }, { status: 403 });
    }
  } else {
    const drivePerms = await getUserDrivePermissions(actorFromAuth(auth), driveId);
    if (!drivePerms) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Drive not found' }, { status: 404 }));
    }
    if (!drivePerms.canEdit) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'You do not have permission to upload to this drive' }, { status: 403 }));
    }
  }

  // Content blocklist, re-checked: the hash may have been blocked since presign,
  // and the dedup fast-path reaches here without any PUT. A lookup that throws
  // must still release both reservations, then propagate.
  let blocked: boolean;
  try {
    blocked = await isUploadBlocked({ contentHash, userId, entryPoint: 'upload.complete', request, details: { driveId } });
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    throw err;
  }
  if (blocked) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    return contentBlockedResponse();
  }

  // A client-supplied parentId is only gated by drive-level edit access above, so
  // confirm the parent actually lives in this (reserved) drive and isn't trashed —
  // otherwise an editor of one drive could nest the upload under a page in another
  // (or private) drive.
  const resolvedParentId = parentId ?? null;
  if (resolvedParentId) {
    const parent = await db.query.pages.findFirst({ where: eq(pages.id, resolvedParentId) });
    if (!parent || parent.driveId !== driveId || parent.isTrashed) {
      return NextResponse.json({ error: 'Invalid parent page' }, { status: 400 });
    }
  }

  // The stored bytes are proven HERE, before any page or `files` row exists. A
  // presigned PUT binds a key and a length, never the bytes, and stays valid
  // for its whole TTL, so presign signs it for a per-job staging key the client
  // can keep rewriting. promoteStagedUpload copies staging to a server-only
  // holding key, hashes that copy, and publishes exactly it to the served key —
  // so only bytes this server hashed are ever written there. With no staging
  // object (the dedup fast-path skipped the PUT), the existing served object is
  // hashed instead; a mismatch there is refused but never deleted, since other
  // completions may own that shared key. The blocklist check above ran on the
  // declared hash; equal hashes mean it covered the verified bytes too.
  const s3Key = buildS3Key(contentHash);
  const refuse = async (body: { error: string }, status: number) => {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    return NextResponse.json(body, { status });
  };
  const VERIFY_FAILED = { error: 'Uploaded file failed integrity verification' };
  const logContext = { userId, driveId, jobId, contentHash };
  let uploadedForThisJob = false;
  try {
    const promoted = await promoteStagedUpload({ jobId, contentHash, maxBytes: fileSize, servedKey: s3Key });
    if (promoted.status === 'mismatch') {
      loggers.security.warn('Upload verify: staged bytes do not match the declared hash', logContext);
      return await refuse(VERIFY_FAILED, 422);
    }
    uploadedForThisJob = promoted.status === 'promoted';
    if (promoted.status === 'no_staging') {
      const existing = await digestStoredObject(s3Key, fileSize);
      if (existing.status === 'missing') {
        return await refuse({ error: 'Uploaded object not found in storage' }, 409);
      }
      if (existing.status === 'oversize' || existing.sha256 !== contentHash) {
        loggers.security.warn('Upload verify: served object does not match its key; left in place', logContext);
        return await refuse(VERIFY_FAILED, 422);
      }
    }
  } catch (err) {
    loggers.api.error('Upload verify failed', err instanceof Error ? err : new Error(String(err)), logContext);
    return await refuse({ error: 'File verification is temporarily unavailable. Please try again.' }, 503);
  }

  let newPage: typeof pages.$inferSelect;
  // M8: storage is content-addressed — only the FIRST physical store of a blob
  // inserts a `files` row (createdBy = uploader). Charge once, on that insert, so
  // dedup completes don't N-charge while the reaper only ever credits once.
  let fileWasInserted = false;
  try {
    const result = await db.transaction((tx) => createUploadedPageInTx(tx, {
      contentHash,
      driveId,
      title,
      originalName: title,
      mimeType,
      fileSize,
      userId,
      parentId: resolvedParentId,
      position,
      afterNodeId,
      callerAlreadyReferences,
      uploadedForThisJob,
    }));
    newPage = result.page;
    fileWasInserted = result.fileWasInserted;
  } catch (err) {
    uploadSemaphore.releaseUploadSlot(jobId);
    await releasePendingUpload(jobId).catch(() => undefined);
    if (err instanceof CrossTenantClaimError) {
      return NextResponse.json(
        { error: 'This file could not be verified for upload. Please re-upload the original file.' },
        { status: 409 },
      );
    }
    throw err;
  }

  uploadSemaphore.releaseUploadSlot(jobId);

  // The page is committed. Everything below is best-effort bookkeeping — a
  // failure here must not turn a successful upload into a 500 (which would make
  // the client retry and duplicate the page).
  try {
    // Isolated from the rest of this block: a transient failure releasing the
    // pending_uploads row must not skip the processor enqueue, storage charge,
    // or audit/activity logging below (#2225 review — CodeRabbit).
    await releasePendingUpload(jobId).catch((err) => {
      loggers.api.warn('releasePendingUpload failed after successful complete', {
        jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    try {
      await enqueueProcessorJob(actorFromAuth(auth), driveId, newPage.id);
    } catch (err) {
      // Best-effort by design, but the page now has no derived content
      // (thumbnails/OCR/extraction) until reprocessed — keep this loud.
      loggers.api.error('Failed to enqueue processor job', err instanceof Error ? err : new Error(String(err)), {
        userId,
        driveId,
        pageId: newPage.id,
      });
    }

    // M8: charge only on the first physical store of the blob (symmetric with the
    // single credit the reaper issues at unlink). Dedup completes store no new
    // bytes and must not be charged.
    if (shouldChargeForStore(fileWasInserted)) {
      // WAL-9, O-9: an org drive's bytes bill the org, never the uploader's personal quota.
      await chargeStorageForStore(userId, driveId, fileSize, { pageId: newPage.id, eventType: 'upload' });
    }

    await recordPageUpload({ request, userId, driveId, pageId: newPage.id, contentHash, fileName: title, mimeType, fileSize });
  } catch (err) {
    console.error('Post-commit bookkeeping failed for upload:', err);
  }

  return NextResponse.json({ success: true, page: newPage });
}
