import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { resolveAssistantLocation } from '@/lib/ai/core/assistant-location';
import { parseContextRef } from '@/lib/ai/shared/buildContextRef';
import { countRoute } from '@/lib/monitoring/conversation-use';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: false };

/**
 * GET the drive a message to the global assistant would count as sent from here (`routeType`, `pageId`, `driveId`: the
 * message's own contextRef), or null for none. A composer names the credit source of that drive before the first message
 * (SPEND-2), so it asks what the message itself will ask. A place the person can't open answers null, like no place.
 */
async function getLocation(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  try {
    const contextRef = parseContextRef(Object.fromEntries(new URL(request.url).searchParams));
    const { location } = await resolveAssistantLocation(auth, contextRef);
    const driveId = location?.currentDrive?.id ?? null;
    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'global_chat', resourceId: 'location', details: { action: 'resolve_assistant_location' } });
    return NextResponse.json({ driveId });
  } catch (error) {
    loggers.api.error('Error resolving the assistant location:', error as Error);
    return NextResponse.json({ error: 'Failed to resolve the location' }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return countRoute(request, '/api/ai/global/location', () => getLocation(request));
}
