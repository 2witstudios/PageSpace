// @vitest-environment node
/**
 * A restored page is as private as the backup says, and private when the backup doesn't say — REAL Postgres, the real
 * restore route and permission code. Only blob storage is faked.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { pagePermissions } from '@pagespace/db/schema/members';
import { driveBackupPages } from '@pagespace/db/schema/versioning';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import type { AuthResult } from '@/lib/auth';

const blobs = vi.hoisted(() => new Map<string, string>());
const caller = vi.hoisted(() => ({ auth: null as unknown }));

vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  authenticateRequestWithOptions: vi.fn(async () => caller.auth),
}));
vi.mock('@pagespace/lib/audit/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/audit/audit-log')>()),
  auditRequest: vi.fn(),
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async (
    input: { pageId: string; driveId: string; content: string; pageRevision: number; stateHash?: string | null; source: 'system' | 'restore' },
    options?: { tx?: typeof db },
  ) => {
    const { pageVersions } = await import('@pagespace/db/schema/versioning');
    const { db: pool } = await import('@pagespace/db/db');
    const ref = `test:${input.pageId}:${blobs.size}`;
    blobs.set(ref, input.content);
    const [version] = await (options?.tx ?? pool).insert(pageVersions).values({
      pageId: input.pageId,
      driveId: input.driveId,
      source: input.source,
      contentRef: ref,
      contentSize: input.content.length,
      stateHash: input.stateHash,
      pageRevision: input.pageRevision,
    }).returning({ id: pageVersions.id });
    return { id: version.id, contentRef: ref };
  }),
}));
vi.mock('@pagespace/lib/services/page-content-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-content-store')>()),
  readPageContent: vi.fn(async (ref: string) => {
    const content = blobs.get(ref);
    if (content === undefined) throw new Error(`no blob ${ref}`);
    return content;
  }),
}));

import '@/lib/auth';
import { POST as restore } from '@/app/api/drives/[driveId]/backups/[backupId]/restore/route';
import { createDriveBackup } from '../drive-backup-service';

const session = (userId: string): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0 });

const created = { userIds: [] as string[], driveIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; member: string; guest: string; drive: string; open: string; closed: string };

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('backup-page-privacy.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  const [owner, member, guest] = [(await factories.createUser()).id, (await factories.createUser()).id, (await factories.createUser()).id];
  created.userIds.push(owner, member, guest);
  const drive = (await factories.createDrive(owner)).id;
  created.driveIds.push(drive);
  for (const userId of [member, guest]) await factories.createDriveMember(drive, userId, { role: 'MEMBER', acceptedAt: new Date() });
  const open = (await factories.createPage(drive, { title: 'Open', type: 'DOCUMENT', content: 'open' })).id;
  const closed = (await factories.createPage(drive, { title: 'Closed', type: 'DOCUMENT', content: 'closed', isPrivate: true })).id;
  await db.insert(pagePermissions).values({ pageId: closed, userId: guest, canView: true, grantedBy: owner });
  w = { owner, member, guest, drive, open, closed };
  caller.auth = session(owner);
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds.splice(0)));
});

const backUp = async (): Promise<string> => {
  const result = await createDriveBackup(w.drive, credentialActor(w.owner, null), {});
  expect(result).toMatchObject({ success: true, status: 'ready' });
  return result.backupId!;
};
const restoreBackup = async (backupId: string) => {
  const response = await restore(
    new Request(`http://localhost/api/drives/${w.drive}/backups/${backupId}/restore`, { method: 'POST' }),
    { params: Promise.resolve({ driveId: w.drive, backupId }) },
  );
  expect(response.status).toBe(200);
};
const isPrivate = async (pageId: string) =>
  (await db.select({ isPrivate: pages.isPrivate }).from(pages).where(eq(pages.id, pageId)))[0]?.isPrivate;
const canView = (userId: string, pageId: string) => canUserViewPage(credentialActor(userId, null), pageId);

describe('restoring a backup', () => {
  it('creates a page as private as it was', async () => {
    const backupId = await backUp();
    await db.delete(pages).where(inArray(pages.id, [w.open, w.closed]));
    await restoreBackup(backupId);

    expect(await isPrivate(w.closed)).toBe(true);
    expect(await isPrivate(w.open)).toBe(false);
    expect(await canView(w.member, w.closed)).toBe(false);
    expect(await canView(w.guest, w.closed)).toBe(true);
    expect(await canView(w.member, w.open)).toBe(true);
  });

  it('creates a page as private when the backup does not record it', async () => {
    const backupId = await backUp();
    await db.update(driveBackupPages).set({ isPrivate: null }).where(eq(driveBackupPages.backupId, backupId));
    await db.delete(pages).where(inArray(pages.id, [w.open, w.closed]));
    await restoreBackup(backupId);

    expect(await isPrivate(w.closed)).toBe(true);
    expect(await isPrivate(w.open)).toBe(true);
    expect(await canView(w.owner, w.open)).toBe(true);
  });

  it('puts back text from a private page as private', async () => {
    const backupId = await backUp();
    await db.update(pages).set({ isPrivate: false, content: 'rewritten', stateHash: 'later' }).where(eq(pages.id, w.closed));
    await restoreBackup(backupId);

    expect(await isPrivate(w.closed)).toBe(true);
    expect(await canView(w.member, w.closed)).toBe(false);
  });

  it('leaves a page private that was made private since', async () => {
    const backupId = await backUp();
    await db.update(pages).set({ isPrivate: true, content: 'rewritten', stateHash: 'later' }).where(eq(pages.id, w.open));
    await restoreBackup(backupId);

    expect(await isPrivate(w.open)).toBe(true);
  });
});
