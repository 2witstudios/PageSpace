/**
 * The feature-flag repository's reads and writes, over a fake database. Pinned: a flag decides from its default and
 * the person's override (on-prem forces BYOK off), the listing names every known flag even when it has no row, and
 * removing an override reports whether one existed.
 */
import { describe, expect, it, vi } from 'vitest';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { createFeatureFlagRepository, type FeatureFlagDatabase } from '../feature-flag-repository';

type Rows = { flags?: unknown[]; overrides?: unknown[]; removed?: unknown[] };

/** A query builder that resolves to the flag rows or the override rows, by the table it was asked for. */
function fakeDb(rows: Rows) {
  const writes: Array<{ kind: string; values?: unknown; set?: unknown }> = [];
  const resolveFor = (table: unknown) => (table === featureFlagUserOverrides ? rows.overrides ?? [] : rows.flags ?? []);
  const select = vi.fn(() => ({
    from: (table: unknown) => {
      const result = resolveFor(table);
      const chain = Object.assign(Promise.resolve(result), {
        where: () => Object.assign(Promise.resolve(result), { limit: async () => result }),
      });
      return chain;
    },
  }));
  const insert = vi.fn(() => ({
    values: (values: unknown) => ({
      onConflictDoUpdate: async ({ set }: { set: unknown }) => void writes.push({ kind: 'upsert', values, set }),
    }),
  }));
  const del = vi.fn(() => ({ where: () => ({ returning: async () => rows.removed ?? [] }) }));
  return { db: { select, insert, delete: del } as unknown as FeatureFlagDatabase, writes };
}

describe('createFeatureFlagRepository', () => {
  it('given a default off and the person turned on, should be on for them; on-prem, BYOK is off whatever is set', async () => {
    const { db } = fakeDb({ flags: [{ enabledByDefault: false }], overrides: [{ enabled: true }] });
    const cloud = await createFeatureFlagRepository({ db, deploymentMode: () => 'cloud' }).isEnabled({ flag: 'byok_model_key', userId: 'u1' });
    const onprem = await createFeatureFlagRepository({ db, deploymentMode: () => 'onprem' }).isEnabled({ flag: 'byok_model_key', userId: 'u1' });
    expect([cloud, onprem]).toEqual([true, false]);
  });

  it('given no rows at all, should be off', async () => {
    const { db } = fakeDb({});
    expect(await createFeatureFlagRepository({ db, deploymentMode: () => 'cloud' }).isEnabled({ flag: 'byok_model_key', userId: 'u1' })).toBe(false);
  });

  it('given a flag with no row, should still list it, off, with no overrides', async () => {
    const { db } = fakeDb({ flags: [], overrides: [] });
    const listed = await createFeatureFlagRepository({ db }).list();
    expect(listed.find((flag) => flag.key === 'byok_model_key')).toEqual({ key: 'byok_model_key', enabledByDefault: false, updatedAt: null, userOverrideCount: 0 });
  });

  it('given a flag that is on while unset, should list it as on until an admin turns it off', async () => {
    const listed = async (flags: unknown[]) => (await createFeatureFlagRepository({ db: fakeDb({ flags }).db }).list()).find((flag) => flag.key === 'assistant_page_chats')?.enabledByDefault;
    expect([await listed([]), await listed([{ key: 'assistant_page_chats', enabledByDefault: false }])]).toEqual([true, false]);
  });

  it('should upsert a default and an override, naming the admin who changed it', async () => {
    const { db, writes } = fakeDb({});
    const repository = createFeatureFlagRepository({ db });
    await repository.setDefault({ flag: 'byok_model_key', enabled: true, adminUserId: 'admin-1' });
    await repository.setOverride({ flag: 'byok_model_key', userId: 'u1', enabled: false, adminUserId: 'admin-1' });
    expect(writes.map((write) => ({ kind: write.kind, by: (write.set as { updatedBy: string }).updatedBy }))).toEqual([
      { kind: 'upsert', by: 'admin-1' },
      { kind: 'upsert', by: 'admin-1' },
    ]);
  });

  it('given an override to remove, should report whether one existed', async () => {
    const existed = await createFeatureFlagRepository({ db: fakeDb({ removed: [{ userId: 'u1' }] }).db }).removeOverride({ flag: 'byok_model_key', userId: 'u1' });
    const absent = await createFeatureFlagRepository({ db: fakeDb({ removed: [] }).db }).removeOverride({ flag: 'byok_model_key', userId: 'u1' });
    expect([existed, absent]).toEqual([true, false]);
  });
});
