import { NextResponse } from 'next/server';
import { audit } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { releaseHeldAgentMessages } from '@pagespace/lib/notifications/agent-messages';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

/**
 * Cron endpoint that releases agent-message notifications held for quiet hours (SLP-2.3).
 *
 * When an agent messages its owner during their quiet hours, the message lands in chat at once
 * but its AGENT_MESSAGE notification is held until the quiet window closes. Every 5 minutes this
 * raises the ones whose window has closed (bell, toast, push, email), each exactly once even if
 * two ticks overlap, and drops any whose owner has since turned agent messages off.
 *
 * Authentication: HMAC-signed request with X-Cron-Timestamp, X-Cron-Nonce, X-Cron-Signature headers.
 */
export async function GET(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) {
    return authError;
  }

  try {
    const now = new Date();
    const { released, dropped, failed } = await releaseHeldAgentMessages(now);

    if (released + dropped + failed > 0) {
      audit({
        eventType: 'data.write',
        resourceType: 'cron_job',
        resourceId: 'agent_messages_release',
        details: { released, dropped, failed },
      });
    }

    return NextResponse.json({ success: true, released, dropped, failed, timestamp: now.toISOString() });
  } catch (error) {
    loggers.system.error('[Cron] Error releasing held agent messages', error as Error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  return GET(request);
}
