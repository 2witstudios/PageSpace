/**
 * THE IMAGO DREAMS BACKFILL (SLP-3.1), against a real Postgres — no vi.mock.
 *
 *   1. A dry run writes nothing and reports the Imago pages it would turn on.
 *   2. A real run turns dreaming on for every live Imago page still off — and
 *      for no other page: an ordinary agent, a trashed Imago page.
 *   3. An owner's recorded choice wins: an Imago page whose activity log shows
 *      a `dreamEnabled` change stays off.
 *   4. A re-run is a no-op.
 *   5. New Imago pages need no backfill: provisioning creates them dreaming.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied, like every other
 * DB-backed test in this directory.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { provisionImagoAgentsInTransaction } from '@pagespace/lib/agents/provision-imago-agents';
import { createTestDb, runMigrations, truncateAll, closePool, type TestDb } from './setup';
import { exitCodeFor, parseArgs, runBackfill } from '../backfill-imago-dreams';

let db: TestDb;

beforeAll(async () => {
  db = createTestDb();
  await runMigrations(db);
});

afterAll(async () => {
  await closePool();
});

beforeEach(async () => {
  await truncateAll(db);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

async function seedUserWithHome(userId: string): Promise<string> {
  await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${userId}, ${`${userId}@dreams-backfill.example`}, ${userId})`);
  const homeId = `home_${userId}`;
  await db.execute(
    sql`INSERT INTO drives (id, name, slug, "ownerId", kind, "updatedAt") VALUES (${homeId}, 'Home', 'home', ${userId}, 'HOME', now())`,
  );
  return homeId;
}

/** An Imago page as it was before SLP-3.1: provisioned, then the column defaulted to false. */
async function seedPreDreamImago(userId: string): Promise<string> {
  const homeId = await seedUserWithHome(userId);
  const result = await db.transaction((tx) => provisionImagoAgentsInTransaction(tx as never, userId, homeId));
  const pageId = result.agents.imago;
  await db.execute(sql`UPDATE pages SET "dreamEnabled" = false WHERE id = ${pageId}`);
  return pageId;
}

async function dreamEnabled(pageId: string): Promise<boolean> {
  const { rows } = await db.execute(sql`SELECT "dreamEnabled" FROM pages WHERE id = ${pageId}`);
  return rows[0]?.dreamEnabled === true;
}

async function seedPlainAgent(userId: string, driveId: string): Promise<string> {
  const id = `agent_${userId}`;
  await db.execute(
    sql`INSERT INTO pages (id, title, type, "driveId", position, "updatedAt") VALUES (${id}, 'Helper', 'AI_CHAT', ${driveId}, 9, now())`,
  );
  return id;
}

describe('backfill-imago-dreams', () => {
  it('provisioning creates new Imago pages with dreaming on, so they need no backfill', async () => {
    const homeId = await seedUserWithHome('u_new');
    const result = await db.transaction((tx) => provisionImagoAgentsInTransaction(tx as never, 'u_new', homeId));

    expect(await dreamEnabled(result.agents.imago)).toBe(true);
    const summary = await runBackfill({ dryRun: true });
    expect(summary.scanned).toBe(0);
  });

  it('a dry run writes nothing', async () => {
    const pageId = await seedPreDreamImago('u_dry');

    const summary = await runBackfill({ dryRun: true });

    expect(summary).toMatchObject({ dryRun: true, scanned: 1, enabled: 0, remaining: null });
    expect(await dreamEnabled(pageId)).toBe(false);
  });

  it('turns dreaming on for live Imago pages only, and a re-run is a no-op', async () => {
    const a = await seedPreDreamImago('u_a');
    const b = await seedPreDreamImago('u_b');
    const plain = await seedPlainAgent('u_a', 'home_u_a');
    const trashed = await seedPreDreamImago('u_trash');
    await db.execute(sql`UPDATE pages SET "isTrashed" = true WHERE id = ${trashed}`);

    const summary = await runBackfill({ batchSize: 1 });

    expect(summary).toMatchObject({ scanned: 2, enabled: 2, failed: 0, remaining: 0 });
    expect(exitCodeFor(summary)).toBe(0);
    expect(await dreamEnabled(a)).toBe(true);
    expect(await dreamEnabled(b)).toBe(true);
    expect(await dreamEnabled(plain)).toBe(false);
    expect(await dreamEnabled(trashed)).toBe(false);

    const again = await runBackfill();
    expect(again).toMatchObject({ scanned: 0, enabled: 0, remaining: 0 });
  });

  it('leaves an Imago page whose owner already chose alone', async () => {
    const chosen = await seedPreDreamImago('u_choice');
    const other = await seedPreDreamImago('u_other');
    await db.execute(sql`
      INSERT INTO activity_logs (id, "userId", operation, "resourceType", "resourceId", "pageId", "updatedFields", "timestamp")
      VALUES ('act_choice', 'u_choice', 'agent_config_update', 'agent', ${chosen}, ${chosen}, '["dreamEnabled"]'::jsonb, now())
    `);

    const summary = await runBackfill();

    expect(summary).toMatchObject({ scanned: 1, enabled: 1, remaining: 0 });
    expect(await dreamEnabled(chosen)).toBe(false);
    expect(await dreamEnabled(other)).toBe(true);
  });

  it('parses the shared backfill flags', () => {
    expect(parseArgs(['--dry-run', '--batch-size', '10'])).toEqual({ dryRun: true, batchSize: 10, limit: undefined });
    expect(() => parseArgs(['--nope'])).toThrow();
  });
});
