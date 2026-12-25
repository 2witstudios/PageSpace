import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { kickManyForPagePermissionRevocation, type PageRevocationReason } from '@pagespace/lib/permissions/revocation-kick';
import { broadcastPageTreeChanged } from '@/lib/websocket';
import { THIRD_OF_POOL } from '../rollback-slots';

/**
 * Pages worked on at once in this process, by all calls together. A page runs one query at a time, so this is also the most
 * database connections that closing pages can hold. Not the slots of the rollbacks: a rollback may hold one while it waits
 * for its pages.
 */
export const PAGES_AT_ONCE = THIRD_OF_POOL;
let running = 0;
/** In order of arrival. */
const waiting: (() => void)[] = [];

async function withPageSlot(work: () => Promise<void>): Promise<void> {
  if (running < PAGES_AT_ONCE) running += 1;
  else await new Promise<void>((start) => waiting.push(start));
  try {
    await work();
  } finally {
    // The next in line takes over this slot
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/**
 * Ask `candidates` to leave each page they cannot view, then to reload the drive's page tree, once each. The trash is not
 * asked about: that is not a loss of access.
 */
export async function closePages(pageIds: readonly string[], driveId: string, candidates: string[], reason: PageRevocationReason): Promise<void> {
  if (candidates.length === 0) return;
  const lostSomething = new Set<string>();
  const left = [...pageIds];
  const closePage = async (pageId: string): Promise<void> => {
    const viewers = await getUsersWhoCanViewPage(pageId, candidates, { trashedToo: true });
    const lost = candidates.filter((userId) => !viewers.has(userId));
    for (const userId of lost) lostSomething.add(userId);
    await kickManyForPagePermissionRevocation({ userIds: lost, pageId, reason });
  };
  // A call waits with a few pages at a time, so that a small one gets its turn beside a large one
  const closeNext = async (): Promise<void> => {
    for (let pageId = left.pop(); pageId !== undefined; pageId = left.pop()) {
      const page = pageId;
      await withPageSlot(() => closePage(page));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAGES_AT_ONCE, left.length) }, closeNext));
  await broadcastPageTreeChanged(driveId, [...lostSomething]);
}
