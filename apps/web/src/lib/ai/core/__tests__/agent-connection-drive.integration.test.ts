// @vitest-environment node
/**
 * Which integration connections an agent page acts through once it is in another drive — REAL Postgres, the resolver
 * every page-agent run asks.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { integrationConnections, integrationProviders, integrationToolGrants } from '@pagespace/db/schema/integrations';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { resolvePageAgentIntegrationTools } from '../integration-tool-resolver';

const created = { userIds: [] as string[], driveIds: [] as string[], providerIds: [] as string[] };
let dbAvailable = false;
let w: { owner: string; from: string; to: string; agent: string; ofDrive: string; ofPerson: string };

const provider = async (slug: string) => {
  const [row] = await db.insert(integrationProviders).values({
    slug, name: slug, providerType: 'custom',
    config: {
      id: slug, name: slug, authMethod: { type: 'none' }, baseUrl: 'https://example.test',
      tools: [{ id: 'read', name: 'Read', description: 'Read', category: 'read', inputSchema: { type: 'object', properties: {} }, execution: { type: 'http', config: { method: 'GET', pathTemplate: '/' } } }],
    },
  }).returning();
  created.providerIds.push(row.id);
  return row.id;
};
const connection = async (scope: { driveId: string } | { userId: string }, name: string) =>
  (await db.insert(integrationConnections).values({ ...scope, providerId: await provider(`${name}-${createId()}`), name, status: 'active' }).returning())[0].id;
/** The names of the connections whose tools a run of the agent is offered. */
const tools = async () => Object.keys(await resolvePageAgentIntegrationTools({
  agentId: w.agent, actor: credentialActor(w.owner, null), driveId: await driveOf(w.agent), currentTools: {},
})).map((name) => name.split('__')[1].split('-')[0]);
const driveOf = async (pageId: string) => (await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)))[0].driveId;

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('agent-connection-drive.integration.test.ts', error);
  }
});

beforeEach(async () => {
  if (!dbAvailable) return;
  const owner = (await factories.createUser()).id;
  created.userIds.push(owner);
  const from = (await factories.createDrive(owner)).id;
  const to = (await factories.createDrive(owner)).id;
  created.driveIds.push(from, to);
  const agent = (await factories.createPage(from, { title: 'Agent', type: 'AI_CHAT' })).id;
  const ofDrive = await connection({ driveId: from }, 'ofdrive');
  const ofPerson = await connection({ userId: owner }, 'ofperson');
  await db.insert(integrationToolGrants).values([{ agentId: agent, connectionId: ofDrive }, { agentId: agent, connectionId: ofPerson }]);
  w = { owner, from, to, agent, ofDrive, ofPerson };
});

afterEach(async () => {
  if (created.driveIds.length) await deleteDrives(inArray(drives.id, created.driveIds.splice(0)));
  if (created.providerIds.length) await db.delete(integrationProviders).where(inArray(integrationProviders.id, created.providerIds.splice(0)));
});
afterAll(async () => {
  if (created.userIds.length) await db.delete(users).where(inArray(users.id, created.userIds));
});

/** Puts the page in the other drive and nothing else, so the run-time answer stands alone. */
const putElsewhere = () => db.update(pages).set({ driveId: w.to }).where(eq(pages.id, w.agent));
const join = (driveId: string) => db.insert(driveAgentMembers).values({ driveId, agentPageId: w.agent, role: 'MEMBER', addedBy: w.owner });

describe('the connections an agent page acts through', () => {
  it('in its own drive, should be the drive\'s and the person\'s', async () => {
    expect(await tools()).toEqual(['ofdrive', 'ofperson']);
  });

  it('in another drive, should be the person\'s only', async () => {
    await putElsewhere();
    expect(await tools()).toEqual(['ofperson']);
  });

  it('in another drive but a member of the first, should be both', async () => {
    await putElsewhere();
    await join(w.from);
    expect(await tools()).toEqual(['ofdrive', 'ofperson']);
  });

  it('should include those of the drive it is in now once granted there', async () => {
    await putElsewhere();
    await db.insert(integrationToolGrants).values({ agentId: w.agent, connectionId: await connection({ driveId: w.to }, 'ofnewdrive') });
    expect(await tools()).toEqual(['ofnewdrive', 'ofperson']);
  });
});
