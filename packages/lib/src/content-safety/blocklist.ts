/**
 * Blocklist reads — the thin I/O edge over `content_blocks`.
 *
 * One primary-key lookup per call, no cache: a block must take effect on the
 * very next upload, on every replica.
 *
 * A failed lookup throws. Callers must let it propagate (the upload fails)
 * rather than treat "couldn't check" as "not blocked".
 */

import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { contentBlocks } from '@pagespace/db/schema/content-safety';
import { normalizeContentHashes } from './policy';

/** The caller's transaction, for one that must not wait for a second connection. */
type Reader = Pick<typeof db, 'select'>;

/** The subset of `hashes` that is blocked, in canonical (lowercase) form. */
export async function findBlockedHashes(hashes: readonly string[], reader: Reader = db): Promise<Set<string>> {
  const candidates = normalizeContentHashes(hashes);
  if (candidates.length === 0) return new Set();

  const rows = await reader
    .select({ contentHash: contentBlocks.contentHash })
    .from(contentBlocks)
    .where(inArray(contentBlocks.contentHash, candidates));

  return new Set(rows.map((row) => row.contentHash));
}

export async function isHashBlocked(hash: string, reader?: Reader): Promise<boolean> {
  const blocked = await findBlockedHashes([hash], reader);
  return blocked.size > 0;
}

/** The case that blocked a hash, when there is one. Null when the hash is not blocked or the block has no case. */
export async function findBlockCaseId(hash: string): Promise<string | null> {
  const [candidate] = normalizeContentHashes([hash]);
  if (!candidate) return null;
  const rows = await db
    .select({ caseId: contentBlocks.caseId })
    .from(contentBlocks)
    .where(inArray(contentBlocks.contentHash, [candidate]))
    .limit(1);
  return rows[0]?.caseId ?? null;
}
