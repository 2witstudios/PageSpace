/**
 * Everyone has a Home environment, whatever their plan: the record, with no machine, against real Postgres.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { loggers } from '../../../logging/logger-config';
import { provisionHomeDriveIfNeeded } from '../../../onboarding/home-drive';
import { ensureHomeEnvOfUser } from '../home-env';

const userIds: string[] = [];

beforeAll(async () => {
  try {
    await db.select().from(users).limit(1);
  } catch (error) {
    requireDb('home-env.integration.test.ts', error);
  }
});

afterAll(async () => {
  if (userIds.length === 0) return;
  await deleteDrives(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds));
});

async function person(subscriptionTier: 'free' | 'pro') {
  const user = await factories.createUser({ subscriptionTier });
  userIds.push(user.id);
  return user;
}

const envsOf = (ownerId: string) =>
  db
    .select({
      id: driveEnvs.id, name: driveEnvs.name, isHome: driveEnvs.isHome, substrate: driveEnvs.substrate,
      kind: drives.kind, costOwnerId: driveEnvs.costOwnerId, sandboxId: driveEnvs.sandboxId,
    })
    .from(driveEnvs)
    .innerJoin(drives, eq(drives.id, driveEnvs.driveId))
    .where(eq(drives.ownerId, ownerId));

const homeWithNoMachine = (ownerId: string) => ({
  id: expect.any(String), name: 'Home', isHome: true, substrate: 'sprite', kind: 'HOME', costOwnerId: ownerId, sandboxId: null,
});

describe('the Home environment (Postgres)', { timeout: 20_000 }, () => {
  it.each(['free', 'pro'] as const)('given a new %s account, should come with it, and no machine', async (tier) => {
    const user = await person(tier);

    expect((await provisionHomeDriveIfNeeded(user.id)).created).toBe(true);

    expect(await envsOf(user.id)).toEqual([homeWithNoMachine(user.id)]);
  });

  it.each(['free', 'pro'] as const)('given an account whose Home drive predates it, now on %s, should give it one at sign-in, once', async (tier) => {
    const user = await person(tier);
    await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    expect(await envsOf(user.id)).toEqual([]);

    await provisionHomeDriveIfNeeded(user.id);
    const first = await envsOf(user.id);
    expect(first).toEqual([homeWithNoMachine(user.id)]);

    await provisionHomeDriveIfNeeded(user.id);
    expect(await envsOf(user.id)).toEqual(first);
  });

  it('given two calls at once, should make one', async () => {
    const user = await person('free');
    await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });

    await Promise.all([ensureHomeEnvOfUser(user.id), ensureHomeEnvOfUser(user.id)]);

    expect(await envsOf(user.id)).toHaveLength(1);
  });

  it('given no Home drive, should write nothing, not even in a drive of theirs', async () => {
    const user = await person('free');
    await factories.createDrive(user.id);

    await ensureHomeEnvOfUser(user.id);

    expect(await envsOf(user.id)).toEqual([]);
  });

  it('given a database that fails, should log it and let sign-in go on', async () => {
    const user = await person('free');
    await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    const failure = new Error('no connection');
    const select = vi.spyOn(db, 'select').mockImplementationOnce(() => { throw failure; });
    const logged = vi.spyOn(loggers.api, 'error').mockImplementation(() => undefined);
    try {
      await expect(ensureHomeEnvOfUser(user.id)).resolves.toBeUndefined();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('Home environment'), failure, { userId: user.id });
    } finally {
      select.mockRestore();
      logged.mockRestore();
    }
  });
});
