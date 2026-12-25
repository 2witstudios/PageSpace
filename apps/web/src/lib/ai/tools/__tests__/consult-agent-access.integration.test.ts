// @vitest-environment node
/** Which agents a person may consult from a drive they are in, against PostgreSQL. */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
// The tool registry loads first, as the app's agent routes do.
import '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { canActorConsultAgent } from '../actor-permissions';
import { executeAskAgent } from '../agent-communication-tools';

const createdUsers: string[] = [];

/** A drive with a member in it, and agents that are all members of the drive: three at home there, one from elsewhere. */
async function fixture() {
  const [owner, admin, member, outsider] = await Promise.all([0, 1, 2, 3].map(() => factories.createUser()));
  createdUsers.push(owner.id, admin.id, member.id, outsider.id);
  const drive = await factories.createDrive(owner.id);
  const elsewhere = await factories.createDrive(owner.id);
  await factories.createDriveMember(drive.id, admin.id, { role: 'ADMIN' });
  await factories.createDriveMember(drive.id, member.id);
  const agent = (title: string, driveId: string, isPrivate: boolean) => factories.createPage(driveId, { title, type: 'AI_CHAT', content: '', isPrivate });
  const open = await agent('Open', drive.id, false);
  const closed = await agent('Closed', drive.id, true);
  const shared = await agent('Shared', drive.id, true);
  const guest = await agent('Guest', elsewhere.id, true);
  await db.insert(pagePermissions).values({ pageId: shared.id, userId: member.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: owner.id });
  await db.insert(driveAgentMembers).values([open, closed, shared, guest].map((page) => ({ driveId: drive.id, agentPageId: page.id, role: 'MEMBER' as const, addedBy: owner.id })));
  return { owner, admin, member, outsider, drive, agents: { open, closed, shared, guest } };
}

const contextFor = (userId: string, driveId: string) => ({
  userId, accessActor: credentialActor(userId, null), timezone: 'UTC', locationContext: { currentDrive: { id: driveId, name: 'Drive', slug: 'drive' } },
}) as ToolExecutionContext;

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for this integration suite');
});
afterEach(async () => {
  if (createdUsers.length) await db.delete(users).where(inArray(users.id, createdUsers.splice(0)));
});

describe('consulting an agent', () => {
  it('a member consults the agents they can view and the drive\'s guest agents', async () => {
    const f = await fixture();
    const allowed = async (userId: string) => {
      const context = contextFor(userId, f.drive.id);
      const names = Object.keys(f.agents) as (keyof typeof f.agents)[];
      const answers = await Promise.all(names.map((name) => canActorConsultAgent(context, f.agents[name].id, f.drive.id)));
      // The engine passes no drive and reads it from the context; both forms answer the same.
      expect(await Promise.all(names.map((name) => canActorConsultAgent(context, f.agents[name].id)))).toEqual(answers);
      return names.filter((_, index) => answers[index]);
    };
    expect(await allowed(f.member.id)).toEqual(['open', 'shared', 'guest']);
    expect(await allowed(f.owner.id)).toEqual(['open', 'closed', 'shared', 'guest']);
    expect(await allowed(f.admin.id)).toEqual(['open', 'closed', 'shared', 'guest']);
    expect(await allowed(f.outsider.id)).toEqual([]);
  });

  it('follows the agent when it moves between drives', async () => {
    const f = await fixture();
    const context = contextFor(f.member.id, f.drive.id);
    await db.update(pages).set({ driveId: f.drive.id }).where(eq(pages.id, f.agents.guest.id));
    expect(await canActorConsultAgent(context, f.agents.guest.id)).toBe(false);
  });

  it('a refused consult answers as an unknown agent does', async () => {
    const f = await fixture();
    const errorFor = async (agentId: string) => {
      const result = await executeAskAgent({ agentPath: '/Agent', agentId, question: 'Hello?' }, { experimental_context: contextFor(f.member.id, f.drive.id) });
      expect(result.success).toBe(false);
      return JSON.stringify({ ...result, metadata: undefined }).replaceAll(agentId, 'ID');
    };
    expect(await errorFor(f.agents.closed.id)).toBe(await errorFor(createId()));
  });
});
