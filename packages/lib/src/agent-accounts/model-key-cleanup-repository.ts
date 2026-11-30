/**
 * `model_key_cleanup_refs` (ADR 0009): a reference to a model key's vault material from before the plane's first
 * write until that write is known. Web records and clears it around a save (`account-authority-executor.ts`); the
 * plane's abandoned-model-key sweep reads what is left and clears each ref once it has erased the material. It has no
 * foreign key, so it outlives the account row and its owner.
 */
import type { db as defaultDb } from '@pagespace/db/db';
import { and, asc, eq, gt, isNull, lt, or, sql } from '@pagespace/db/operators';
import { modelKeyCleanupRefs } from '@pagespace/db/schema/model-key-history';

export type ModelKeyCleanupRef = {
  readonly accountId: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly recordedAt: Date;
  readonly fencedAt: Date | null;
};

export type ModelKeyCleanupRepository = {
  /**
   * The last step before the plane's first write is sent: whatever reaches the vault can be found from here, whatever
   * happens next. A repeat refreshes `recordedAt`, so the sweep's grace period counts from the latest write sent.
   */
  readonly record: (ref: { readonly accountId: string; readonly tenantId: string; readonly kind: string }) => Promise<void>;
  /** The write is known (committed, refused) or its material is erased. */
  readonly clear: (accountId: string) => Promise<void>;
  /** The sweep is about to delete this account's material: from now on the plane refuses its first write. Idempotent. */
  readonly fence: (accountId: string) => Promise<void>;
  /** Whether a first write for this account may still land: its ref exists and is not fenced (the plane, under its writer lock). */
  readonly admitsWrite: (accountId: string) => Promise<boolean>;
  /** Refs last recorded before `recordedBefore`, oldest first and after the `after` ref (a page cursor). */
  readonly listDue: (input: {
    readonly recordedBefore: number;
    readonly after: { readonly recordedAt: Date; readonly accountId: string } | null;
    readonly limit: number;
  }) => Promise<readonly ModelKeyCleanupRef[]>;
};

type CleanupDatabase = Pick<typeof defaultDb, 'insert' | 'delete' | 'select' | 'update'>;

export function createModelKeyCleanupRepository({ db }: { readonly db: CleanupDatabase }): ModelKeyCleanupRepository {
  return {
    async record({ accountId, tenantId, kind }) {
      await db
        .insert(modelKeyCleanupRefs)
        .values({ accountId, tenantId, kind })
        .onConflictDoUpdate({ target: modelKeyCleanupRefs.accountId, set: { recordedAt: sql`now()` } });
    },

    async clear(accountId) {
      await db.delete(modelKeyCleanupRefs).where(eq(modelKeyCleanupRefs.accountId, accountId));
    },

    async fence(accountId) {
      await db
        .update(modelKeyCleanupRefs)
        .set({ fencedAt: sql`coalesce(${modelKeyCleanupRefs.fencedAt}, now())` })
        .where(eq(modelKeyCleanupRefs.accountId, accountId));
    },

    async admitsWrite(accountId) {
      const [open] = await db
        .select({ accountId: modelKeyCleanupRefs.accountId })
        .from(modelKeyCleanupRefs)
        .where(and(eq(modelKeyCleanupRefs.accountId, accountId), isNull(modelKeyCleanupRefs.fencedAt)))
        .limit(1);
      return open !== undefined;
    },

    async listDue({ recordedBefore, after, limit }) {
      const pastCursor =
        after === null
          ? undefined
          : or(gt(modelKeyCleanupRefs.recordedAt, after.recordedAt), and(eq(modelKeyCleanupRefs.recordedAt, after.recordedAt), gt(modelKeyCleanupRefs.accountId, after.accountId)));
      return db
        .select()
        .from(modelKeyCleanupRefs)
        .where(and(lt(modelKeyCleanupRefs.recordedAt, new Date(recordedBefore)), pastCursor))
        .orderBy(asc(modelKeyCleanupRefs.recordedAt), asc(modelKeyCleanupRefs.accountId))
        .limit(limit);
    },
  };
}
