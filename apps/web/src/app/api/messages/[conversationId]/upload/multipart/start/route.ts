import { NextRequest, NextResponse } from 'next/server';
import { resolveConversationTarget } from '@/lib/upload/attachment-route-helpers';
import { handleAttachmentStart } from '@/lib/upload/multipart-routes';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** Start a multipart upload of a DM attachment. The later steps are /api/upload/multipart's. */
export async function POST(request: NextRequest, context: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await context.params;
  try {
    const resolved = await resolveConversationTarget(request, conversationId);
    if (!resolved.ok) return resolved.response;
    return await handleAttachmentStart(request, resolved);
  } catch (error) {
    loggers.api.error('DM attachment multipart start error', error as Error, { conversationId });
    return NextResponse.json({ error: 'Failed to start upload' }, { status: 500 });
  }
}
