/**
 * `drive_envs` store — REAL Postgres.
 *
 * The unit suite drives the env services against an in-memory fake, which is
 * the right tool for the lifecycle orderings and proves NOTHING about the two
 * things this PR's correctness actually rests on:
 *
 *  1. **The delete guard's row lock.** `deleteIfUnoccupied` claims that taking
 *     `SELECT ... FOR UPDATE` on the env row makes the live-session count
 *     atomic with the delete, because binding a session needs `FOR KEY SHARE`
 *     on that same row for its FK and the two conflict. That is a claim about
 *     Postgres lock semantics. A fake cannot agree or disagree with it; only
 *     two real connections racing can.
 *  2. **The create ceiling's advisory lock.** Same shape: the per-payer
 *     `pg_advisory_xact_lock` is what stops two differently-named creates from
 *     both landing past the ceiling, and it either serializes them in Postgres
 *     or it does not.
 *
 * Both are the P1 findings from review, so both are pinned here against a real
 * database rather than against a model of one.
 *
 * Also covers the SQL the fake silently gets right where JS and SQL differ: the
 * `IS NULL` compare-and-swap semantics, and the AFTER DELETE reclaim trigger's
 * WHEN clause.
 *
 * Runs in CI (the Unit Tests job provides Postgres). Locally:
 *     DATABASE_URL=... bun run --filter '@pagespace/lib' test -- src/services/drive-envs/__tests__/drive-envs-store.integration.test.ts
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { machineSpriteReclaims } from '@pagespace/db/schema/machine-sprite-reclaims';
import { createDbDriveEnvStore, DesktopPairingUnavailable } from '../drive-envs-store';
import { DESKTOP_PAIRING_KIND } from '../../../env-bridge/desktop-pairing';
import { authHandoffTokens } from '@pagespace/db/schema/auth-handoff-tokens';
import { issueLocalEnvChallenge } from '../drive-envs';

/**
 * A SECOND, INDEPENDENT CONNECTION — the only way to observe a lock.
 *
 * `db` is one pooled client here, and a test that used it for both sides of a
 * lock would either deadlock against itself or prove nothing. `pg` is not
 * hoisted for this package, so it is resolved through `@pagespace/db`'s own
 * module context — the same physical driver the db package uses.
 */
import { createRequire } from 'node:module';
const requireFromTest = createRequire(import.meta.url);
const requireFromDb = createRequire(requireFromTest.resolve('@pagespace/db/db'));
const { Pool } = requireFromDb('pg') as unknown as {
  Pool: new (config: Record<string, unknown>) => {
    connect(): Promise<{
      query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
      release(): void;
    }>;
    end(): Promise<void>;
  };
};
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });

const payerId = createId();
const otherPayerId = createId();
const driveId = createId();
const secondDriveId = createId();
const otherDriveId = createId();
/** Every sandbox name this file lets reach the DB — the reclaim outbox is FK-less, so teardown must sweep it by name. */
const sandboxIds = new Set<string>();

let store: Awaited<ReturnType<typeof createDbDriveEnvStore>>;

async function seedEnv(
  over: Partial<{
    driveId: string;
    name: string;
    sandboxId: string;
    spriteInstanceId: string | null;
    spriteTornDownAt: Date;
    isHome: boolean;
  }> = {},
): Promise<string> {
  const id = createId();
  if (over.sandboxId) sandboxIds.add(over.sandboxId);
  await db.insert(driveEnvs).values({
    id,
    driveId: over.driveId ?? driveId,
    name: over.name ?? `env-${id.slice(0, 8)}`,
    createdBy: payerId,
    sandboxId: over.sandboxId ?? null,
    spriteInstanceId: over.spriteInstanceId ?? null,
    spriteTornDownAt: over.spriteTornDownAt ?? null,
    isHome: over.isHome ?? false,
    updatedAt: new Date(),
  });
  return id;
}

/** A live (not-ended) session bound to an env — what the delete guard counts. */
async function seedSessionInEnv(envId: string, endedAt: Date | null = null): Promise<string> {
  const id = createId();
  await db.insert(agentWorkspaces).values({
    id,
    driveId,
    ownerId: payerId,
    envId,
    endedAt,
    updatedAt: new Date(),
  });
  return id;
}

beforeAll(async () => {
  store = await createDbDriveEnvStore();
  await db.insert(users).values([
    { id: payerId, email: `env-payer-${payerId}@test.local`, name: 'Env Payer', updatedAt: new Date() },
    { id: otherPayerId, email: `env-other-${otherPayerId}@test.local`, name: 'Other Payer', updatedAt: new Date() },
  ]).onConflictDoNothing();
  await db.insert(drives).values([
    { id: driveId, name: 'Env Drive', slug: `env-drive-${driveId}`, ownerId: payerId, updatedAt: new Date() },
    { id: secondDriveId, name: 'Env Drive 2', slug: `env-drive2-${secondDriveId}`, ownerId: payerId, updatedAt: new Date() },
    { id: otherDriveId, name: 'Other Drive', slug: `other-drive-${otherDriveId}`, ownerId: otherPayerId, updatedAt: new Date() },
  ]).onConflictDoNothing();
});

beforeEach(async () => {
  await db.delete(agentWorkspaces).where(eq(agentWorkspaces.ownerId, payerId));
  for (const drive of [driveId, secondDriveId, otherDriveId]) {
    await db.delete(driveEnvs).where(eq(driveEnvs.driveId, drive));
  }
  if (sandboxIds.size > 0) {
    await db.delete(machineSpriteReclaims).where(inArray(machineSpriteReclaims.sandboxId, [...sandboxIds]));
  }
});

afterAll(async () => {
  await db.delete(agentWorkspaces).where(eq(agentWorkspaces.ownerId, payerId));
  for (const drive of [driveId, secondDriveId, otherDriveId]) {
    await db.delete(driveEnvs).where(eq(driveEnvs.driveId, drive));
  }
  if (sandboxIds.size > 0) {
    await db.delete(machineSpriteReclaims).where(inArray(machineSpriteReclaims.sandboxId, [...sandboxIds]));
  }
  await deleteDrives(inArray(drives.id, [driveId, secondDriveId, otherDriveId]));
  await db.delete(users).where(inArray(users.id, [payerId, otherPayerId]));
  await pool.end();
});

describe('deleteIfUnoccupied — the live-session guard, for real', () => {
  it('given a live session, should refuse and leave the row', async () => {
    const envId = await seedEnv();
    await seedSessionInEnv(envId);

    const result = await store.deleteIfUnoccupied({ envId, force: false });

    expect(result).toEqual({ ok: false, reason: 'live_sessions', liveSessionCount: 1 });
    const [row] = await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
    expect(row).toBeDefined();
  });

  it('given only ENDED sessions, should delete — and the cascade takes them with it', async () => {
    const envId = await seedEnv();
    const endedId = await seedSessionInEnv(envId, new Date());

    const result = await store.deleteIfUnoccupied({ envId, force: false });

    expect(result).toEqual({ ok: true });
    const sessions = await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.id, endedId));
    expect(sessions).toHaveLength(0);
  });

  it('given force, should delete AND cascade the live sessions away', async () => {
    const envId = await seedEnv();
    const liveId = await seedSessionInEnv(envId);

    expect(await store.deleteIfUnoccupied({ envId, force: true })).toEqual({ ok: true });

    const sessions = await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.id, liveId));
    expect(sessions).toHaveLength(0);
  });

  it('should BLOCK on an in-flight session insert, then SEE it — the store\'s own row lock closing the TOCTOU window', async () => {
    // THE P1, driven through the store rather than around it. The claim is a
    // Postgres lock-semantics claim: `deleteIfUnoccupied`'s `FOR UPDATE` on the
    // env row conflicts with the `FOR KEY SHARE` an `agent_workspaces` insert
    // must take on that same row for its FK.
    //
    // Without that lock the store would not block, would count zero (the
    // insert is uncommitted and therefore invisible), and would DELETE the row
    // — cascading away a session that commits a moment later. This test fails
    // exactly that way if `.for('update')` is dropped, which is what makes it a
    // test of the fix and not of Postgres.
    const envId = await seedEnv();
    const spawnId = createId();

    const spawner = await pool.connect();
    try {
      // A session binds to this env, and HOLDS the transaction open.
      await spawner.query('BEGIN');
      await spawner.query(
        // `now() at time zone 'utc'`, not bare `now()`: these timestamp columns
        // store UTC wall-clock, while `now()` is a timestamptz resolved through
        // the session's TZ — so a non-UTC connection writes local time into a
        // column everything else reads as UTC. Invisible on UTC CI, wrong
        // anywhere else, and the repo rule exists because that asymmetry has
        // bitten claim/expiry predicates before.
        `INSERT INTO agent_workspaces (id, "driveId", "ownerId", "envId", "updatedAt")
         VALUES ($1,$2,$3,$4,(now() at time zone 'utc'))`,
        [spawnId, driveId, payerId, envId],
      );

      let settled = false;
      const deleting = store.deleteIfUnoccupied({ envId, force: false }).then((result) => {
        settled = true;
        return result;
      });

      // The delete must be WAITING on the row lock, not racing past it.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);

      await spawner.query('COMMIT');

      // Released, and the count now sees the session that committed.
      expect(await deleting).toEqual({ ok: false, reason: 'live_sessions', liveSessionCount: 1 });
      const [row] = await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
      expect(row).toBeDefined();
    } finally {
      spawner.release();
    }
  });

  it('given force, should still take the lock and delete through an in-flight bind', async () => {
    // Forcing skips the COUNT, not the lock — the FK-holding insert is
    // serialized behind the delete either way, and then fails against a row
    // that is gone. A spawn racing the deletion of its own env failing is the
    // correct outcome.
    const envId = await seedEnv();
    const spawnId = createId();
    const spawner = await pool.connect();
    try {
      await spawner.query('BEGIN');
      await spawner.query(
        // `now() at time zone 'utc'`, not bare `now()`: these timestamp columns
        // store UTC wall-clock, while `now()` is a timestamptz resolved through
        // the session's TZ — so a non-UTC connection writes local time into a
        // column everything else reads as UTC. Invisible on UTC CI, wrong
        // anywhere else, and the repo rule exists because that asymmetry has
        // bitten claim/expiry predicates before.
        `INSERT INTO agent_workspaces (id, "driveId", "ownerId", "envId", "updatedAt")
         VALUES ($1,$2,$3,$4,(now() at time zone 'utc'))`,
        [spawnId, driveId, payerId, envId],
      );
      const deleting = store.deleteIfUnoccupied({ envId, force: true });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await spawner.query('COMMIT');
      expect(await deleting).toEqual({ ok: true });
    } finally {
      spawner.release();
    }
    const rows = await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.id, spawnId));
    expect(rows).toHaveLength(0);
  });

  it('given two CONCURRENT deletes, should let exactly one win and tell the other the truth', async () => {
    // The row lock serializes them, so this is deterministic rather than racy:
    // the loser blocks, then re-checks under READ COMMITTED and finds the row
    // gone. Reporting `not_found` rather than a second success is what keeps
    // `spriteTornDown` honest — only one call actually killed anything.
    const envId = await seedEnv();

    const [first, second] = await Promise.all([
      store.deleteIfUnoccupied({ envId, force: false }),
      store.deleteIfUnoccupied({ envId, force: false }),
    ]);

    expect([first, second].filter((r) => r.ok)).toHaveLength(1);
    expect([first, second].filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'not_found' }]);
  });

  it('given the row is gone, should report not_found rather than a phantom success', async () => {
    expect(await store.deleteIfUnoccupied({ envId: createId(), force: false })).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });
});

describe('the AFTER DELETE reclaim trigger', () => {
  it('given a row that still believes it is live, should enqueue its pointer', async () => {
    const sandboxId = `pgs-env-live-${createId()}`;
    const envId = await seedEnv({ sandboxId, spriteInstanceId: 'inst-1' });

    await store.deleteIfUnoccupied({ envId, force: false });

    const [reclaim] = await db
      .select()
      .from(machineSpriteReclaims)
      .where(eq(machineSpriteReclaims.sandboxId, sandboxId))
      .limit(1);
    expect(reclaim?.spriteInstanceId).toBe('inst-1');
  });

  it('given a CONFIRMED torn-down row, should enqueue nothing — no chasing a dead name', async () => {
    const sandboxId = `pgs-env-dead-${createId()}`;
    const envId = await seedEnv({ sandboxId, spriteInstanceId: 'inst-1', spriteTornDownAt: new Date() });

    await store.deleteIfUnoccupied({ envId, force: false });

    const reclaims = await db
      .select()
      .from(machineSpriteReclaims)
      .where(eq(machineSpriteReclaims.sandboxId, sandboxId));
    expect(reclaims).toHaveLength(0);
  });
});

describe('createIfUnderLimit — the ceiling, for real', () => {
  it('given the payer is under the ceiling, should mint', async () => {
    const result = await store.createIfUnderLimit({
      driveId,
      name: 'staging',
      createdBy: payerId,
      now: new Date(),
      payerId,
      maxEnvs: 2,
    });
    expect(result.ok).toBe(true);
  });

  it('given the payer is AT the ceiling, should refuse — counted across every drive they own', async () => {
    // The count is per PAYER, not per drive: envs in a second drive of the same
    // owner consume the same allowance.
    await seedEnv({ driveId, name: 'a' });
    await seedEnv({ driveId: secondDriveId, name: 'b' });

    const result = await store.createIfUnderLimit({
      driveId,
      name: 'c',
      createdBy: payerId,
      now: new Date(),
      payerId,
      maxEnvs: 2,
    });
    expect(result).toEqual({ ok: false, reason: 'limit_reached' });
  });

  it('should not count ANOTHER payer\'s environments', async () => {
    await seedEnv({ driveId: otherDriveId, name: 'theirs' });
    const result = await store.createIfUnderLimit({
      driveId,
      name: 'mine',
      createdBy: payerId,
      now: new Date(),
      payerId,
      maxEnvs: 1,
    });
    expect(result.ok).toBe(true);
  });

  it('should serialize on the PER-PAYER advisory lock — held from outside, the create waits', async () => {
    // THE OTHER P1, pinned deterministically rather than by racing. Holding the
    // exact key `createIfUnderLimit` takes, from an independent connection,
    // must block it: that proves both that the lock is taken at all and that
    // its key is the per-PAYER one. A missing lock does not block (the create
    // returns immediately), and neither does a per-DRIVE key — which is the
    // subtly wrong version, since one payer's two drives would then race past
    // a ceiling defined across both.
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`drive-env-create:${payerId}`]);

      let settled = false;
      const creating = store
        .createIfUnderLimit({ driveId, name: 'dev', createdBy: payerId, now: new Date(), payerId, maxEnvs: 5 })
        .then((result) => {
          settled = true;
          return result;
        });

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);

      await holder.query('COMMIT');
      expect((await creating).ok).toBe(true);
    } finally {
      holder.release();
    }
  });

  it('should NOT contend with another payer\'s create — the lock is per payer, not global', async () => {
    // The other half of the key claim: a global lock would serialize unrelated
    // payers, turning env creation into a deployment-wide bottleneck.
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`drive-env-create:${otherPayerId}`]);

      const result = await store.createIfUnderLimit({
        driveId,
        name: 'dev',
        createdBy: payerId,
        now: new Date(),
        payerId,
        maxEnvs: 5,
      });

      expect(result.ok).toBe(true);
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
  });

  // The six transactions serialise on the payer lock, each holding a pooled
  // connection: well under a second alone, but past vitest's 5s default on a
  // heavily loaded host (IMG-4.2b review). The wait is the guarantee under
  // test, so it gets an explicit budget instead of a smaller fan-out.
  const CONCURRENT_CREATES_TIMEOUT_MS = 30_000;

  it('given MANY concurrent creates at the ceiling, should let exactly the remaining slots through', async () => {
    // The behavioral form of the same guarantee: `(driveId, name)` uniqueness
    // cannot serialize `env-0` against `env-1`, so the ceiling has to come from
    // the lock. Six concurrent creates, two slots left, exactly two winners.
    await seedEnv({ driveId, name: 'existing-a' });
    await seedEnv({ driveId, name: 'existing-b' });

    const attempts = await Promise.all(
      Array.from({ length: 6 }, (_unused, index) =>
        store.createIfUnderLimit({
          driveId,
          name: `race-${index}`,
          createdBy: payerId,
          now: new Date(),
          payerId,
          maxEnvs: 4,
        }),
      ),
    );

    expect(attempts.filter((attempt) => attempt.ok)).toHaveLength(2);
    const rows = await db.select().from(driveEnvs).where(eq(driveEnvs.driveId, driveId));
    expect(rows).toHaveLength(4);
  }, CONCURRENT_CREATES_TIMEOUT_MS);

  it('given a duplicate NAME, should answer name_taken rather than throwing — drizzle wraps the driver error', async () => {
    // The wrapped-`cause` case: `drizzle-orm@0.45.2` rethrows the driver's
    // 23505 inside `DrizzleQueryError`, so a top-level `.code` test would let
    // this escape as a 500 instead of the 409 the route sends.
    await seedEnv({ driveId, name: 'staging' });
    const result = await store.createIfUnderLimit({
      driveId,
      name: 'staging',
      createdBy: payerId,
      now: new Date(),
      payerId,
      maxEnvs: 10,
    });
    expect(result).toEqual({ ok: false, reason: 'name_taken' });
  });
});

describe('rename — the same wrapped-violation path', () => {
  it('given the new name is taken in the drive, should answer name_taken', async () => {
    await seedEnv({ driveId, name: 'prod' });
    const envId = await seedEnv({ driveId, name: 'dev' });

    expect(await store.rename({ envId, name: 'prod', now: new Date() })).toEqual({
      ok: false,
      reason: 'name_taken',
    });
  });

  it('given the same name in ANOTHER drive, should allow it — uniqueness is per drive', async () => {
    await seedEnv({ driveId: secondDriveId, name: 'prod' });
    const envId = await seedEnv({ driveId, name: 'dev' });

    const result = await store.rename({ envId, name: 'prod', now: new Date() });
    expect(result.ok).toBe(true);
  });
});

describe('the Sprite-identity CAS, in SQL', () => {
  it('given the row has no sandbox, should record only against a NULL previous pointer', async () => {
    // `eqOrIsNull`: SQL `=` never matches NULL, so a plain `eq` here would make
    // every first provision silently lose its own CAS.
    const sandboxId = `pgs-env-cas-${createId()}`;
    sandboxIds.add(sandboxId);
    const envId = await seedEnv();

    const recorded = await store.updateSpriteIdentity({
      envId,
      previousSandboxId: null,
      spriteKey: sandboxId,
      sandboxId,
      spriteInstanceId: 'inst-1',
      egressPolicyToken: null,
      stamps: { lastActiveAt: new Date(), teardownRequestedAt: null, spriteTornDownAt: null },
      now: new Date(),
    });

    expect(recorded).toBe(true);
    const [row] = await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
    expect(row.sandboxId).toBe(sandboxId);
  });

  it('given a STALE previous pointer, should refuse — the loser of a concurrent provision', async () => {
    const sandboxId = `pgs-env-held-${createId()}`;
    sandboxIds.add(sandboxId);
    const envId = await seedEnv({ sandboxId, spriteInstanceId: 'inst-1' });

    const recorded = await store.updateSpriteIdentity({
      envId,
      previousSandboxId: null,
      spriteKey: 'other-key',
      sandboxId: `pgs-env-other-${createId()}`,
      spriteInstanceId: 'inst-2',
      egressPolicyToken: null,
      stamps: {},
      now: new Date(),
    });

    expect(recorded).toBe(false);
  });

  it('should CAS the teardown stamp on the INSTANCE, not merely the name', async () => {
    const sandboxId = `pgs-env-teardown-${createId()}`;
    sandboxIds.add(sandboxId);
    const envId = await seedEnv({ sandboxId, spriteInstanceId: 'inst-2' });

    // Stale expectation — a concurrent re-provision moved the instance.
    const stale = await store.stampSpriteTornDown({
      envId,
      sandboxId,
      spriteInstanceId: 'inst-1',
      stamps: { spriteTornDownAt: new Date() },
    });
    expect(stale).toBe(false);

    const current = await store.stampSpriteTornDown({
      envId,
      sandboxId,
      spriteInstanceId: 'inst-2',
      stamps: { spriteTornDownAt: new Date() },
    });
    expect(current).toBe(true);
  });
});

describe('list — the drive-scoped listing, in SQL', () => {
  it('should return ONLY this drive\'s envs — a listing that crossed drives would be a leak', async () => {
    // The fake filters by `driveId` because it was written to; this proves the
    // actual WHERE clause does. Envs are drive-owned and a drive's members see
    // its machines, so a listing that reached into a sibling drive — even one
    // owned by the same payer — would show infrastructure the requester was
    // never authorized for.
    await seedEnv({ driveId, name: 'mine-a' });
    await seedEnv({ driveId, name: 'mine-b' });
    await seedEnv({ driveId: secondDriveId, name: 'same-payer-other-drive' });
    await seedEnv({ driveId: otherDriveId, name: 'other-payer' });

    const rows = await store.list(driveId);

    expect(rows.map((row) => row.name).sort()).toEqual(['mine-a', 'mine-b']);
  });

  it('should order OLDEST first — an env name is an address, so the row must not move under the reader', async () => {
    const older = await seedEnv({ driveId, name: 'first' });
    const newer = await seedEnv({ driveId, name: 'second' });
    // Force a definite ordering rather than relying on insert timing.
    await db.update(driveEnvs).set({ createdAt: new Date('2026-01-01T00:00:00Z') }).where(eq(driveEnvs.id, older));
    await db.update(driveEnvs).set({ createdAt: new Date('2026-06-01T00:00:00Z') }).where(eq(driveEnvs.id, newer));

    const rows = await store.list(driveId);

    expect(rows.map((row) => row.id)).toEqual([older, newer]);
  });

  it('given a drive with no envs, should return empty rather than everything', async () => {
    await seedEnv({ driveId, name: 'somewhere-else' });
    expect(await store.list(otherDriveId)).toEqual([]);
  });
});

describe('countLiveSessionsInEnv / countEnvsOwnedBy', () => {
  it('should count only NOT-ENDED sessions in this env', async () => {
    const envId = await seedEnv();
    const otherEnvId = await seedEnv({ name: 'other' });
    await seedSessionInEnv(envId);
    await seedSessionInEnv(envId, new Date());
    await seedSessionInEnv(otherEnvId);

    expect(await store.countLiveSessionsInEnv(envId)).toBe(1);
  });

  it('should count envs through DRIVE ownership, across every drive the payer owns', async () => {
    await seedEnv({ driveId, name: 'a' });
    await seedEnv({ driveId: secondDriveId, name: 'b' });
    await seedEnv({ driveId: otherDriveId, name: 'theirs' });

    expect(await store.countEnvsOwnedBy(payerId)).toBe(2);
    expect(await store.countEnvsOwnedBy(otherPayerId)).toBe(1);
  });

  it('should NOT count the payer\'s Home env — the ceiling meters envs made on purpose', async () => {
    await seedEnv({ driveId, name: 'Home', isHome: true });
    await seedEnv({ driveId: secondDriveId, name: 'b' });

    expect(await store.countEnvsOwnedBy(payerId)).toBe(1);
  });
});

describe('createIfUnderLimit — Home is outside the ceiling', () => {
  it('given a Home env and one deliberate env at a ceiling of 2, should still mint the second deliberate env, then refuse a third', async () => {
    await seedEnv({ driveId, name: 'Home', isHome: true });
    await seedEnv({ driveId, name: 'first' });

    const second = await store.createIfUnderLimit({ driveId, name: 'second', createdBy: payerId, now: new Date(), payerId, maxEnvs: 2 });
    expect(second.ok).toBe(true);

    const third = await store.createIfUnderLimit({ driveId, name: 'third', createdBy: payerId, now: new Date(), payerId, maxEnvs: 2 });
    expect(third).toEqual({ ok: false, reason: 'limit_reached' });
  });
});

describe('ensureHomeEnv — one Home per drive, for real', () => {
  it('given no Home env, should mint one named "Home", flagged, billed to its creator, with no Sprite', async () => {
    const env = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });

    expect(env).toMatchObject({ driveId, name: 'Home', isHome: true, createdBy: payerId, sandboxId: null });
    const [row] = await db.select().from(driveEnvs).where(eq(driveEnvs.id, env.id)).limit(1);
    expect(row?.costOwnerId).toBe(payerId);
  });

  it('given a Home env already, should return it and mint nothing', async () => {
    const first = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });
    const second = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });

    expect(second.id).toBe(first.id);
    const rows = await db.select().from(driveEnvs).where(eq(driveEnvs.driveId, driveId));
    expect(rows).toHaveLength(1);
  });

  it('given a renamed Home env, should still return it — Home is the flag, not the name', async () => {
    const first = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });
    await store.rename({ envId: first.id, name: 'my-box', now: new Date() });

    const again = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });
    expect(again).toMatchObject({ id: first.id, name: 'my-box', isHome: true });
  });

  it('given an unflagged env already named "Home", should adopt it rather than fail on the name', async () => {
    const mine = await seedEnv({ driveId, name: 'Home' });

    const env = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });

    expect(env).toMatchObject({ id: mine, isHome: true });
    const rows = await db.select().from(driveEnvs).where(eq(driveEnvs.driveId, driveId));
    expect(rows).toHaveLength(1);
  });

  it('given a LOCAL env already named "Home", should not adopt the machine — Home is minted beside it', async () => {
    const machine = createId();
    await db.insert(driveEnvs).values({ id: machine, driveId, name: 'Home', substrate: 'local', createdBy: payerId, updatedAt: new Date() });

    const env = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });

    expect(env.id).not.toBe(machine);
    expect(env).toMatchObject({ name: 'Home sandbox', isHome: true, substrate: 'sprite' });
  });

  it('given a LOCAL "Home" and an env already named "Home sandbox", should mint Home as "Home sandbox 2" instead of throwing on the name', async () => {
    await db.insert(driveEnvs).values({ id: createId(), driveId, name: 'Home', substrate: 'local', createdBy: payerId, updatedAt: new Date() });
    await seedEnv({ driveId, name: 'Home sandbox' });

    const env = await store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() });

    expect(env).toMatchObject({ name: 'Home sandbox 2', isHome: true, substrate: 'sprite' });
  });

  it('given MANY concurrent first uses, should end with exactly one Home env and hand every caller the same one', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => store.ensureHomeEnv({ driveId, createdBy: payerId, now: new Date() })),
    );

    expect(new Set(results.map((env) => env.id)).size).toBe(1);
    const rows = await db.select().from(driveEnvs).where(eq(driveEnvs.driveId, driveId));
    expect(rows).toHaveLength(1);
  });

  it('the partial unique index refuses a second flagged Home in one drive', async () => {
    await seedEnv({ driveId, name: 'Home', isHome: true });
    await expect(seedEnv({ driveId, name: 'Home 2', isHome: true })).rejects.toThrow();
  });
});

describe('the local-env identity slice — compare-and-set predicates, in SQL', () => {
  // The fake models these as map writes; what matters in production is that
  // each write is ONE guarded UPDATE, so two replicas enrolling or redeeming
  // the same machine resolve to exactly one winner.
  const NOW = new Date('2026-09-05T10:00:00.000Z');
  const facts = (enrollmentId: string) => ({ ownerId: payerId, label: 'jono-macstudio', enrollmentId, enrollmentCodeHash: 'hash', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000) });

  async function createLocal(name = 'mac') {
    const enrollmentId = `enr_${createId()}`;
    const created = await store.createIfUnderLimit({ driveId, name, createdBy: payerId, now: NOW, payerId, maxEnvs: 10, local: facts(enrollmentId) });
    if (!created.ok) throw new Error(created.reason);
    return { envId: created.env.id, enrollmentId, created };
  }

  it('given local facts, should mint the env as substrate local AND its sibling in the same step, returning both', async () => {
    const { envId, enrollmentId, created } = await createLocal();
    expect(created.env.substrate).toBe('local');
    expect(created.local).toMatchObject({ envId, driveId, ownerId: payerId, label: 'jono-macstudio', enrollmentId, enrollmentCodeHash: 'hash', enrolledAt: null, machinePublicKey: null });
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.substrate).toBe('local');
  });

  it('given no local facts, should mint a Sprite env with local: null and no sibling', async () => {
    const created = await store.createIfUnderLimit({ driveId, name: 'cloud', createdBy: payerId, now: NOW, payerId, maxEnvs: 10 });
    if (!created.ok) throw new Error(created.reason);
    expect(created.env.substrate).toBe('sprite');
    expect(created.local).toBeNull();
    expect(await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, created.env.id))).toEqual([]);
  });

  it('given a local create that loses the name to a duplicate, should leave NO sibling behind (one transaction)', async () => {
    await seedEnv({ driveId, name: 'taken' });
    const created = await store.createIfUnderLimit({ driveId, name: 'taken', createdBy: payerId, now: NOW, payerId, maxEnvs: 10, local: facts(`enr_${createId()}`) });
    expect(created).toEqual({ ok: false, reason: 'name_taken' });
    const orphans = await db.select({ envId: driveEnvLocal.envId }).from(driveEnvLocal).innerJoin(driveEnvs, eq(driveEnvs.id, driveEnvLocal.envId)).where(eq(driveEnvs.driveId, driveId));
    expect(orphans).toEqual([]);
  });

  it('findLocalByEnrollmentId / listLocalFacts: should join the drive id and scope the listing to the drive', async () => {
    const { envId, enrollmentId } = await createLocal('a');
    await store.createIfUnderLimit({ driveId: otherDriveId, name: 'theirs', createdBy: otherPayerId, now: NOW, payerId: otherPayerId, maxEnvs: 10, local: { ...facts(`enr_${createId()}`), ownerId: otherPayerId } });
    expect((await store.findLocalByEnrollmentId(enrollmentId))?.envId).toBe(envId);
    expect(await store.findLocalByEnrollmentId('enr_nope')).toBeNull();
    expect((await store.listLocalFacts(driveId)).map((r) => r.envId)).toEqual([envId]);
  });

  it('isDriveTrashed: reads the drive\'s trash flag — false for a live drive or an unknown one, true once trashed', async () => {
    expect(await store.isDriveTrashed(driveId)).toBe(false);
    expect(await store.isDriveTrashed(`drive_${createId()}`)).toBe(false);
    await db.update(drives).set({ isTrashed: true }).where(eq(drives.id, driveId));
    try {
      expect(await store.isDriveTrashed(driveId)).toBe(true);
    } finally {
      await db.update(drives).set({ isTrashed: false }).where(eq(drives.id, driveId));
    }
  });

  it('pinMachineKey: should enroll ONCE — the second attempt loses the compare-and-set, and a revoked row cannot be enrolled at all', async () => {
    const { envId } = await createLocal();
    const pin = { envId, machinePublicKey: 'pk', machineKeyFingerprint: 'sha256:fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW };
    expect(await store.pinMachineKey(pin)).toBe(true);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    // LEN-2 (ADR 0010): the pin writes no owner approval data. A row enrolled now carries NULL there, as it always did.
    expect(row).toMatchObject({ machinePublicKey: 'pk', machineKeyFingerprint: 'sha256:fp', serverKeyId: 'k1', ownerCredentials: null, enrollmentCodeHash: null });
    expect(row?.enrolledAt?.getTime()).toBe(NOW.getTime());
    expect(row?.enrollmentCodeUsedAt?.getTime()).toBe(NOW.getTime());
    expect(await store.pinMachineKey({ ...pin, machinePublicKey: 'pk2' })).toBe(false);
    expect((await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId)))[0]?.machinePublicKey).toBe('pk');

    const other = await createLocal('revoked');
    await db.update(driveEnvLocal).set({ revokedAt: NOW }).where(eq(driveEnvLocal.envId, other.envId));
    expect(await store.pinMachineKey({ ...pin, envId: other.envId })).toBe(false);
  });

  it('reissueEnrollmentCode: given a PENDING row, should replace the code hash and expiry, clear any used stamp, and leave the enrollment id alone', async () => {
    const { envId, enrollmentId } = await createLocal();
    const later = new Date(NOW.getTime() + 60_000);
    const exp = new Date(later.getTime() + 600_000);
    expect(await store.reissueEnrollmentCode({ envId, enrollmentCodeHash: 'hash2', enrollmentCodeExpiresAt: exp, now: later })).toBe(true);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row).toMatchObject({ enrollmentId, enrollmentCodeHash: 'hash2', enrollmentCodeUsedAt: null, enrolledAt: null, machinePublicKey: null });
    expect(row?.enrollmentCodeExpiresAt?.getTime()).toBe(exp.getTime());
    expect(row?.updatedAt?.getTime()).toBe(later.getTime());
  });

  it('pinMachineKey: given the code was RE-ISSUED after an enrollment verified the old one, the pin bound to the OLD hash must lose and change nothing; the new hash pins (Codex P1 on #2564)', async () => {
    const { envId } = await createLocal();
    expect(await store.reissueEnrollmentCode({ envId, enrollmentCodeHash: 'hash2', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000), now: NOW })).toBe(true);
    const stale = { envId, machinePublicKey: 'pk-old', machineKeyFingerprint: 'fp-old', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW };
    expect(await store.pinMachineKey(stale)).toBe(false);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row).toMatchObject({ enrolledAt: null, machinePublicKey: null, enrollmentCodeHash: 'hash2', enrollmentCodeUsedAt: null });
    expect(await store.pinMachineKey({ ...stale, machinePublicKey: 'pk-new', enrollmentCodeHash: 'hash2' })).toBe(true);
    expect((await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId)))[0]?.machinePublicKey).toBe('pk-new');
  });

  it('reissueEnrollmentCode: given an ENROLLED row, should lose the compare-and-set and change nothing — a pinned machine is never re-opened to a second key', async () => {
    const { envId } = await createLocal();
    expect(await store.pinMachineKey({ envId, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW })).toBe(true);
    const [before] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(await store.reissueEnrollmentCode({ envId, enrollmentCodeHash: 'hash2', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000), now: new Date(NOW.getTime() + 1) })).toBe(false);
    const [after] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(after).toEqual(before);
  });

  it('reissueEnrollmentCode: given a REVOKED (never enrolled) row, should lose the compare-and-set and change nothing', async () => {
    const { envId } = await createLocal();
    await db.update(driveEnvLocal).set({ revokedAt: NOW }).where(eq(driveEnvLocal.envId, envId));
    const [before] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(await store.reissueEnrollmentCode({ envId, enrollmentCodeHash: 'hash2', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000), now: new Date(NOW.getTime() + 1) })).toBe(false);
    const [after] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(after).toEqual(before);
  });

  it('setChallenge: should refuse before enrollment, then store the nonce, replacing a previous one and clearing its consumption', async () => {
    const { envId } = await createLocal();
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: NOW, now: NOW })).toBe(false);
    await store.pinMachineKey({ envId, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW });
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: NOW, now: NOW })).toBe(true);
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: NOW })).toBe(true);
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: NOW, now: NOW })).toBe(true);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeNonce).toBe('n2');
    expect(row?.challengeUsedAt).toBeNull();
  });

  // C5 (Codex): the "no overwrite of a live challenge" rule IS the CAS
  // predicate, so it is pinned here against the real planner — including on a
  // cluster whose session timezone is not UTC, where a `now()` would drift.
  async function enrolledLocal() {
    const { envId } = await createLocal();
    await store.pinMachineKey({ envId, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW });
    return envId;
  }
  const LIVE = new Date(NOW.getTime() + 60_000);

  it('setChallenge (C5): given a live unconsumed challenge, a second issue should LOSE the compare-and-set and leave nonce, issuedAt and expiry untouched', async () => {
    const envId = await enrolledLocal();
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: LIVE, now: NOW })).toBe(true);
    const later = new Date(NOW.getTime() + 10_000);
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: new Date(later.getTime() + 60_000), now: later })).toBe(false);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeNonce).toBe('n1');
    expect(row?.challengeIssuedAt?.getTime()).toBe(NOW.getTime());
    expect(row?.challengeExpiresAt?.getTime()).toBe(LIVE.getTime());
    expect(row?.challengeUsedAt).toBeNull();
  });

  it('setChallenge (C5): given the outstanding challenge is EXPIRED (expiresAt <= now, boundary inclusive), should replace it', async () => {
    const envId = await enrolledLocal();
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: LIVE, now: NOW })).toBe(true);
    // One ms before expiry: still live.
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: new Date(LIVE.getTime() + 60_000), now: new Date(LIVE.getTime() - 1) })).toBe(false);
    // Exactly at expiry: expired, replaced.
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: new Date(LIVE.getTime() + 60_000), now: LIVE })).toBe(true);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeNonce).toBe('n2');
    expect(row?.challengeIssuedAt?.getTime()).toBe(LIVE.getTime());
  });

  it('setChallenge (C5): given the outstanding challenge was CONSUMED, should replace it and clear the consumption', async () => {
    const envId = await enrolledLocal();
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: LIVE, now: NOW })).toBe(true);
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: NOW })).toBe(true);
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: LIVE, now: NOW })).toBe(true);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeNonce).toBe('n2');
    expect(row?.challengeUsedAt).toBeNull();
  });

  it('setChallenge (C5): given N concurrent issues against a row with no live challenge, exactly ONE should win — the predicate is the CAS, not a read', async () => {
    const envId = await enrolledLocal();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => store.setChallenge({ envId, nonce: `race-${i}`, expiresAt: LIVE, now: NOW })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeNonce).toBe(`race-${results.indexOf(true)}`);
  });

  it('issueLocalEnvChallenge over the REAL store: CAS lost to a concurrent issue that was then consumed ⇒ race, not revoked (Codex P2 on #2537)', async () => {
    const envId = await enrolledLocal();
    const enrollmentId = (await store.findLocalByEnvId(envId))!.enrollmentId;
    const later = new Date(NOW.getTime() + 1_000);
    const raced = {
      ...store,
      // Between the service's read (no live challenge) and its write, another
      // replica issues (real CAS, wins) and its daemon redeems (real CAS).
      // Then OUR real write runs — and loses only if the competitor is still
      // live, so order the competitor's consume AFTER our losing write.
      setChallenge: async (input: Parameters<typeof store.setChallenge>[0]) => {
        expect(await store.setChallenge({ envId, nonce: 'theirs', expiresAt: LIVE, now: NOW })).toBe(true);
        const ours = await store.setChallenge(input);
        expect(ours).toBe(false);
        expect(await store.consumeChallenge({ envId, nonce: 'theirs', now: later })).toBe(true);
        return ours;
      },
    };
    const identity = { random: (n: number) => new Uint8Array(n).fill(7) };
    const result = await issueLocalEnvChallenge({ enrollmentId, deps: { store: raced, now: () => later, identity: identity as never } });
    expect(result).toEqual({ ok: false, reason: 'race' });
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.revokedAt).toBeNull();
    expect(row?.challengeNonce).toBe('theirs');
  });

  it('consumeChallenge: given the enrollment was REVOKED after the challenge was issued, should lose the compare-and-set — revocation wins the race, nothing mints', async () => {
    const { envId } = await createLocal();
    await store.pinMachineKey({ envId, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW });
    await store.setChallenge({ envId, nonce: 'n1', expiresAt: NOW, now: NOW });
    await db.update(driveEnvLocal).set({ revokedAt: NOW }).where(eq(driveEnvLocal.envId, envId));
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: NOW })).toBe(false);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeUsedAt).toBeNull();
    expect(row?.lastSeenAt).toBeNull();
  });

  it('consumeChallenge: should consume exactly the outstanding nonce ONCE, stamping lastSeenAt; a wrong nonce or a replay loses', async () => {
    const { envId } = await createLocal();
    await store.pinMachineKey({ envId, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW });
    await store.setChallenge({ envId, nonce: 'n1', expiresAt: NOW, now: NOW });
    expect(await store.consumeChallenge({ envId, nonce: 'wrong', now: NOW })).toBe(false);
    const later = new Date(NOW.getTime() + 5_000);
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: later })).toBe(true);
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: later })).toBe(false);
    const [row] = await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId));
    expect(row?.challengeUsedAt?.getTime()).toBe(later.getTime());
    expect(row?.lastSeenAt?.getTime()).toBe(later.getTime());
  });
});

describe('the local-env connection slice (t07) — recordHello / recordHeartbeat / revokeLocal, in SQL', () => {
  const NOW = new Date('2026-09-06T10:00:00.000Z');
  const CAPS = { shell: true, pty: false, fs: true, checkpoint: false };
  async function createLocal(enroll: boolean) {
    const enrollmentId = `enr_${createId()}`;
    const created = await store.createIfUnderLimit({
      driveId,
      name: `mac-${enrollmentId.slice(-6)}`,
      createdBy: payerId,
      now: NOW,
      payerId,
      maxEnvs: 10,
      local: { ownerId: payerId, label: 'jono-macstudio', enrollmentId, enrollmentCodeHash: 'hash', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000) },
    });
    if (!created.ok) throw new Error(created.reason);
    if (enroll) await store.pinMachineKey({ envId: created.env.id, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrollmentCodeHash: 'hash', now: NOW });
    return created.env.id;
  }
  const rowOf = async (envId: string) => (await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, envId)))[0];

  it('createIfUnderLimit: the allow-set is DERIVED from the level inside the insert (LEN-7) — never taken from the caller, and never the deny-all column default', async () => {
    const envId = await createLocal(false);
    // No level given ⇒ Ask me, whose allow-set is every operation: asking is the machine's decision, not a refusal to sign.
    expect(await rowOf(envId)).toMatchObject({ accessLevel: 'ask_me', serverPolicy: { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false }, enrollmentCodeHash: 'hash' });
    const chosen = await store.createIfUnderLimit({
      driveId, name: `files-${createId()}`, createdBy: payerId, now: NOW, payerId, maxEnvs: 10,
      local: { ownerId: payerId, label: 'jono-macstudio', enrollmentId: `enr_${createId()}`, enrollmentCodeHash: 'hash', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000), accessLevel: 'files_only' },
    });
    expect(chosen.ok && await rowOf(chosen.env.id)).toMatchObject({ accessLevel: 'files_only', serverPolicy: { ops: ['fs_read', 'fs_write'], checkpoint: false } });
  });

  it('recordHello: given an enrolled, unrevoked machine, should persist capabilities + lastSeenAt (UTC wall-clock, non-UTC session) and answer true', async () => {
    const envId = await createLocal(true);
    const at = new Date(NOW.getTime() + 5_000);
    expect(await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: at })).toBe(true);
    const row = await rowOf(envId);
    expect(row?.capabilities).toEqual(CAPS);
    expect(row?.lastSeenAt?.getTime()).toBe(at.getTime());
  });

  it('recordHello (Codex P2 #7): persists the daemon epoch the machine attested, and a later hello replaces it', async () => {
    const envId = await createLocal(true);
    await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_boot_1', now: NOW });
    expect((await store.findLocalByEnvId(envId))?.daemonEpoch).toBe('ep_boot_1');
    await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_boot_2', now: NOW });
    expect((await store.findLocalByEnvId(envId))?.daemonEpoch).toBe('ep_boot_2');
  });

  it('recordHello: given a machine that never enrolled, should change nothing and answer false', async () => {
    const envId = await createLocal(false);
    expect(await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW })).toBe(false);
    const row = await rowOf(envId);
    expect(row?.capabilities).toBeNull();
    expect(row?.lastSeenAt).toBeNull();
  });

  it('recordHello / recordHeartbeat: given a REVOKED machine, should change nothing and answer false (a revoked hello is not a heartbeat)', async () => {
    const envId = await createLocal(true);
    expect(await store.revokeLocal({ envId, now: NOW })).toBe(true);
    expect(await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW })).toBe(false);
    expect(await store.recordHeartbeat({ envId, now: NOW })).toBe(false);
    const row = await rowOf(envId);
    expect(row?.capabilities).toBeNull();
    expect(row?.lastSeenAt).toBeNull();
  });

  it('recordHello / releaseHolder (M2): stamps the holding web instance; release clears it ONLY while it still names that instance', async () => {
    const envId = await createLocal(true);
    expect((await store.findLocalByEnvId(envId))?.holderInstanceId).toBeNull();
    await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW, holderInstanceId: 'web_a' });
    expect((await store.findLocalByEnvId(envId))?.holderInstanceId).toBe('web_a');
    // The machine reconnected to another instance before the first one noticed its socket closed.
    await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW, holderInstanceId: 'web_b' });
    expect(await store.releaseHolder({ envId, holderInstanceId: 'web_a', now: NOW })).toBe(false);
    expect((await store.findLocalByEnvId(envId))?.holderInstanceId).toBe('web_b');
    expect(await store.releaseHolder({ envId, holderInstanceId: 'web_b', now: NOW })).toBe(true);
    expect((await store.findLocalByEnvId(envId))?.holderInstanceId).toBeNull();
  });

  it('recordHeartbeat: should move lastSeenAt forward and nothing else', async () => {
    const envId = await createLocal(true);
    await store.recordHello({ envId, capabilities: CAPS, daemonEpoch: 'ep_1', now: NOW });
    const later = new Date(NOW.getTime() + 60_000);
    expect(await store.recordHeartbeat({ envId, now: later })).toBe(true);
    const row = await rowOf(envId);
    expect(row?.lastSeenAt?.getTime()).toBe(later.getTime());
    expect(row?.capabilities).toEqual(CAPS);
  });

  describe('access level and per-agent exceptions (LEN-7, LEN-8, LEN-13): owner-only compare-and-set writes on drive_env_local', () => {
    const FULL = { ops: ['fs_read', 'fs_write', 'exec', 'pty_open'], checkpoint: false };
    const FILES = { ops: ['fs_read', 'fs_write'], checkpoint: false };

    it('LEN-7: a computer created now starts at Ask me when no level is given, and carries the level it was given', async () => {
      const envId = await createLocal(false);
      expect((await rowOf(envId))?.accessLevel).toBe('ask_me');
      const chosen = await store.createIfUnderLimit({
        driveId, name: `full-${createId()}`, createdBy: payerId, now: NOW, payerId, maxEnvs: 10,
        local: { ownerId: payerId, label: 'jono-macstudio', enrollmentId: `enr_${createId()}`, enrollmentCodeHash: 'hash', enrollmentCodeExpiresAt: new Date(NOW.getTime() + 600_000), accessLevel: 'full_access' },
      });
      expect(chosen.ok && chosen.local?.accessLevel).toBe('full_access');
    });

    it('LEN-8: setting the level clears the level the machine REPORTED — until it acknowledges the new one, the row does not repeat the old one beside a sentence about the policy file', async () => {
      const envId = await createLocal(false);
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'full_access', serverPolicy: FULL, now: NOW })).toBe(true);
      expect(await store.recordEffectiveAccessLevel({ envId, ackedAccessLevel: 'full_access', effectiveAccessLevel: 'full_access', now: NOW })).toBe(true);
      expect((await rowOf(envId))?.effectiveAccessLevel).toBe('full_access');
      // The owner lowers the level while the machine is away.
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'ask_me', serverPolicy: FULL, now: new Date(NOW.getTime() + 1_000) })).toBe(true);
      expect(await rowOf(envId)).toMatchObject({ accessLevel: 'ask_me', serverPolicy: FULL, effectiveAccessLevel: null });
    });

    it('LEN-8: setting the SAME level again keeps what the machine reported — that level was already acknowledged on the socket, so no new acknowledgement will come to restore it', async () => {
      const envId = await createLocal(false);
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'full_access', serverPolicy: FULL, now: NOW })).toBe(true);
      // The policy file on this computer lowers the level; the machine said so in its signed acknowledgement.
      expect(await store.recordEffectiveAccessLevel({ envId, ackedAccessLevel: 'full_access', effectiveAccessLevel: 'ask_me', now: NOW })).toBe(true);
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'full_access', serverPolicy: FULL, now: new Date(NOW.getTime() + 1_000) })).toBe(true);
      expect(await rowOf(envId)).toMatchObject({ accessLevel: 'full_access', serverPolicy: FULL, effectiveAccessLevel: 'ask_me' });
    });

    it('LEN-7: a NULL level is legal (a computer paired before levels existed) and a level outside the closed set is refused by the CHECK', async () => {
      const envId = await createLocal(true);
      expect((await db.update(driveEnvLocal).set({ accessLevel: null }).where(eq(driveEnvLocal.envId, envId))).rowCount).toBe(1);
      // The driver wraps the Postgres error; the constraint name is on its `cause`.
      const refusal = await db.update(driveEnvLocal).set({ accessLevel: 'owner' as never }).where(eq(driveEnvLocal.envId, envId)).then(
        () => null,
        (error: unknown) => (error as { cause?: { constraint?: string } }).cause?.constraint ?? null,
      );
      expect(refusal).toBe('drive_env_local_access_level_check');
      expect((await rowOf(envId))?.accessLevel).toBeNull();
    });

    it('LEN-7: given the OWNER, setAccessLevel writes the level AND its derived allow-set in ONE update', async () => {
      const envId = await createLocal(true);
      const at = new Date(NOW.getTime() + 5_000);
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'files_only', serverPolicy: FILES, now: at })).toBe(true);
      const row = await rowOf(envId);
      expect(row).toMatchObject({ accessLevel: 'files_only', serverPolicy: FILES });
      expect(row?.updatedAt.getTime()).toBe(at.getTime());
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'full_access', serverPolicy: FULL, now: at })).toBe(true);
      expect(await rowOf(envId)).toMatchObject({ accessLevel: 'full_access', serverPolicy: FULL });
    });

    it('LEN-11: given a user who is NOT the owner, setAccessLevel answers false and leaves the row BYTE-IDENTICAL', async () => {
      const envId = await createLocal(true);
      const before = JSON.stringify(await rowOf(envId));
      expect(await store.setAccessLevel({ envId, ownerId: otherPayerId, accessLevel: 'full_access', serverPolicy: FULL, now: NOW })).toBe(false);
      expect(JSON.stringify(await rowOf(envId))).toBe(before);
    });

    it('given a REVOKED env or one that does not exist, the level cannot be changed, by the owner too', async () => {
      const envId = await createLocal(true);
      expect(await store.revokeLocal({ envId, now: NOW })).toBe(true);
      const before = JSON.stringify(await rowOf(envId));
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: 'full_access', serverPolicy: FULL, now: NOW })).toBe(false);
      expect(JSON.stringify(await rowOf(envId))).toBe(before);
      expect(await store.setAccessLevel({ envId: `env_${createId()}`, ownerId: payerId, accessLevel: 'ask_me', serverPolicy: FULL, now: NOW })).toBe(false);
    });

    it('LEN-13: a new computer has NO exceptions; the owner may set and clear them; nobody else may', async () => {
      const envId = await createLocal(true);
      expect((await rowOf(envId))?.agentExceptions).toEqual([]);
      const exceptions = [{ agent: 'global' as const, level: 'no_access' as const }, { agent: 'page' as const, pageId: 'page_1', level: 'ask_me' as const }];
      const before = JSON.stringify(await rowOf(envId));
      expect(await store.setAgentExceptions({ envId, ownerId: otherPayerId, agentExceptions: exceptions, now: NOW })).toBe(false);
      expect(JSON.stringify(await rowOf(envId))).toBe(before);
      expect(await store.setAgentExceptions({ envId, ownerId: payerId, agentExceptions: exceptions, now: NOW })).toBe(true);
      expect((await rowOf(envId))?.agentExceptions).toEqual(exceptions);
      // Removing an exception is the same write with a shorter list.
      expect(await store.setAgentExceptions({ envId, ownerId: payerId, agentExceptions: [], now: NOW })).toBe(true);
      expect((await rowOf(envId))?.agentExceptions).toEqual([]);
    });

    it('LEN-8: the level the machine reported is recorded for a live env and for nothing else', async () => {
      const envId = await createLocal(true);
      const at = new Date(NOW.getTime() + 5_000);
      const level = 'full_access' as const;
      expect(await store.setAccessLevel({ envId, ownerId: payerId, accessLevel: level, serverPolicy: FULL, now: NOW })).toBe(true);
      // LEN-31: compare-and-set — an ack for a level the row does not carry (a late one, for the previous level) writes nothing.
      const other = 'ask_me' as const;
      expect(await store.recordEffectiveAccessLevel({ envId, ackedAccessLevel: other, effectiveAccessLevel: 'files_only', now: at })).toBe(false);
      expect((await rowOf(envId))?.effectiveAccessLevel).toBeNull();
      expect(await store.recordEffectiveAccessLevel({ envId, ackedAccessLevel: level, effectiveAccessLevel: 'files_only', now: at })).toBe(true);
      expect((await rowOf(envId))?.effectiveAccessLevel).toBe('files_only');
      expect((await rowOf(envId))?.updatedAt.getTime()).toBe(at.getTime());
      await store.revokeLocal({ envId, now: NOW });
      expect(await store.recordEffectiveAccessLevel({ envId, ackedAccessLevel: level, effectiveAccessLevel: 'full_access', now: at })).toBe(false);
      expect(await store.recordEffectiveAccessLevel({ envId: `env_${createId()}`, ackedAccessLevel: level, effectiveAccessLevel: 'full_access', now: at })).toBe(false);
    });
  });

  describe('setGlobalAssistantVisibility (leaf A, D-6): ONE UPDATE on drive_envs whose owner predicate reaches into drive_env_local', () => {
    it('LEN-12: a local computer is created VISIBLE to its owner\'s assistants; the OWNER can switch it off and on again through the one statement', async () => {
      const envId = await createLocal(true);
      const [before] = await db.select({ v: driveEnvs.visibleToGlobalAssistant }).from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
      expect(before?.v).toBe(true);
      const at = new Date(NOW.getTime() + 5_000);
      expect(await store.setGlobalAssistantVisibility({ envId, ownerId: payerId, visible: false, now: at })).toBe(true);
      expect(await store.setGlobalAssistantVisibility({ envId, ownerId: payerId, visible: true, now: at })).toBe(true);
      const [after] = await db.select({ v: driveEnvs.visibleToGlobalAssistant, updatedAt: driveEnvs.updatedAt }).from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
      expect(after?.v).toBe(true);
      expect(after?.updatedAt.getTime()).toBe(at.getTime());
      // Off again, by the same owner, through the same one statement.
      expect(await store.setGlobalAssistantVisibility({ envId, ownerId: payerId, visible: false, now: at })).toBe(true);
      const [off] = await db.select({ v: driveEnvs.visibleToGlobalAssistant }).from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1);
      expect(off?.v).toBe(false);
    });

    it('given a user who is NOT the enrolling owner, should answer false and leave the env row BYTE-IDENTICAL — no drive role is consulted', async () => {
      const envId = await createLocal(true);
      const before = JSON.stringify((await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1))[0]);
      expect(await store.setGlobalAssistantVisibility({ envId, ownerId: otherPayerId, visible: true, now: new Date(NOW.getTime() + 5_000) })).toBe(false);
      expect(JSON.stringify((await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1))[0])).toBe(before);
    });

    it('given a REVOKED env, should answer false for the owner too and leave the env row byte-identical', async () => {
      const envId = await createLocal(true);
      expect(await store.revokeLocal({ envId, now: NOW })).toBe(true);
      const before = JSON.stringify((await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1))[0]);
      expect(await store.setGlobalAssistantVisibility({ envId, ownerId: payerId, visible: true, now: new Date(NOW.getTime() + 5_000) })).toBe(false);
      expect(JSON.stringify((await db.select().from(driveEnvs).where(eq(driveEnvs.id, envId)).limit(1))[0])).toBe(before);
    });

    it('given an env with NO local sibling (a Sprite env) or no env at all, should answer false — there is no owner to check against', async () => {
      const [sprite] = await db.insert(driveEnvs).values({ driveId, name: `cloud-${createId()}` }).returning();
      expect(await store.setGlobalAssistantVisibility({ envId: sprite!.id, ownerId: payerId, visible: true, now: NOW })).toBe(false);
      expect((await db.select({ v: driveEnvs.visibleToGlobalAssistant }).from(driveEnvs).where(eq(driveEnvs.id, sprite!.id)).limit(1))[0]?.v).toBe(false);
      expect(await store.setGlobalAssistantVisibility({ envId: `env_${createId()}`, ownerId: payerId, visible: true, now: NOW })).toBe(false);
    });
  });

  describe('listVisibleToGlobalAssistantByOwner (leaf B): TWO conditions in SQL, and OWNERSHIP is the access filter', () => {
    it('given a visible machine the caller OWNS, should list it; one the owner switched OFF, a revoked one and SOMEONE ELSE\'S are all absent', async () => {
      const mine = await createLocal(true);
      const invisible = await createLocal(true);
      const revoked = await createLocal(true);
      // LEN-12: a computer is visible from the start now; this one the owner switched off.
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, invisible));
      await store.revokeLocal({ envId: revoked, now: NOW });

      // Another user's machine, in their own drive, visible: still not the caller's.
      const [theirEnv] = await db.insert(driveEnvs).values({ driveId: otherDriveId, name: `theirs-${createId()}`, substrate: 'local', visibleToGlobalAssistant: true }).returning();
      await db.insert(driveEnvLocal).values({ envId: theirEnv!.id, ownerId: otherPayerId, label: 'their-box', enrollmentId: `enr_${createId()}`, updatedAt: NOW });

      const listed = await store.listVisibleToGlobalAssistantByOwner(payerId);
      expect(listed.map((row) => row.env.id)).toContain(mine);
      expect(listed.find((row) => row.env.id === mine)!.local.label).toBe('jono-macstudio');
      expect(listed.map((row) => row.env.id)).not.toContain(invisible);
      expect(listed.map((row) => row.env.id)).not.toContain(revoked);
      expect(listed.map((row) => row.env.id)).not.toContain(theirEnv!.id);
    });

    it('given a machine in a drive the owner is NOT a member of, should STILL list it — it is their computer, and a drive relationship is not the filter', async () => {
      // `payerId` owns this machine but has no membership row in `otherDriveId`.
      const [env] = await db.insert(driveEnvs).values({ driveId: otherDriveId, name: `left-${createId()}`, substrate: 'local', visibleToGlobalAssistant: true }).returning();
      await db.insert(driveEnvLocal).values({ envId: env!.id, ownerId: payerId, label: 'old-laptop', enrollmentId: `enr_${createId()}`, updatedAt: NOW });
      const listed = await store.listVisibleToGlobalAssistantByOwner(payerId);
      expect(listed.map((row) => row.env.id)).toContain(env!.id);
      expect(listed.find((row) => row.env.id === env!.id)!.env.driveId).toBe(otherDriveId);
    });

    it('given a caller who owns nothing visible, should answer an empty array (the WORDS are the tool\'s job, not the store\'s)', async () => {
      expect(await store.listVisibleToGlobalAssistantByOwner(otherPayerId)).toEqual([]);
    });
  });

  it('revokeLocal: should stamp revokedAt exactly once (CAS on revokedAt IS NULL) and keep the FIRST stamp on a repeat', async () => {
    const envId = await createLocal(true);
    expect(await store.revokeLocal({ envId, now: NOW })).toBe(true);
    const later = new Date(NOW.getTime() + 60_000);
    expect(await store.revokeLocal({ envId, now: later })).toBe(false);
    expect((await rowOf(envId))?.revokedAt?.getTime()).toBe(NOW.getTime());
  });

  it('revokeLocal: after it, setChallenge and consumeChallenge should both lose their CAS — no future token mint', async () => {
    const envId = await createLocal(true);
    expect(await store.setChallenge({ envId, nonce: 'n1', expiresAt: new Date(NOW.getTime() + 60_000), now: NOW })).toBe(true);
    expect(await store.revokeLocal({ envId, now: NOW })).toBe(true);
    expect(await store.consumeChallenge({ envId, nonce: 'n1', now: NOW })).toBe(false);
    expect(await store.setChallenge({ envId, nonce: 'n2', expiresAt: new Date(NOW.getTime() + 60_000), now: new Date(NOW.getTime() + 120_000) })).toBe(false);
  });

  it('revokeLocal: given an unknown env, should answer false without throwing', async () => {
    expect(await store.revokeLocal({ envId: createId(), now: NOW })).toBe(false);
  });
});

describe('Desktop pairing transactions', () => {
  async function createPairing(expiresAt: Date) {
    const envId = createId();
    const requestHash = createId();
    const name = `desktop-${envId}`;
    const origin = 'https://pagespace.test';
    await db.insert(authHandoffTokens).values({
      tokenHash: requestHash, expiresAt, kind: DESKTOP_PAIRING_KIND,
      payload: { ownerId: payerId, driveId, origin, envId },
    });
    const create = () => store.createIfUnderLimit({
      name, driveId, createdBy: payerId, payerId, maxEnvs: 5, now: new Date(),
      local: {
        ownerId: payerId, label: 'Mac', enrollmentId: `dsk_${envId}`,
        enrollmentCodeHash: null, enrollmentCodeExpiresAt: null,
        desktop: {
          requestHash, origin, envId, enrollmentId: `dsk_${envId}`,
          machinePublicKey: 'machine-public-key', machineKeyFingerprint: 'fingerprint',
          serverKeyId: 'server-key',
          accessLevel: 'ask_me',
        },
      },
    });
    return { envId, create, cleanup: () => db.delete(authHandoffTokens).where(eq(authHandoffTokens.tokenHash, requestHash)) };
  }

  it('creates one enrolled environment when replicas race to finalize the same request', async () => {
    const { envId, create, cleanup } = await createPairing(new Date(Date.now() + 60_000));
    try {
      const outcomes = await Promise.allSettled([create(), create()]);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      const refusal = outcomes.find((outcome) => outcome.status === 'rejected');
      expect(refusal?.reason).toBeInstanceOf(DesktopPairingUnavailable);
      const local = await store.findLocalByEnvId(envId);
      expect(local).toMatchObject({ enrolledAt: expect.any(Date), machinePublicKey: 'machine-public-key', enrollmentCodeHash: null });
      // LEN-7 / LEN-10: the computer carries the level its owner chose in the Desktop consent, and no owner approval data.
      expect(local).toMatchObject({ accessLevel: 'ask_me', ownerCredentials: null, agentExceptions: [] });
      expect(await store.countEnvsOwnedBy(payerId)).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('leaves no pending or active environment after the request expires', async () => {
    const { envId, create, cleanup } = await createPairing(new Date(Date.now() - 1_000));
    try {
      await expect(create()).rejects.toBeInstanceOf(DesktopPairingUnavailable);
      expect(await store.findById(envId)).toBeNull();
    } finally {
      await cleanup();
    }
  });
});
