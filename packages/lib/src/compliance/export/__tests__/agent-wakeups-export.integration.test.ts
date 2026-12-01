/**
 * Art 15: the subject's scheduled wakeups and watches (`agent_wakeups`) reach
 * their export, against a REAL Postgres, and the buffered snapshots of OTHER
 * people's activity stay out of it.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { inArray } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { factories } from '@pagespace/db/test/factories';
import { collectUserAgentWakeups } from '../gdpr-export';

const seeded: string[] = [];
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});

describe('collectUserAgentWakeups', () => {
  it('should export the subject\'s wakeups and watches, and only theirs, without other people\'s buffered changes', async () => {
    const subject = await factories.createUser();
    const other = await factories.createUser();
    seeded.push(subject.id, other.id);
    const drive = await factories.createDrive(subject.id);
    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Imago' });
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, userId: subject.id, type: 'page', contextId: agent.id, updatedAt: new Date() });
    const otherConversation = createId();
    await db.insert(conversations).values({ id: otherConversation, userId: other.id, type: 'page', contextId: agent.id, updatedAt: new Date() });
    await db.insert(agentWakeups).values([
      { userId: subject.id, agentPageId: agent.id, conversationId, driveId: drive.id, kind: 'at', prompt: 'Check the deploy', fireAt: new Date(Date.now() + 3600_000) },
      {
        userId: subject.id, agentPageId: agent.id, conversationId, driveId: drive.id, kind: 'watch', prompt: 'Watch the roadmap', status: 'cancelled',
        watch: { pageIds: ['p1'], targetTitles: ['Roadmap'] },
        pendingChanges: [{ at: 'x', actor: 'Someone Else', operation: 'update', pageId: 'p1', title: 'Roadmap' }],
      },
      { userId: other.id, agentPageId: agent.id, conversationId: otherConversation, driveId: drive.id, kind: 'at', prompt: 'Not yours', fireAt: new Date(Date.now() + 3600_000) },
    ]);

    const exported = await collectUserAgentWakeups(db, subject.id);

    expect(exported.map((w) => w.prompt).sort()).toEqual(['Check the deploy', 'Watch the roadmap']);
    expect(exported.find((w) => w.kind === 'watch')).toMatchObject({ status: 'cancelled', watch: { pageIds: ['p1'], targetTitles: ['Roadmap'] } });
    expect(JSON.stringify(exported)).not.toContain('Someone Else');
  });
});
