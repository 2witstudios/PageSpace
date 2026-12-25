// @vitest-environment node
/** The `drive_id` the API answers for a chat. Requires DATABASE_URL → a migrated Postgres. */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives } from '@pagespace/db/schema/core';
import { conversations } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { sessionRepository } from '@/lib/repositories/session-repository';
import { GET as listChats } from '@/app/api/v1/conversations/route';
import { GET as readChat } from '@/app/api/v1/conversations/[id]/route';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { conversationDriveIds } from '../conversation-drive';

const userIds: string[] = [];

async function personWithDrive() {
  const user = await factories.createUser();
  userIds.push(user.id);
  const drive = await factories.createDrive(user.id);
  return { userId: user.id, actor: credentialActor(user.id, null), driveId: drive.id, pageId: (await factories.createPage(drive.id, { type: 'AI_CHAT' })).id };
}
const row = (type: string, contextId: string | null) => ({ id: createId(), type, contextId });

beforeAll(ensureTestDb);
afterEach(async () => {
  await deleteDrives(inArray(drives.ownerId, userIds));
  await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

describe('conversationDriveIds', () => {
  it("answers a page chat's drive, a thread's own drive, and null for a chat on no page", async () => {
    const { actor, driveId, pageId } = await personWithDrive();
    const [page, client, drive, global] = [row('page', pageId), row('client', driveId), row('drive', driveId), row('global', null)];
    const found = await conversationDriveIds(actor, [page, client, drive, global]);
    expect([page, client, drive, global].map(({ id }) => found.get(id))).toEqual([driveId, driveId, driveId, null]);
  });

  it('answers null, and neither the page nor its drive, for a page the caller cannot view or that is gone', async () => {
    const { actor } = await personWithDrive();
    const { pageId } = await personWithDrive();
    const [foreign, gone] = [row('page', pageId), row('page', createId())];
    const found = await conversationDriveIds(actor, [foreign, gone]);
    expect([found.get(foreign.id), found.get(gone.id)]).toEqual([null, null]);
  });
});

describe('the public chat routes', () => {
  it("answer a page chat's drive, in the list and for one chat, and null once its owner cannot view the page", async () => {
    const { userId, driveId, pageId } = await personWithDrive();
    const { pageId: foreignPageId } = await personWithDrive();
    const own = { id: createId(), userId, type: 'page', contextId: pageId };
    const lost = { id: createId(), userId, type: 'page', contextId: foreignPageId };
    await db.insert(conversations).values([own, lost]);
    const token = `mcp_${randomBytes(24).toString('hex')}`;
    await sessionRepository.createMcpTokenWithDriveScopes({ userId, tokenHash: hashToken(token), tokenPrefix: token.slice(0, 12), name: 'drive-id', isScoped: false, drives: [] });
    const request = () => new Request('http://localhost/api/v1/conversations', { headers: { authorization: `Bearer ${token}` } });

    const listed = (await (await listChats(request())).json()).data as Array<{ id: string; drive_id: string | null }>;
    expect(new Map(listed.map((chat) => [chat.id, chat.drive_id]))).toEqual(new Map([[own.id, driveId], [lost.id, null]]));

    const one = async (id: string) => (await (await readChat(request(), { params: Promise.resolve({ id }) })).json()).drive_id;
    expect([await one(own.id), await one(lost.id)]).toEqual([driveId, null]);
  });
});
