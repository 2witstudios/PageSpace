/**
 * Art 15: the subject's PERSONAL saved tools (`callable_tools` + `callable_tool_versions`)
 * reach their export with every published code snapshot, against a REAL Postgres. A drive's
 * tools and another user's tools stay out, and a version's code survives its page.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { inArray } from 'drizzle-orm';
import { db } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { callableTools, callableToolVersions } from '@pagespace/db/schema/callable-tools';
import { factories } from '@pagespace/db/test/factories';
import { collectUserSavedTools } from '../gdpr-export';

const seeded: string[] = [];
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

const version = (toolId: string, n: number, code: string) => ({
  toolId, version: n, runtime: 'python', code, codeSha256: `sha${n}`,
  inputSchema: { type: 'object', properties: {} }, sourcePageId: null,
});

describe('collectUserSavedTools', () => {
  it('should export the subject\'s personal tools with every version, and no drive or other-user tool', async () => {
    const subject = await factories.createUser();
    const other = await factories.createUser();
    seeded.push(subject.id, other.id);
    const drive = await factories.createDrive(subject.id);

    const [mine] = await db.insert(callableTools).values({
      userId: subject.id, createdById: subject.id, name: 'dedupe_leads', description: 'Dedupe', currentVersion: 2, accounts: ['acct_billing'],
    }).returning();
    const [driveTool] = await db.insert(callableTools).values({
      driveId: drive.id, createdById: subject.id, name: 'drive_tool', description: 'Drive', currentVersion: 1,
    }).returning();
    const [theirs] = await db.insert(callableTools).values({
      userId: other.id, createdById: other.id, name: 'not_yours', description: 'Theirs', currentVersion: 1,
    }).returning();
    await db.insert(callableToolVersions).values([
      version(mine.id, 1, 'print("v1")'),
      version(mine.id, 2, 'print("v2")'),
      version(driveTool.id, 1, 'print("drive")'),
      version(theirs.id, 1, 'print("theirs")'),
    ]);

    const exported = await collectUserSavedTools(db, subject.id);

    expect(exported.map((t) => [t.name, t.accounts])).toEqual([['dedupe_leads', ['acct_billing']]]);
    expect(exported[0].versions.map((v) => [v.version, v.code])).toEqual([[1, 'print("v1")'], [2, 'print("v2")']]);
    expect(JSON.stringify(exported)).not.toContain('print("drive")');
    expect(JSON.stringify(exported)).not.toContain('print("theirs")');
  });
});
