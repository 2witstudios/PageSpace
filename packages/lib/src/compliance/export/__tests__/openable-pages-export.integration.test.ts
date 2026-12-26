/**
 * The account export lists the pages the subject can open, against PostgreSQL.
 *
 * One drive holds an open page, a private page, a role-hidden page and a trashed page, each with a document, a sheet and
 * a tag. Every page carries its own marker word in its title, content, cells and tags, and each case searches the WHOLE
 * bundle, native and portable, for the markers, so a category nobody thought of still fails the test.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { inArray } from 'drizzle-orm';
import { db } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages, tags } from '@pagespace/db/schema/core';
import { contentTags } from '@pagespace/db/schema/content-tags';
import { sheetRows, sheetTabs } from '@pagespace/db/schema/sheets';
import { driveRoles } from '@pagespace/db/schema/members';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { directMessages, dmConversations } from '@pagespace/db/schema/social';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { notifications } from '@pagespace/db/schema/notifications';
import { taskItems, taskLists } from '@pagespace/db/schema/tasks';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { files } from '@pagespace/db/schema/storage';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { credentialActor } from '../../../permissions/access-actor';
import * as orgMembership from '../../../permissions/org-drive-membership';
import { collectAllUserData, collectUserDrives, collectUserPages } from '../gdpr-export';
import { buildExportManifest, buildNativeExportFiles, buildPortableExportFiles } from '../export-format';
import { credentialExportGate, OPERATOR_EXPORT_GATE, type ExportSignInGate } from '../export-sign-in-gate';

const KINDS = ['open', 'private', 'role', 'trashed'] as const;
type Kind = (typeof KINDS)[number];
const MARK: Record<Kind, string> = { open: 'zopenz', private: 'zprivatez', role: 'zrolez', trashed: 'ztrashedz' };

const created = { users: [] as string[], drives: [] as string[], orgs: [] as string[] };

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (created.users.length) await db.delete(activityLogs).where(inArray(activityLogs.userId, created.users));
  if (created.drives.length) await deleteDrives(inArray(drives.id, created.drives.splice(0)));
  if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs.splice(0)));
  if (created.users.length) await db.delete(users).where(inArray(users.id, created.users.splice(0)));
});

async function person() {
  const user = await factories.createUser();
  created.users.push(user.id);
  return user;
}

const pageOf = (kind: Kind) => ({ isPrivate: kind === 'private', isTrashed: kind === 'trashed' });

async function seedDrive(driveOverrides: Parameters<typeof factories.createDrive>[1] = {}) {
  const owner = await person();
  const drive = await factories.createDrive(owner.id, driveOverrides);
  created.drives.push(drive.id);

  const docs = {} as Record<Kind, string>;
  const sheets = {} as Record<Kind, string>;
  for (const kind of KINDS) {
    const doc = await factories.createPage(drive.id, { ...pageOf(kind), title: `${MARK[kind]} doc`, content: `${MARK[kind]} body` });
    const sheet = await factories.createPage(drive.id, { ...pageOf(kind), type: 'SHEET', title: `${MARK[kind]} sheet`, content: '' });
    const tabId = createId();
    await db.insert(sheetTabs).values({ id: tabId, pageId: sheet.id, tabIndex: 0, name: `${MARK[kind]} tab`, rowCount: 1, columnCount: 1 });
    await db.insert(sheetRows).values({ tabId, pageId: sheet.id, rowIndex: 0, cells: { A: { raw: `${MARK[kind]} cell`, value: `${MARK[kind]} cell` } } as never });
    docs[kind] = doc.id;
    sheets[kind] = sheet.id;
  }

  const seePages = { canView: true, canEdit: false, canShare: false };
  const [role] = await db.insert(driveRoles).values({
    driveId: drive.id, name: 'Reader', updatedAt: new Date(), driveWidePermissions: seePages,
    permissions: Object.fromEntries([docs.role, sheets.role].map((id) => [id, { canView: false, canEdit: false, canShare: false }])),
  }).returning();
  return { owner, drive, docs, sheets, role };
}
type Seed = Awaited<ReturnType<typeof seedDrive>>;

/** A tag by the subject on each document, quoting its text. */
async function tagEverything(s: Seed, userId: string) {
  for (const kind of KINDS) {
    const tagId = createId();
    await db.insert(tags).values({ id: tagId, driveId: s.drive.id, name: `${MARK[kind]} tag`, normalizedKey: `${MARK[kind]}-${tagId}`, createdBy: s.owner.id, updatedAt: new Date() });
    await db.insert(contentTags).values({
      tagId, pageId: s.docs[kind], targetKind: 'text', source: 'user', createdBy: userId, anchorStatus: 'exact', updatedAt: new Date(),
      anchor: { v: 1, exact: `${MARK[kind]} quote`, prefix: '', suffix: '', start: 0, end: 5, revision: 1, textHash: 'deadbeefdeadbeef' },
    });
  }
}

async function exportFor(userId: string, gate: ExportSignInGate = credentialExportGate(credentialActor(userId, null))) {
  const data = await collectAllUserData(db, userId, gate);
  if (!data) throw new Error('subject not found');
  const native = buildNativeExportFiles(data);
  const portable = buildPortableExportFiles(data);
  const manifest = buildExportManifest(native, { exportedAt: new Date(), format: 'native', withheld: data.withheld });
  return { data, manifest, texts: { native: JSON.stringify(native), portable: JSON.stringify(portable), raw: JSON.stringify(data) } };
}
type Exported = Awaited<ReturnType<typeof exportFor>>;

function expectKinds(out: Exported, s: Seed, carried: readonly Kind[]) {
  for (const [format, text] of Object.entries(out.texts)) {
    for (const kind of KINDS) expect(text.includes(MARK[kind]), `${format}: ${kind}`).toBe(carried.includes(kind));
  }
  const inDrive = out.data.pages.filter((p) => p.driveId === s.drive.id).map((p) => p.id);
  expect(inDrive.sort()).toEqual(carried.flatMap((kind) => [s.docs[kind], s.sheets[kind]]).sort());
  expect(out.data.sheets.map((t) => t.pageId).sort()).toEqual(carried.map((kind) => s.sheets[kind]).sort());
  for (const [file, rows] of [['pages.json', out.data.pages], ['sheets.json', out.data.sheets], ['content-tags.json', out.data.contentTags]] as const) {
    expect(out.manifest.files.find((f) => f.name === file)?.recordCount).toBe(rows.length);
  }
}

describe('the account export lists the pages the subject can open', () => {
  it('gives the drive owner every page, sheet and tag, the trash included', async () => {
    const s = await seedDrive();
    await tagEverything(s, s.owner.id);
    const out = await exportFor(s.owner.id);
    expectKinds(out, s, KINDS);
    expect(out.data.contentTags).toHaveLength(4);
  });

  it('gives a drive admin every page, sheet and tag, the trash included', async () => {
    const s = await seedDrive();
    const admin = await person();
    await factories.createDriveMember(s.drive.id, admin.id, { role: 'ADMIN' });
    await tagEverything(s, admin.id);
    const out = await exportFor(admin.id);
    expectKinds(out, s, KINDS);
    expect(out.data.contentTags).toHaveLength(4);
  });

  it.each([['their own download', undefined], ['the operator bundle', OPERATOR_EXPORT_GATE]] as const)(
    'gives a member the pages their role can open, in %s',
    async (_name, gate) => {
      const s = await seedDrive();
      const member = await person();
      await factories.createDriveMember(s.drive.id, member.id, { role: 'MEMBER', customRoleId: s.role.id });
      await tagEverything(s, member.id);
      const out = await exportFor(member.id, gate);
      expectKinds(out, s, ['open']);
      expect(out.data.contentTags.map((t) => t.pageId)).toEqual([s.docs.open]);
    },
  );

  it('gives a member without a custom role the pages that are not private', async () => {
    const s = await seedDrive();
    const member = await person();
    await factories.createDriveMember(s.drive.id, member.id);
    await tagEverything(s, member.id);
    expectKinds(await exportFor(member.id), s, ['open', 'role']);
  });

  it('gives a member a private page shared with them, until the grant expires', async () => {
    const s = await seedDrive();
    const [member, late] = [await person(), await person()];
    for (const [who, expiresAt] of [[member, null], [late, new Date(Date.now() - 60_000)]] as const) {
      await factories.createDriveMember(s.drive.id, who.id, { customRoleId: s.role.id });
      await factories.createPagePermission(s.docs.private, who.id, { canView: true, expiresAt });
    }
    const [shared, expired] = [await exportFor(member.id), await exportFor(late.id)];
    expect(shared.data.pages.map((p) => p.id).sort()).toEqual([s.docs.open, s.sheets.open, s.docs.private].sort());
    for (const [format, text] of Object.entries(shared.texts)) {
      expect(text, format).toContain(`${MARK.private} body`);
      // The grant is for the document, not for the sheet beside it.
      expect(text, format).not.toContain(`${MARK.private} sheet`);
      expect(text, format).not.toContain(`${MARK.private} cell`);
    }
    expectKinds(expired, s, ['open']);
  });

  it('gives an invited person nothing of a drive they have not joined', async () => {
    const s = await seedDrive({ name: 'zdrivez' });
    const invited = await person();
    await factories.createDriveMember(s.drive.id, invited.id, { acceptedAt: null });
    await tagEverything(s, invited.id);
    const out = await exportFor(invited.id);
    expectKinds(out, s, []);
    expect(out.data.drives).toEqual([]);
    expect(out.texts.raw).not.toContain('zdrivez');
  });

  it('gives a guest nothing of the drive, as a guest is not a member', async () => {
    const s = await seedDrive();
    const guest = await person();
    await factories.createDriveMember(s.drive.id, guest.id, { role: 'GUEST' });
    await factories.createPagePermission(s.docs.open, guest.id, { canView: true });
    const out = await exportFor(guest.id);
    expectKinds(out, s, []);
    expect(out.data.drives).toEqual([]);
  });

  it('follows org membership: an org admin who joined has the trash, a former org member has nothing', async () => {
    const lead = await person();
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `nw-${createId()}`, ownerId: lead.id }).returning();
    created.orgs.push(org.id);
    const s = await seedDrive({ orgId: org.id, orgVisibility: 'OPEN' });
    const [orgAdmin, former] = [await person(), await person()];
    await db.insert(orgMembers).values({ orgId: org.id, userId: orgAdmin.id, role: 'ADMIN' });
    await factories.createDriveMember(s.drive.id, orgAdmin.id, { source: 'org' });
    await factories.createDriveMember(s.drive.id, former.id, { source: 'org' });

    const admin = await exportFor(orgAdmin.id);
    expect(admin.data.pages.map((p) => p.id)).toEqual(expect.arrayContaining(KINDS.map((k) => s.docs[k])));
    const gone = await exportFor(former.id);
    expectKinds(gone, s, []);
    expect(gone.data.drives).toEqual([]);
  });

  it('reads access in batches, so a drive larger than one batch is complete', async () => {
    const owner = await person();
    const drive = await factories.createDrive(owner.id);
    created.drives.push(drive.id);
    const member = await person();
    await factories.createDriveMember(drive.id, member.id);
    await db.insert(pages).values(Array.from({ length: 1100 }, (_, i) => ({
      id: createId(), driveId: drive.id, title: `p${i}`, type: 'DOCUMENT' as const, content: 'x', position: i, isPrivate: i % 2 === 1, updatedAt: new Date(),
    })));
    expect(await collectUserPages(db, member.id)).toHaveLength(550);
    expect(await collectUserPages(db, owner.id)).toHaveLength(1100);
  });

  it('fails when the access check fails', async () => {
    const lead = await person();
    const [org] = await db.insert(organizations).values({ name: 'Northwind', slug: `nw-${createId()}`, ownerId: lead.id }).returning();
    created.orgs.push(org.id);
    const s = await seedDrive({ orgId: org.id, orgVisibility: 'OPEN' });
    const member = await person();
    await db.insert(orgMembers).values({ orgId: org.id, userId: member.id, role: 'MEMBER' });
    await factories.createDriveMember(s.drive.id, member.id, { source: 'org' });
    const [membership] = await collectUserDrives(db, member.id);
    expect(membership.id).toBe(s.drive.id);

    // The page check resolves org membership; the drive list before it did too, so only later calls fail.
    const resolve = orgMembership.resolveEffectiveDriveMemberships;
    let calls = 0;
    vi.spyOn(orgMembership, 'resolveEffectiveDriveMemberships').mockImplementation(async (...args) => {
      calls += 1;
      if (calls > 1) throw new Error('membership read failed');
      return resolve(...args);
    });
    await expect(exportFor(member.id)).rejects.toThrow('membership read failed');
  });
});

describe('what the subject wrote or received', () => {
  /** A member with a row of every kind on the open page and on the private one. */
  async function busyMember() {
    const s = await seedDrive();
    const member = await person();
    await factories.createDriveMember(s.drive.id, member.id, { customRoleId: s.role.id });
    return { s, member };
  }

  it('keeps every message, file, activity entry, task list and notification, and leaves out the text of pages they cannot open', async () => {
    const { s, member } = await busyMember();
    const other = await person();

    for (const kind of ['open', 'private'] as const) {
      const pageId = s.docs[kind];
      await db.insert(channelMessages).values({ pageId, userId: member.id, content: `my channel words ${kind}` });
      const conversationId = createId();
      await db.insert(conversations).values({ id: conversationId, userId: member.id, type: 'page', contextId: pageId, updatedAt: new Date() });
      await db.insert(messages).values({ id: createId(), conversationId, userId: member.id, role: 'user', content: `my chat words ${kind}` });
      await db.insert(files).values({ id: `mine-${kind}-${createId()}`, driveId: s.drive.id, sizeBytes: 1, createdBy: member.id });
      await db.insert(activityLogs).values({
        userId: member.id, operation: 'update', resourceType: 'page', resourceId: pageId, driveId: s.drive.id, pageId, metadata: { taskTitle: `${MARK[kind]} title` },
      });
      await db.insert(notifications).values({
        userId: member.id, type: 'MENTION', title: 'You were mentioned', message: `Someone mentioned you in "${MARK[kind]} doc"`, pageId, driveId: s.drive.id, metadata: { pageTitle: `${MARK[kind]} doc` },
      });
      await db.insert(taskLists).values({ userId: member.id, pageId, title: `${MARK[kind]} list` });
    }
    // The open list holds one task they can open and one they cannot.
    const task = await factories.createPage(s.drive.id, { type: 'TASK_LIST', parentId: s.docs.open, title: 'visible task' });
    const hiddenTask = await factories.createPage(s.drive.id, { type: 'TASK_LIST', parentId: s.docs.open, title: 'zprivatez task', isPrivate: true });
    await db.insert(taskItems).values([task, hiddenTask].map((page) => ({ userId: s.owner.id, pageId: page.id })));

    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: member.id, type: 'global', updatedAt: new Date() });
    await db.insert(agentWakeups).values({
      userId: member.id, conversationId, driveId: s.drive.id, kind: 'watch', prompt: 'my watch',
      watch: { pageIds: [s.docs.open, s.docs.private], targetTitles: ['zopenz doc', 'zprivatez doc'] },
    });

    const [participant1Id, participant2Id] = [member.id, other.id].sort();
    const [dm] = await db.insert(dmConversations).values({ participant1Id, participant2Id, updatedAt: new Date() }).returning();
    await db.insert(directMessages).values([
      { conversationId: dm.id, senderId: member.id, content: 'sent and deleted', isActive: false, deletedAt: new Date() },
      { conversationId: dm.id, senderId: other.id, content: 'received' },
      { conversationId: dm.id, senderId: other.id, content: 'zwithdrawnz', isActive: false, deletedAt: new Date() },
    ]);

    const { data, texts } = await exportFor(member.id);

    expect(data.messages.map((m) => m.content).sort()).toEqual([
      'my channel words open', 'my channel words private', 'my chat words open', 'my chat words private', 'received', 'sent and deleted',
    ]);
    expect(data.files).toHaveLength(2);
    expect(data.activity.find((a) => a.resourceId === s.docs.open)?.metadata).toEqual({ taskTitle: 'zopenz title' });
    expect(data.activity.find((a) => a.resourceId === s.docs.private)).toMatchObject({ operation: 'update', metadata: null });
    expect(data.notifications.map((n) => n.message).sort()).toEqual(['Someone mentioned you in "zopenz doc"', null]);
    expect(data.notifications.every((n) => n.title === 'You were mentioned')).toBe(true);
    expect(data.tasks.map((t) => t.listTitle)).toEqual(expect.arrayContaining(['zopenz list', null]));
    expect(data.tasks.flatMap((t) => t.items.map((i) => i.title))).toEqual(['visible task']);
    expect(data.agentWakeups[0]).toMatchObject({ prompt: 'my watch', watch: { pageIds: [s.docs.open, s.docs.private], targetTitles: ['zopenz doc', s.docs.private] } });

    for (const [format, text] of Object.entries(texts)) {
      expect(text, format).not.toContain(MARK.private);
      expect(text, format).not.toContain('zwithdrawnz');
    }
  });

  it('keeps the activity of a page that no longer exists whole', async () => {
    const { s, member } = await busyMember();
    await db.insert(activityLogs).values({ userId: member.id, operation: 'delete', resourceType: 'page', resourceId: createId(), driveId: s.drive.id, metadata: { reason: 'cleanup' } });
    expect((await exportFor(member.id)).data.activity[0].metadata).toEqual({ reason: 'cleanup' });
  });

  it('carries the memory profile from pages the subject can open', async () => {
    const { s, member } = await busyMember();
    const home = await factories.createDrive(member.id);
    created.drives.push(home.id);
    const rules = await factories.createPage(home.id, { title: 'Rules', content: 'my rules' });
    await db.insert(userPersonalization).values({ userId: member.id, bioPageId: s.docs.private, rulesPageId: rules.id });
    const { data } = await exportFor(member.id);
    expect(data.personalization).toMatchObject({ bio: null, rules: 'my rules' });
  });
});
