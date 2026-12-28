import { audit } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { settleMachineActivitySerialized } from '@pagespace/lib/services/sandbox/activity/activity-settle';
import { NextResponse } from 'next/server';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

/**
 * Cron endpoint that charges machine time recorded as activity (a preview kept open), some minutes after the fact and
 * only where nothing else has paid for it. The rules are in `activity-settle.ts`.
 *
 * Where nothing is billed (`tenant`, `onprem`) it answers `disabled` and reads nothing. Runs that overlap are kept out
 * by a database lock.
 *
 * Authentication: HMAC-signed request with X-Cron-Timestamp, X-Cron-Nonce,
 * X-Cron-Signature headers.
 */
export async function GET(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) {
    return authError;
  }

  try {
    const run = await settleMachineActivitySerialized();
    if (run.outcome === 'settled' && run.processed > 0) {
      const { outcome: _outcome, ...counts } = run;
      audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'settle_machine_activity', details: counts });
    }
    return NextResponse.json({ success: true, ...run, timestamp: new Date().toISOString() });
  } catch (error) {
    loggers.system.error('[Cron] Error settling machine activity', error as Error);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return GET(request);
}
