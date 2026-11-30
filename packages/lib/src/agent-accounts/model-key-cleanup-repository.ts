/**
 * `model_key_cleanup_refs` (ADR 0009): a reference to a model key's vault material from before the plane's first
 * write until that write is known. Web records and clears it around a save (`account-authority-executor.ts`); the
 * plane's abandoned-model-key sweep reads what is left and clears each ref once it has erased the material. It has no
 * foreign key, so it outlives the account row and its owner.
 */
import type { db as defaultDb } from '@pagespace/db/db';
import { and, asc, eq, gt, lt, or } from '@pagespace/db/operators';
import { modelKeyCleanupRefs } from '@pagespace/db/schema/model-key-history';

export type ModelKeyCleanupRef = {
  readonly accountId: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly createdAt: Date;
};

export type ModelKeyCleanupRepository = {
  /** Before the plane's first write: whatever reaches the vault can be found from here, whatever happens next. */
  readonly record: (ref: { readonly accountId: string; readonly tenantId: string; readonly kind: string }) => Promise<void>;
  /** The write is known (committed, refused) or its material is erased. */
  readonly clear: (accountId: string) => Promise<void>;
  /** Refs recorded before `createdBefore`, oldest first and after the `after` ref (a page cursor). */
  readonly listDue: (input: {
    readonly createdBefore: number;
    readonly after: { readonly createdAt: Date; readonly accountId: string } | null;
    readonly limit: number;
  }) => Promise<readonly ModelKeyCleanupRef[]>;
};

type CleanupDatabase = Pick<typeof defaultDb, 'insert' | 'delete' | 'select'>;

export function createModelKeyCleanupRepository({ db }: { readonly db: CleanupDatabase }): ModelKeyCleanupRepository {
  return {
    async record({ accountId, tenantId, kind }) {
      await db.insert(modelKeyCleanupRefs).values({ accountId, tenantId, kind }).onConflictDoNothing();
    },

    async clear(accountId) {
      await db.delete(modelKeyCleanupRefs).where(eq(modelKeyCleanupRefs.accountId, accountId));
    },

    async listDue({ createdBefore, after, limit }) {
      const pastCursor =
        after === null
          ? undefined
          : or(gt(modelKeyCleanupRefs.createdAt, after.createdAt), and(eq(modelKeyCleanupRefs.createdAt, after.createdAt), gt(modelKeyCleanupRefs.accountId, after.accountId)));
      return db
        .select()
        .from(modelKeyCleanupRefs)
        .where(and(lt(modelKeyCleanupRefs.createdAt, new Date(createdBefore)), pastCursor))
        .orderBy(asc(modelKeyCleanupRefs.createdAt), asc(modelKeyCleanupRefs.accountId))
        .limit(limit);
    },
  };
}
