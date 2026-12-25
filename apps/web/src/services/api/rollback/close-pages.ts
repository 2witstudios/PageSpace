import { getUsersWhoCanViewPage } from '@pagespace/lib/permissions/permissions';
import { kickForPagePermissionRevocation, type PageRevocationReason } from '@pagespace/lib/permissions/revocation-kick';
import { broadcastPageTreeChanged } from '@/lib/websocket';

/** Pages asked about at once: a drive with thousands of them leaves the database pool to other requests. */
const PAGES_AT_ONCE = 8;
/** People asked to leave one page at once: one request each per room. */
const PEOPLE_AT_ONCE = 20;

/**
 * Ask `candidates` to leave each page they cannot view, then to reload the drive's page tree, once each. The trash is not
 * asked about: that is not a loss of access.
 */
export async function closePages(pageIds: readonly string[], driveId: string, candidates: string[], reason: PageRevocationReason): Promise<void> {
  if (candidates.length === 0) return;
  const lostSomething = new Set<string>();
  const waiting = [...pageIds];
  const closeNext = async (): Promise<void> => {
    for (let pageId = waiting.pop(); pageId !== undefined; pageId = waiting.pop()) {
      const page = pageId;
      const viewers = await getUsersWhoCanViewPage(page, candidates, { trashedToo: true });
      const lost = candidates.filter((userId) => !viewers.has(userId));
      for (const userId of lost) lostSomething.add(userId);
      for (let i = 0; i < lost.length; i += PEOPLE_AT_ONCE) {
        await Promise.all(lost.slice(i, i + PEOPLE_AT_ONCE).map((userId) => kickForPagePermissionRevocation({ userId, pageId: page, reason })));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAGES_AT_ONCE, waiting.length) }, closeNext));
  await broadcastPageTreeChanged(driveId, [...lostSomething]);
}
