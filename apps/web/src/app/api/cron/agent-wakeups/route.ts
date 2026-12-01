import { NextResponse } from 'next/server';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { audit } from '@pagespace/lib/audit/audit-log';
import { buildWakeupCronSteps, runWakeupCronSteps } from '@/lib/wakeups/wakeup-engine';

/**
 * Agent wakeups and watches (epic Agent Sleep, SLP-1) — every minute.
 *
 * The body is a LIST OF COMPOSABLE STEPS (`buildWakeupCronSteps`): expire past
 * `expiresAt`, reset rows stuck in `firing` for over 10 minutes, hold watches at
 * their daily cap, then claim every due row (pending → firing, `FOR UPDATE SKIP
 * LOCKED`) and deliver it into its bound conversation through the chat
 * pipeline. Each step is failure-isolated; a later slice appends its own step
 * to the list rather than editing this handler.
 *
 * Delivery hops to `/api/internal/agent-dispatch` (signed), which runs the turn
 * through `dispatchChatTurn` as the owner — authorized, credit gated and
 * metered like a human turn — so this request returns once each turn is
 * admitted, not when it finishes generating.
 *
 * Authentication: HMAC-signed request with X-Cron-Timestamp, X-Cron-Nonce, X-Cron-Signature.
 */
export const maxDuration = 300;

export async function POST(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) return authError;

  try {
    const steps = await runWakeupCronSteps(buildWakeupCronSteps(), new Date());
    const failedSteps = Object.entries(steps).filter(([, result]) => 'error' in result).map(([name]) => name);
    audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'agent-wakeups', details: { steps } });
    if (failedSteps.length > 0) {
      loggers.api.error('[Cron] Agent wakeups: steps failed', undefined, { failedSteps });
      return NextResponse.json({ success: false, steps }, { status: 500 });
    }
    return NextResponse.json({ success: true, steps });
  } catch (error) {
    loggers.api.error('[Cron] Agent wakeups failed', error instanceof Error ? error : undefined);
    return NextResponse.json({ success: false, error: 'Agent wakeups cron failed' }, { status: 500 });
  }
}
