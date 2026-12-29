import { canPrincipalViewPage, canPrincipalEditPage } from '@/lib/auth/principal-permissions';
import { contentRemovedResponse, refuseRemovedContent } from '@/lib/content-safety/removed-response';
import { getS3Bucket, getS3Client, toContentHash } from '@/lib/presigned-url';
import { readS3ObjectBounded, SNIFF_BYTES } from '@/lib/storage/s3-objects';
import { needsSavingAsDocx, SAVE_AS_DOCX_FIRST } from '@/lib/word-file';
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core';
import { PageType } from '@pagespace/lib/utils/enums'
import { canConvertToType } from '@pagespace/lib/content/page-type-validators'

import { createPageServiceToken } from '@pagespace/lib/services/validated-service-token';
import { createId } from '@paralleldrive/cuid2';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { getActorInfo, logFileActivity, logPageActivity } from '@pagespace/lib/monitoring/activity-logger';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

/**
 * A proxy in front of this server may close a request that has been silent for
 * 60 seconds. The processor gives itself 45 (CONVERSION_WAIT_MS and
 * CONVERSION_TIME_LIMIT_MS in its word-renderer), so its own answer comes first
 * unless it is down.
 */
const PROCESSOR_TIMEOUT_MS = 50_000;

/** For each of the two requests that read a file's first bytes, so that those 60 seconds still hold. */
const FIRST_BYTES_TIMEOUT_MS = 2_000;

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

interface RouteParams {
  params: Promise<{
    id: string;
  }>;
}

export async function POST(
  request: NextRequest,
  context: RouteParams
) {
  try {
    // Await the params as required in Next.js 15
    const { id } = await context.params;

    // Verify authentication
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const userId = auth.userId;

    auditRequest(request, { eventType: 'data.write', userId, resourceType: 'file', resourceId: id, details: { action: 'convert' } });

    // Get request body
    const body = await request.json();
    const { title } = body;

    if (!title || typeof title !== 'string') {
      return NextResponse.json({ error: 'Title is required' }, { status: 400 });
    }

    // Fetch the file metadata
    const filePage = await db.query.pages.findFirst({
      where: eq(pages.id, id),
      with: {
        drive: true,
      },
    });

    if (!filePage) {
      return NextResponse.json({ error: 'File not found' }, { status: 404 });
    }

    // Verify conversion is allowed
    if (!canConvertToType(filePage.type as PageType, PageType.DOCUMENT)) {
      return NextResponse.json({ error: 'Cannot convert this page type to document' }, { status: 400 });
    }

    // Verify it's a Word document
    const isWordDoc = [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ].includes(filePage.mimeType || '');

    if (!isWordDoc) {
      return NextResponse.json({ error: 'File is not a Word document' }, { status: 400 });
    }

    const canView = await canPrincipalViewPage(auth, filePage.id);
    if (!canView) {
      return deniedResponse(actor, filePage.id, NextResponse.json({ error: 'You do not have access to this file' }, { status: 403 }));
    }

    const canEdit = await canPrincipalEditPage(auth, filePage.id);
    if (!canEdit) {
      return deniedResponse(actor, filePage.id, NextResponse.json({ error: 'You do not have permission to convert this file' }, { status: 403 }));
    }

    if (!filePage.filePath) {
      return NextResponse.json({ error: 'File path not found' }, { status: 500 });
    }

    // Taken down: answer "removed" instead of asking the processor for bytes that are gone or blocked.
    const contentHash = toContentHash(filePage.filePath);
    const removed = await refuseRemovedContent(contentHash);
    if (removed) return removed;

    // A file that cannot be read here is left to the processor, which has its own answers for that.
    const firstBytes = await readS3ObjectBounded(
      getS3Client(), getS3Bucket(), `files/${contentHash}/original`, SNIFF_BYTES, FIRST_BYTES_TIMEOUT_MS
    ).catch(() => null);
    if (firstBytes && needsSavingAsDocx(firstBytes.bytes)) {
      return NextResponse.json({ error: SAVE_AS_DOCX_FIRST }, { status: 400 });
    }

    // Create opaque service token for processor authentication (validates page permissions)
    const { token: serviceToken } = await createPageServiceToken(
      actor,
      filePage.id,
      ['files:read'],
      '5m'
    );

    // The processor reads the Word file: doing it here would hold up everyone else's requests.
    // Hanging up, because the person left or time ran out, makes it stop.
    const processorUrl = process.env.PROCESSOR_URL || 'http://processor:3003';
    const conversion = await fetch(`${processorUrl}/api/convert/word/${encodeURIComponent(filePage.id)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceToken}` },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(PROCESSOR_TIMEOUT_MS)]),
    });

    if (conversion.status === 410) return contentRemovedResponse();
    // Too large, busy, or out of time: these reasons are written for the person waiting.
    if ([413, 503, 504].includes(conversion.status)) {
      const { error } = (await conversion.json()) as { error: string };
      return NextResponse.json({ error }, { status: conversion.status });
    }
    if (!conversion.ok) {
      throw new Error(`Processor returned ${conversion.status}: ${await conversion.text()}`);
    }

    const htmlContent = await conversion.text();

    // Create a new DOCUMENT page with the converted content
    const newPageId = createId();
    
    // Get position for new page (place it right after the original file)
    const newPosition = filePage.position + 0.5;

    // The last moment to leave without a page. Once it is being saved it stays, and is announced like any other.
    request.signal.throwIfAborted();

    // Create the new document page
    const [newPage] = await db.insert(pages).values({
      id: newPageId,
      title: title.trim(),
      type: PageType.DOCUMENT,
      content: htmlContent,
      position: newPosition,
      driveId: filePage.driveId,
      parentId: filePage.parentId,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).returning();

    // Broadcast the page creation event
    if (filePage.drive) {
      await broadcastPageEvent(
        createPageEventPayload(filePage.drive.id, newPageId, 'created', {
          title: newPage.title,
          type: newPage.type,
          parentId: newPage.parentId,
        })
      );
    }

    // Log file conversion and page creation for compliance (fire-and-forget)
    const actorInfo = await getActorInfo(userId);

    // Log the file conversion operation
    logFileActivity(userId, 'convert', {
      fileId: filePage.id,
      fileName: filePage.originalFileName || filePage.title,
      fileType: filePage.mimeType || undefined,
      driveId: filePage.driveId,
      pageId: newPage.id, // Link to the created page
    }, actorInfo);

    // Log the new page creation with metadata about the source file
    logPageActivity(userId, 'create', {
      id: newPage.id,
      title: newPage.title,
      driveId: filePage.driveId,
    }, {
      ...actorInfo,
      metadata: {
        convertedFromFileId: filePage.id,
        convertedFromFileName: filePage.originalFileName || filePage.title,
      },
    });

    return NextResponse.json({
      success: true,
      pageId: newPage.id,
      title: newPage.title,
    });

  } catch (error) {
    // The person cancelled or left: nobody reads this answer, and nothing went wrong.
    if (request.signal.aborted && error === request.signal.reason) {
      return new NextResponse(null, { status: 499 });
    }
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return NextResponse.json(
        { error: 'Converting this document took too long, so it was stopped. Please try again later.' },
        { status: 504 }
      );
    }
    console.error('Document conversion error:', error);
    return NextResponse.json(
      { error: 'Failed to convert document' },
      { status: 500 }
    );
  }
}
