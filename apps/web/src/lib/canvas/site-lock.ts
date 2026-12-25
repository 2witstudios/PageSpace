import 'server-only';

import { withBlockingAdvisoryLock } from '@pagespace/db/advisory-lock';
import { getAdvisoryLockPool } from '@pagespace/db/db';
import { PublishError } from './publish-error';

/** How long a publish, an unpublish or an address change waits for another one of the same drive. */
const WAIT_MS = 30_000;

/**
 * Runs `fn` while nothing else writes the drive's published pages: publishing, unpublishing and changing the site's
 * address each take their turn. Not re-entrant: `fn` must not call another function that takes it.
 *
 * `fn` gets a signal that aborts if the lock is lost; check it (`throwIfLockLost`) before a write that must not
 * overlap another's.
 */
export async function withSiteLock<T>(driveId: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const locked = await withBlockingAdvisoryLock(getAdvisoryLockPool(), `published-site:${driveId}`, fn, { timeoutMs: WAIT_MS });
  if (locked.outcome === 'lock_busy') throw new PublishError('This site is being updated. Try again in a moment.', 409);
  if (locked.outcome === 'connection_error') throw locked.error;
  return locked.result;
}
