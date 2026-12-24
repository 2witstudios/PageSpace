import { reconcileComputeUsage } from '@pagespace/lib/services/sandbox/compute-usage-reconcile';
import { audit } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { NextResponse } from 'next/server';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { alertOperators } from '@/lib/observability/operator-alert';

/**
 * DAILY cron that sets the compute usage the provider recorded for the previous UTC day beside the
 * usage we recorded (see `compute-usage-reconcile.ts` in @pagespace/lib).
 *
 * REPORT-ONLY: the result goes to the log, the audit log and the response. Nothing is charged,
 * adjusted or stopped.
 *
 * No Sprites token is a green `unconfigured`. A token that may not read usage is a green `refused`
 * plus an operator alert, since only a person can replace it. Any other failure to read the provider
 * is a 502, so the cron log shows the day that was missed.
 *
 * Authentication: HMAC-signed request with X-Cron-Timestamp, X-Cron-Nonce, X-Cron-Signature headers.
 */
export async function GET(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) {
    return authError;
  }

  try {
    const run = await reconcileComputeUsage();
    const timestamp = new Date().toISOString();

    if (run.outcome === 'unconfigured') {
      console.log('[Cron] Compute usage reconcile: unconfigured');
      return NextResponse.json({ success: true, outcome: run.outcome, timestamp });
    }
    if (run.outcome === 'refused') {
      loggers.system.warn('[Cron] Compute usage reconcile: the provider refused the usage request', { status: run.status });
      alertOperators('The Sprites token may not read compute usage, so usage is not being reconciled', {
        status: String(run.status),
      });
      return NextResponse.json({ success: true, outcome: run.outcome, status: run.status, timestamp });
    }
    if (run.outcome === 'unavailable') {
      loggers.system.warn('[Cron] Compute usage reconcile: provider usage could not be read', { status: run.status });
      return NextResponse.json({ success: false, outcome: run.outcome, status: run.status, timestamp }, { status: 502 });
    }

    const { outcome, ...report } = run;
    loggers.system.info('[Cron] Compute usage reconcile', { ...report });
    audit({
      eventType: 'data.read',
      resourceType: 'cron_job',
      resourceId: 'reconcile_compute_usage',
      details: { ...report },
    });
    return NextResponse.json({ success: true, outcome, ...report, timestamp });
  } catch (error) {
    loggers.system.error('[Cron] Error reconciling compute usage', error as Error);
    return NextResponse.json({ success: false, error: 'Compute usage could not be reconciled' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return GET(request);
}
