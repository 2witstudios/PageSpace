/**
 * A person's chats with Imago open after a tenant migration: export → wipe → import against a real Postgres, then the
 * chat, its page, the Home drive the page is in and the pointer that names it are all there, under the same ids.
 *
 * @integration - requires running postgres (DATABASE_URL)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'fs/promises';
import path from 'path';
import os from 'os';
import { sql } from 'drizzle-orm';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import {
  createTestDb,
  runMigrations,
  truncateAll,
  seedFixtures,
  closePool,
  FIXTURES,
  getTestDatabaseUrl,
  type TestDb,
} from './setup';
import { exportData } from '../tenant-export';
import { runImport } from '../tenant-import';
import { validateData } from '../tenant-validate';
import type { DbClient, ExportManifest } from '../lib/migration-types';

const { owner, member, outsider } = FIXTURES.users;
const HOME = 'test_drive_home_owner';
const IMAGO = 'test_page_imago_owner';
const MEMBER_HOME = 'test_drive_home_member';
const MEMBER_IMAGO = 'test_page_imago_member';
const CHAT = 'test_chat_imago_owner';
const OUTSIDER_CHAT = 'test_chat_imago_outsider';
const NOTE = 'test_page_home_note';
const MOVED_AT = new Date('2026-12-20T10:00:00.000Z');

let db: TestDb;
let tmpDir: string;

async function seedHomes(): Promise<void> {
  const t = new Date('2026-09-01T10:00:00.000Z');
  await db.execute(sql`
    INSERT INTO drives (id, name, slug, kind, "ownerId", "publishSubdomain", "createdAt", "updatedAt") VALUES
      (${HOME}, 'Home', 'home', 'HOME', ${owner.id}, 'home-owner', ${t}, ${t}),
      (${MEMBER_HOME}, 'Home', 'home', 'HOME', ${member.id}, 'home-member', ${t}, ${t})
  `);
  // The Imago page sits under another Home page, and Home holds a page of its own: neither of those travels.
  await db.execute(sql`
    INSERT INTO pages (id, title, type, content, position, "driveId", "parentId", "userScopedAccess", "createdAt", "updatedAt") VALUES
      (${NOTE}, 'Private note', 'DOCUMENT', 'not for the bundle', 0, ${HOME}, NULL, FALSE, ${t}, ${t}),
      (${IMAGO}, 'Imago', 'AI_CHAT', '', 1, ${HOME}, ${NOTE}, TRUE, ${t}, ${t}),
      (${MEMBER_IMAGO}, 'Imago', 'AI_CHAT', '', 0, ${MEMBER_HOME}, NULL, TRUE, ${t}, ${t})
  `);
  await db.execute(sql`
    INSERT INTO user_builtin_agents (id, "userId", key, "pageId", "toolsVersion") VALUES
      ('test_uba_owner', ${owner.id}, 'imago', ${IMAGO}, 3),
      ('test_uba_member', ${member.id}, 'imago', ${MEMBER_IMAGO}, 3)
  `);
  // The member has no chat with Imago. Somebody outside the migration once had one on the owner's page.
  await db.execute(sql`
    INSERT INTO conversations (id, "userId", title, type, "contextId", "createdAt", "updatedAt") VALUES
      (${CHAT}, ${owner.id}, 'With Imago', 'page', ${IMAGO}, ${t}, ${t}),
      (${OUTSIDER_CHAT}, ${outsider.id}, 'Theirs', 'page', ${IMAGO}, ${t}, ${t})
  `);
  await db.execute(sql`
    INSERT INTO messages (id, "conversationId", role, content, "userId", "sourceAgentId", "createdAt") VALUES
      ('test_msg_imago_1', ${CHAT}, 'user', 'hello', ${owner.id}, NULL, ${t}),
      ('test_msg_imago_2', ${CHAT}, 'assistant', 'hi', NULL, ${IMAGO}, ${t})
  `);
  await db.execute(sql`
    INSERT INTO conversation_moves ("conversationId", "userId", "targetPageId", "previousIsShared", "previousChosenWalletId", "previousSummary", "wakeupIds", "runId", "movedAt")
    VALUES (${CHAT}, ${owner.id}, ${IMAGO}, TRUE, 'wallet_left_behind', 'global', ARRAY['wakeup_left_behind'], 'run_1', ${MOVED_AT})
  `);
}

async function rows(query: string): Promise<Record<string, unknown>[]> {
  return (await db.execute(sql.raw(query))).rows as Record<string, unknown>[];
}

const exportBundle = async (): Promise<ExportManifest> => {
  const files = path.join(tmpDir, 'source-files');
  await mkdir(files, { recursive: true });
  const { manifest } = await exportData(db as unknown as DbClient, {
    userIds: [owner.id, member.id],
    outputDir: path.join(tmpDir, 'bundle'),
    fileStoragePath: files,
    databaseUrl: getTestDatabaseUrl(),
    dryRun: false,
  });
  return manifest;
};

const importBundle = async (bundle = 'bundle'): Promise<void> => {
  const files = path.join(tmpDir, 'target-files');
  await mkdir(files, { recursive: true });
  await runImport({ bundleDir: path.join(tmpDir, bundle), databaseUrl: getTestDatabaseUrl(), fileStoragePath: files, dryRun: false });
};

beforeAll(async () => {
  db = createTestDb();
  await runMigrations(db);
});
afterAll(async () => {
  await closePool();
});
beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pagespace-imago-roundtrip-'));
  await truncateAll(db);
  await seedFixtures(db);
  await seedHomes();
});
afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('a tenant bundle and the Imago page', () => {
  it('should bring a person\'s chat with Imago, its page, Home and pointer, under the same ids', async () => {
    await exportBundle();
    await truncateAll(db);
    await importBundle();

    expect(await rows(`SELECT c.id, c."contextId", p.id AS page, p."userScopedAccess", d.id AS home, d.kind, d."ownerId", a."toolsVersion"
      FROM conversations c
      JOIN pages p ON p.id = c."contextId"
      JOIN drives d ON d.id = p."driveId"
      JOIN user_builtin_agents a ON a."pageId" = p.id AND a."userId" = c."userId" AND a.key = 'imago'
      WHERE c.id = '${CHAT}'`)).toEqual([
      { id: CHAT, contextId: IMAGO, page: IMAGO, userScopedAccess: true, home: HOME, kind: 'HOME', ownerId: owner.id, toolsVersion: 3 },
    ]);
    expect(await rows(`SELECT id, "sourceAgentId" FROM messages WHERE "conversationId" = '${CHAT}' ORDER BY id`)).toEqual([
      { id: 'test_msg_imago_1', sourceAgentId: null },
      { id: 'test_msg_imago_2', sourceAgentId: IMAGO },
    ]);
  });

  it('should bring nothing else of Home, nobody else\'s chat, and no Home of a person without such a chat', async () => {
    await exportBundle();
    await truncateAll(db);
    await importBundle();

    expect(await rows(`SELECT id, "parentId" FROM pages WHERE "driveId" = '${HOME}'`)).toEqual([{ id: IMAGO, parentId: null }]);
    expect(await rows(`SELECT id FROM conversations WHERE id = '${OUTSIDER_CHAT}'`)).toEqual([]);
    expect(await rows(`SELECT id FROM users WHERE id = '${outsider.id}'`)).toEqual([]);
    expect(await rows(`SELECT id FROM drives WHERE kind = 'HOME'`)).toEqual([{ id: HOME }]);
  });

  it('should bring the record of a moved chat, without what it names that stays behind', async () => {
    const [{ at }] = await rows('SELECT "movedAt"::text AS at FROM conversation_moves');
    await exportBundle();
    await truncateAll(db);
    await importBundle();

    const [move] = await rows(`SELECT *, "movedAt"::text AS at FROM conversation_moves`);
    expect(move).toMatchObject({
      conversationId: CHAT, userId: owner.id, targetPageId: IMAGO, previousIsShared: true, runId: 'run_1',
      previousChosenWalletId: null, previousSummary: 'none', wakeupIds: [], deliveryIds: [],
    });
    expect(move.at).toBe(at);
  });

  it('should change nothing when the same bundle is imported again', async () => {
    await exportBundle();
    await truncateAll(db);
    await importBundle();
    const count = () => rows('SELECT (SELECT count(*)::int FROM drives) AS drives, (SELECT count(*)::int FROM pages) AS pages, (SELECT count(*)::int FROM user_builtin_agents) AS pointers, (SELECT count(*)::int FROM conversations) AS chats, (SELECT count(*)::int FROM messages) AS messages, (SELECT count(*)::int FROM conversation_moves) AS moves');
    const before = await count();
    expect(before[0]).toMatchObject({ pointers: 1, moves: 1 });
    await importBundle();
    expect(await count()).toEqual(before);
  });

  it('should stop with nothing written when the person already has another Home there', async () => {
    await exportBundle();
    await truncateAll(db);
    await db.execute(sql`INSERT INTO users (id, name, email, provider, "createdAt", "updatedAt") VALUES (${owner.id}, 'Alice', 'alice@test.local', 'email', now(), now())`);
    await db.execute(sql`INSERT INTO drives (id, name, slug, kind, "ownerId", "createdAt", "updatedAt") VALUES ('other_home', 'Home', 'home', 'HOME', ${owner.id}, now(), now())`);

    const refusal = await importBundle().then(() => '', (error: Error) => error.message);
    expect(refusal).toContain(`for user(s) ${owner.id}.`);
    expect(refusal).not.toMatch(/alice/i);
    expect(await rows('SELECT id FROM drives')).toEqual([{ id: 'other_home' }]);
    expect(await rows('SELECT id FROM conversations')).toEqual([]);
  });

  it('should stop with nothing written when the person already has another Imago page there', async () => {
    await exportBundle();
    await truncateAll(db);
    await db.execute(sql`INSERT INTO users (id, name, email, provider, "createdAt", "updatedAt") VALUES (${owner.id}, 'Alice', 'alice@test.local', 'email', now(), now())`);
    await db.execute(sql`INSERT INTO drives (id, name, slug, kind, "ownerId", "createdAt", "updatedAt") VALUES (${HOME}, 'Home', 'home', 'HOME', ${owner.id}, now(), now())`);
    await db.execute(sql`INSERT INTO pages (id, title, type, content, position, "driveId", "createdAt", "updatedAt") VALUES ('their_imago', 'Imago', 'AI_CHAT', '', 0, ${HOME}, now(), now())`);
    await db.execute(sql`INSERT INTO user_builtin_agents (id, "userId", key, "pageId", "toolsVersion") VALUES ('their_pointer', ${owner.id}, 'imago', 'their_imago', 3)`);

    await expect(importBundle()).rejects.toThrow(`for user(s) ${owner.id}.`);
    expect(await rows('SELECT id, "pageId" FROM user_builtin_agents')).toEqual([{ id: 'their_pointer', pageId: 'their_imago' }]);
    expect(await rows('SELECT id FROM pages')).toEqual([{ id: 'their_imago' }]);
    expect(await rows('SELECT id FROM conversations')).toEqual([]);
  });

  it('should stop with nothing written when the email belongs to another user id there', async () => {
    const [{ email }] = await rows(`SELECT email FROM users WHERE id = '${owner.id}'`);
    await exportBundle();
    await truncateAll(db);
    await db.execute(sql`INSERT INTO users (id, name, email, provider, "createdAt", "updatedAt") VALUES ('someone_there', 'Alice', ${email as string}, 'email', now(), now())`);

    await expect(importBundle()).rejects.toThrow();
    expect(await rows('SELECT id FROM users')).toEqual([{ id: 'someone_there' }]);
    expect(await rows('SELECT id FROM drives')).toEqual([]);
    expect(await rows('SELECT id FROM conversations')).toEqual([]);
  });

  it('should leave the published name of a Home behind, so one the tenant already gave is no clash', async () => {
    await exportBundle();
    await truncateAll(db);
    await db.execute(sql`INSERT INTO users (id, name, email, provider, "createdAt", "updatedAt") VALUES ('someone_there', 'Sam', 'sam@test.local', 'email', now(), now())`);
    await db.execute(sql`INSERT INTO drives (id, name, slug, kind, "ownerId", "publishSubdomain", "createdAt", "updatedAt") VALUES ('sams_home', 'Home', 'home', 'HOME', 'someone_there', 'home-owner', now(), now())`);
    await importBundle();
    expect(await rows(`SELECT id, "publishSubdomain" FROM drives WHERE kind = 'HOME' ORDER BY id`)).toEqual([
      { id: 'sams_home', publishSubdomain: 'home-owner' }, { id: HOME, publishSubdomain: null },
    ]);
  });

  it('should give the person memory pages at the next sign-in, and keep their Imago page', async () => {
    await exportBundle();
    await truncateAll(db);
    await importBundle();

    expect(await provisionHomeDriveIfNeeded(owner.id)).toEqual({ driveId: HOME, created: false });

    expect(await rows(`SELECT count(*)::int AS live FROM user_personalization u
      JOIN pages b ON b.id = u."bioPageId" AND b."driveId" = '${HOME}'
      JOIN pages w ON w.id = u."writingStylePageId" AND w."driveId" = '${HOME}'
      JOIN pages r ON r.id = u."rulesPageId" AND r."driveId" = '${HOME}'
      WHERE u."userId" = '${owner.id}'`)).toEqual([{ live: 1 }]);
    expect(await rows(`SELECT "pageId" FROM user_builtin_agents WHERE "userId" = '${owner.id}' AND key = 'imago'`)).toEqual([{ pageId: IMAGO }]);
  });

  it('should record a move only for a chat that is on a page there', async () => {
    // The first bundle left before the move, the second after it.
    await db.execute(sql`DELETE FROM conversation_moves`);
    await db.execute(sql`UPDATE conversations SET type = 'client', "contextId" = NULL WHERE id = ${CHAT}`);
    await exportBundle();
    const first = path.join(tmpDir, 'first');
    await rename(path.join(tmpDir, 'bundle'), first);
    await db.execute(sql`UPDATE conversations SET type = 'page', "contextId" = ${IMAGO} WHERE id = ${CHAT}`);
    await db.execute(sql`INSERT INTO conversation_moves ("conversationId", "userId", "targetPageId", "previousIsShared", "runId") VALUES (${CHAT}, ${owner.id}, ${IMAGO}, FALSE, 'run_1')`);
    await exportBundle();
    await truncateAll(db);

    await importBundle('first');
    await importBundle();

    expect(await rows(`SELECT type FROM conversations WHERE id = '${CHAT}'`)).toEqual([{ type: 'client' }]);
    expect(await rows('SELECT "conversationId" FROM conversation_moves')).toEqual([]);
  });

  it.each([true, false])('should refuse a bundle with a chat on no page before the first insert (dry run: %s)', async (dryRun) => {
    await exportBundle();
    const file = path.join(tmpDir, 'bundle', 'data.sql');
    // As a bundle from before the chats were moved has it.
    await writeFile(file, (await readFile(file, 'utf8')).replace(`'page', '${IMAGO}'`, `'global', NULL`));
    await truncateAll(db);
    await expect(runImport({ bundleDir: path.join(tmpDir, 'bundle'), databaseUrl: getTestDatabaseUrl(), fileStoragePath: tmpDir, dryRun }))
      .rejects.toThrow('This bundle holds 1 chat(s) that are on no page, which this version does not take. Nothing was imported. Upgrade the source, then export again.');
    expect(await rows('SELECT id FROM users')).toEqual([]);
  });

  it('should keep Imago out of the drives a person turned it off in', async () => {
    const shared = FIXTURES.drives.shared.id;
    await db.execute(sql`
      INSERT INTO imago_drive_access ("userId", "driveId", enabled) VALUES
        (${owner.id}, ${shared}, FALSE), (${member.id}, ${shared}, TRUE), (${outsider.id}, ${shared}, FALSE), (${member.id}, ${MEMBER_HOME}, FALSE)
    `);
    await exportBundle();
    await truncateAll(db);
    await importBundle();
    expect(await rows('SELECT "userId", "driveId", enabled FROM imago_drive_access ORDER BY enabled')).toEqual([
      { userId: owner.id, driveId: shared, enabled: false }, { userId: member.id, driveId: shared, enabled: true },
    ]);

    // Both change their mind in the tenant, and the same bundle is imported again.
    await db.execute(sql`UPDATE imago_drive_access SET enabled = NOT enabled`);
    await importBundle();
    expect(await rows('SELECT "userId", enabled FROM imago_drive_access ORDER BY enabled')).toEqual([
      { userId: member.id, enabled: false }, { userId: owner.id, enabled: true },
    ]);
  });

  it('should bring a favorite only when the page or drive it names travels', async () => {
    await db.execute(sql`DELETE FROM favorites`);
    await db.execute(sql`
      INSERT INTO favorites (id, "userId", "itemType", "pageId", "driveId") VALUES
        ('fav_imago', ${owner.id}, 'page', ${IMAGO}, NULL),
        ('fav_home', ${owner.id}, 'drive', NULL, ${HOME}),
        ('fav_shared_page', ${owner.id}, 'page', ${FIXTURES.pages.root.id}, NULL),
        ('fav_shared_drive', ${owner.id}, 'drive', NULL, ${FIXTURES.drives.shared.id}),
        ('fav_home_note', ${owner.id}, 'page', ${NOTE}, NULL),
        ('fav_member_home', ${member.id}, 'drive', NULL, ${MEMBER_HOME})
    `);
    await exportBundle();
    await truncateAll(db);
    await importBundle();

    expect((await rows('SELECT id FROM favorites ORDER BY id')).map((r) => r.id)).toEqual([
      'fav_home', 'fav_imago', 'fav_shared_drive', 'fav_shared_page',
    ]);
  });

  it('should be compared by the validator, by the same rule', async () => {
    await db.execute(sql`INSERT INTO imago_drive_access ("userId", "driveId", enabled) VALUES (${owner.id}, ${FIXTURES.drives.shared.id}, FALSE)`);
    const manifest = await exportBundle();
    const files = path.join(tmpDir, 'source-files');
    const { tableResults } = await validateData(db as unknown as DbClient, db as unknown as DbClient, {
      sourceDatabaseUrl: getTestDatabaseUrl(),
      targetDatabaseUrl: getTestDatabaseUrl(),
      userIds: [owner.id, member.id],
      sourceFileStoragePath: files,
      targetFileStoragePath: files,
    });
    const compared = Object.fromEntries(tableResults.map((r) => [r.table, r.sourceCount]));
    const { tableCounts } = manifest;
    expect(tableCounts).toMatchObject({ drives: 2, userBuiltinAgents: 1, conversationMoves: 1, imagoDriveAccess: 1 });
    expect(compared).toMatchObject({
      drives: tableCounts.drives,
      imago_drive_access: tableCounts.imagoDriveAccess,
      pages: tableCounts.pages,
      user_builtin_agents: tableCounts.userBuiltinAgents,
      conversations: tableCounts.conversations,
      conversation_moves: tableCounts.conversationMoves,
      messages: tableCounts.messages,
      favorites: tableCounts.favorites,
    });
  });
});
