/**
 * The day a page grant ends. From then on it gives nothing, so whoever gives the page again gives it as if for the first
 * time: the ended row is dropped just before the write, and nothing it said is carried over. A grant that still runs
 * keeps its day unless the write names another.
 */
import { db } from '@pagespace/db/db';
import { and, eq, gt, isNull, lte, or } from '@pagespace/db/operators';
import { pagePermissions } from '@pagespace/db/schema/members';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Whether a grant with this end date has ended. */
export const grantHasEnded = (expiresAt: Date | null): boolean => expiresAt !== null && expiresAt <= new Date();

/** The grant rows that still run. */
export const grantRuns = () => or(isNull(pagePermissions.expiresAt), gt(pagePermissions.expiresAt, new Date()));

/** Drop this person's grant on this page if it has ended, in the transaction that is about to write a new one. */
export async function dropEndedGrant(tx: Tx, pageId: string, userId: string): Promise<void> {
  await tx.delete(pagePermissions)
    .where(and(eq(pagePermissions.pageId, pageId), eq(pagePermissions.userId, userId), lte(pagePermissions.expiresAt, new Date())));
}
