import { NextRequest, NextResponse } from 'next/server';
import { resolveChannelTarget } from '@/lib/upload/attachment-route-helpers';
import { handleAttachmentStart } from '@/lib/upload/multipart-routes';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** Start a multipart upload of a channel attachment. The later steps are /api/upload/multipart's. */
export async function POST(request: NextRequest, context: { params: Promise<{ pageId: string }> }) {
  const { pageId } = await context.params;
  try {
    const resolved = await resolveChannelTarget(request, pageId);
    if (!resolved.ok) return resolved.response;
    return await handleAttachmentStart(request, resolved);
  } catch (error) {
    loggers.api.error('Channel attachment multipart start error', error as Error, { pageId });
    return NextResponse.json({ error: 'Failed to start upload' }, { status: 500 });
  }
}
