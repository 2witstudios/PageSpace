import { NextResponse } from 'next/server';
import { reconcileAllPublishedVisibility } from '@pagespace/lib/organizations/published-visibility';
import { audit } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { clearSitesOfErasuresUnderWay } from '@/lib/erasure/clear-sites';
import { retryTrashedPublished } from '@/lib/canvas/retry-trashed';
import { createPublishedObjectStore, isPublishConfigured } from '@/lib/canvas/published-storage';

/**
 * Cron endpoint: make the public publish bucket match every org's LIVE publishing policies (Spec POL-4).
 *
 * A paused site is moved to `suspended/<prefix>/` and a restored one moved back (see
 * organizations/published-visibility-core.ts). The move runs right after a policy change, but the object store can
 * fail part way or be down; this sweep, every 10 minutes, finishes whatever is left: it re-parks anything that
 * reappeared in a hidden site's public prefix and restores any parked site whose policy says visible again. It
 * reads the policy, never a marker, so it is idempotent: a tick with nothing to do lists and changes nothing.
 *
 * It first clears the sites of drives that go with an account whose erasure is under way (see lib/erasure/clear-sites.ts):
 * the erasure worker waits for this. Last, it takes pages off the web that are in the trash and still published.
 *
 * A prefix that fails to move, a site that can't be cleared, or a page in the trash that stays published makes the run a 500 so it pages; the next tick retries it.
 * Where publishing is not configured (no bucket) only the leftover publish records of such drives are dropped.
 *
 * Authentication: HMAC-signed request with X-Cron-Timestamp, X-Cron-Nonce, X-Cron-Signature.
 */
export async function GET(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) return authError;

  try {
    const erasing = await clearSitesOfErasuresUnderWay();
    if (erasing.failed > 0) loggers.system.error('[Cron] Published visibility: sites of erasures under way not cleared', undefined, { ...erasing });
    if (erasing.givenUp > 0) loggers.system.warn('[Cron] Published visibility: failed erasures that are not retried any more, sites left alone', { count: erasing.givenUp });
    if (!isPublishConfigured()) return NextResponse.json({ success: true, skipped: 'publishing_not_configured' });

    const outcomes = await reconcileAllPublishedVisibility(createPublishedObjectStore());
    const trash = await retryTrashedPublished();
    const count = (action: string) => outcomes.filter((o) => o.action === action).length;
    const summary = { prefixes: outcomes.length, parked: count('parked'), restored: count('restored'), unchanged: count('unchanged'), failed: count('failed'), erasures: erasing.erasures, erasuresFailed: erasing.failed, erasuresGivenUp: erasing.givenUp, trashed: trash.trashed, trashedFailed: trash.failed };
    audit({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'reconcile_published_visibility', details: { ...summary } });
    if (summary.failed > 0) {
      loggers.system.error('[Cron] Published visibility: prefixes failed', undefined, { ...summary, failedPrefixes: outcomes.filter((o) => o.action === 'failed').map((o) => o.prefix) });
      return NextResponse.json({ success: false, error: `${summary.failed} prefix(es) failed`, ...summary }, { status: 500 });
    }
    if (erasing.failed > 0) {
      return NextResponse.json({ success: false, error: `${erasing.failed} erasure(s) with a site left`, ...summary }, { status: 500 });
    }
    if (trash.failed > 0) {
      return NextResponse.json({ success: false, error: `${trash.failed} page(s) in the trash still published`, ...summary }, { status: 500 });
    }
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    loggers.system.error('[Cron] Published visibility reconcile failed', error instanceof Error ? error : undefined);
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
  }
}
