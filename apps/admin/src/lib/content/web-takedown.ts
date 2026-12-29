import type { TakedownRequest, TakedownResponse } from '@pagespace/lib/content-safety/takedown-request';
import { loggers } from '@pagespace/lib/logging/logger-config';

/**
 * The admin app's one way to run a content takedown: hand it to the web app.
 *
 * Takedown deletes objects from the private uploads bucket and the public
 * publish bucket. Only the web app holds credentials for both; the admin app
 * has no S3 access at all. So the admin route authenticates the admin, audits
 * the action, and proxies here — the same server-to-server pattern as the
 * global-prompt proxy (`WEB_APP_INTERNAL_URL` + `SERVICE_API_SECRET`).
 */
export type WebTakedownResult =
  | { ok: true; status: number; body: TakedownResponse }
  /** `ran`: false when it certainly did not; unknown when no answer came, as it does not stop with the wait for it. */
  | { ok: false; ran: false | 'unknown'; status: number; error: string };

const TAKEDOWN_PATH = '/api/internal/content-safety/takedown';
/**
 * A takedown lists and deletes across two buckets and may run a message search
 * with a 120-second statement timeout; this must be longer than that, or a slow
 * search would surface here as a timeout. Preserving a file of tens of
 * gigabytes takes longer still: the web app goes on with it, and the case shows
 * how it ended.
 */
const TIMEOUT_MS = 180_000;

export async function callWebTakedown(request: TakedownRequest, adminUserId: string): Promise<WebTakedownResult> {
  const webUrl = process.env.WEB_APP_INTERNAL_URL ?? process.env.NEXT_PUBLIC_WEB_APP_URL;
  const serviceSecret = process.env.SERVICE_API_SECRET;

  if (!webUrl || !serviceSecret) {
    loggers.security.warn('Content takedown proxy not configured: WEB_APP_INTERNAL_URL or SERVICE_API_SECRET missing');
    return {
      ok: false,
      ran: false,
      status: 503,
      error: 'Content takedown is not configured on this host. Set WEB_APP_INTERNAL_URL and SERVICE_API_SECRET.',
    };
  }

  let upstream: Response;
  try {
    upstream = await fetch(new URL(TAKEDOWN_PATH, webUrl).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-service-secret': serviceSecret,
        'x-service-user-id': adminUserId,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    loggers.security.error('Content takedown proxy error', error instanceof Error ? error : undefined, { action: request.action });
    if (error instanceof Error && error.name === 'TimeoutError') {
      return {
        ok: false,
        ran: 'unknown',
        status: 504,
        error: `This is taking longer than three minutes. It goes on without this page. ${
          // Restoring a user's sites opens no case, and the admin page offers Unsuspend only for a suspended user.
          request.action === 'restore_user_sites'
            ? 'If the sites are not back in an hour, suspend the user and then unsuspend them again.'
            : 'Follow it in the case list, and resume the case if it is still open in an hour.'
        }`,
      };
    }
    return { ok: false, ran: 'unknown', status: 502, error: 'Failed to reach the web app. The takedown may not have run; check the case list before retrying.' };
  }

  const body = (await upstream.json().catch(() => null)) as (TakedownResponse & { error?: string }) | null;
  if (!upstream.ok || !body) {
    return { ok: false, ran: upstream.status >= 400 && upstream.status < 500 ? false : 'unknown', status: upstream.ok ? 502 : upstream.status, error: body?.error ?? `Web app answered ${upstream.status}` };
  }
  return { ok: true, status: upstream.status, body };
}
