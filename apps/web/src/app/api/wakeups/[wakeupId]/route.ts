import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { cancelWakeup } from '@/lib/wakeups/wakeup-service';

/**
 * DELETE /api/wakeups/[wakeupId] — cancel one of the signed-in person's own
 * pending wakeups or active watches. Someone else's id answers 404, the same as
 * a missing one; an id that already fired, expired or was cancelled answers 409.
 */
const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

export async function DELETE(request: Request, context: { params: Promise<{ wakeupId: string }> }) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const { wakeupId } = await context.params;

  const outcome = await cancelWakeup({ userId: auth.userId, wakeupId });
  if (!outcome.cancelled) {
    return outcome.reason === 'not_found'
      ? NextResponse.json({ error: 'Not found' }, { status: 404 })
      : NextResponse.json({ error: 'This wakeup already fired, expired or was cancelled.' }, { status: 409 });
  }

  auditRequest(request, {
    eventType: 'data.write',
    userId: auth.userId,
    resourceType: 'agent_wakeup',
    resourceId: wakeupId,
    details: { action: 'cancel', kind: outcome.wakeup.kind },
  });
  return NextResponse.json({ ok: true, id: wakeupId });
}
