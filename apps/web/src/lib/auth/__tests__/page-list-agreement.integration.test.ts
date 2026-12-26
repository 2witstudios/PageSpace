// @vitest-environment node
/**
 * A drive's page list answers what the single-page check answers, page by page, for every kind of caller a search
 * serves: a person, a key, an agent and the AI's tools, under an org's sign-in, model and agent rules. Searches name
 * these lists in their queries. REAL Postgres, the real permission code.
 *
 * People's drive roles, private pages and shares are compared in packages/lib
 * (accessible-page-ids-agreement and open-drive-floor-resolvers); this file adds the callers and rules above them.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { driveAgentMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { getUserAccessiblePagesInDrive } from '@pagespace/lib/permissions/permissions';
import type { VerifiedAuthentication } from '@pagespace/lib/auth/authentication-evidence';
import { canPrincipalViewPage, type AuthResult } from '@/lib/auth';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { canActorViewPage, getActorAccessiblePagesInDrive } from '@/lib/ai/tools/actor-permissions';
import { viewablePageIdsInDrives } from '../viewable-pages';

const NAMES = ['open', 'open2', 'closed', 'closed2', 'channel', 'journal', 'trashed'] as const;
type Name = (typeof NAMES)[number];
type PageSet = Record<Name, string>;
const LIVE = NAMES.filter((name) => name !== 'trashed');
const NOT_CLOSED: Name[] = ['open', 'open2', 'channel', 'journal'];
const without = (names: Name[], ...left: Name[]) => names.filter((name) => !left.includes(name));

const ON = { canView: true, canEdit: false, canShare: false };
const OFF = { canView: false, canEdit: false, canShare: false };
const past = new Date(Date.now() - 3_600_000);
const MODEL = { provider: 'zai', model: 'z-ai/glm-5.3-flash' };
const passkey = (): VerifiedAuthentication => ({ authenticatedAtMs: Date.now(), assurance: 'user_verified_passkey' });

const created = { users: [] as string[], orgs: [] as string[], drives: [] as string[] };
let dbAvailable = false;

interface World {
  owner: string;
  member: string;
  /** Holds a live share of `closed`, an expired one of `closed2`, and no membership. */
  guest: string;
  /** Led by `owner`, in no org. */
  drive: string;
  pages: PageSet;
  /** An Open drive of an org that asks for a passkey sign-in; `member` is in the org. */
  orgDrive: string;
  orgPages: PageSet;
  /** An Open drive of an org that allows one model and no agents from other drives; `member` is in the org. */
  ruledDrive: string;
  ruledPages: PageSet;
  home: string;
}
let w: World;

async function user() {
  const { id } = await factories.createUser();
  created.users.push(id);
  return id;
}

async function drive(ownerId: string, overrides: Partial<typeof drives.$inferInsert> = {}): Promise<[string, PageSet]> {
  const { id } = await factories.createDrive(ownerId, overrides);
  created.drives.push(id);
  const of = async (values: Partial<typeof pages.$inferInsert>) => (await factories.createPage(id, values)).id;
  return [id, {
    open: await of({}),
    open2: await of({}),
    closed: await of({ isPrivate: true }),
    closed2: await of({ isPrivate: true }),
    channel: await of({ type: 'CHANNEL' }),
    journal: await of({}),
    trashed: await of({ isTrashed: true }),
  }];
}

async function org(ownerId: string, memberId: string, policies: Record<string, unknown>) {
  const [row] = await db.insert(organizations).values({ name: 'Org', slug: `org-${createId()}`, ownerId, policies }).returning();
  created.orgs.push(row.id);
  await db.insert(orgMembers).values([{ orgId: row.id, userId: ownerId, role: 'OWNER' }, { orgId: row.id, userId: memberId, role: 'MEMBER' }]);
  return row.id;
}

async function role(driveId: string, permissions: Record<string, typeof ON>, driveWidePermissions: typeof ON | null) {
  const [row] = await db.insert(driveRoles)
    .values({ driveId, name: `role-${createId()}`, permissions, driveWidePermissions, updatedAt: new Date() }).returning();
  return row.id;
}

type Membership = { role: 'ADMIN' | 'MEMBER' | null; customRoleId?: string };

const session = (userId: string, authentication: VerifiedAuthentication | null = null): AuthResult =>
  ({ tokenType: 'session', userId, sessionId: createId(), role: 'user', tokenVersion: 0, adminRoleVersion: 0, authentication });

async function key(userId: string, driveId: string, membership: Membership, authentication: VerifiedAuthentication | null = null): Promise<AuthResult> {
  const [token] = await db.insert(mcpTokens).values({ userId, tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true }).returning();
  await db.insert(mcpTokenDrives).values({ tokenId: token.id, driveId, ...membership });
  return { tokenType: 'mcp', userId, tokenId: token.id, allowedDriveIds: [driveId], role: 'user', tokenVersion: 0, adminRoleVersion: 0, authentication };
}

/** The tool context of a turn `userId` drives, through a key when one is given. */
const tools = (userId: string, more: Partial<ToolExecutionContext> = {}, authentication: VerifiedAuthentication | null = null): ToolExecutionContext =>
  ({ userId, accessActor: credentialActor(userId, authentication), ...more }) as ToolExecutionContext;
const throughKey = (auth: AuthResult): Partial<ToolExecutionContext> =>
  auth.tokenType === 'mcp' ? { mcpTokenId: auth.tokenId, mcpAllowedDriveIds: auth.allowedDriveIds } : {};
const asAgent = (agentPageId: string): Partial<ToolExecutionContext> => ({ chatSource: { type: 'page', agentPageId, agentTitle: 'Helper' } });

async function agent(homeDriveId: string, memberOf: string, membership: { role: 'ADMIN' | 'MEMBER'; customRoleId?: string }) {
  const { id } = await factories.createPage(homeDriveId, { type: 'AI_CHAT', title: 'Helper' });
  await db.insert(driveAgentMembers).values({ driveId: memberOf, agentPageId: id, addedBy: w.owner, ...membership });
  return id;
}

/** The list equals the pages the single check opens, and both are the pages named. */
async function expectAgreement(set: PageSet, listed: readonly string[], opens: (pageId: string) => Promise<boolean>, expected: Name[]) {
  const nameOf = new Map(Object.entries(set).map(([name, id]) => [id, name]));
  const single = (await Promise.all(LIVE.map(async (name) => ((await opens(set[name])) ? name : null)))).filter((name) => name !== null);
  expect(single.sort(), 'single-page check').toEqual([...expected].sort());
  // The in-drive id listing keeps an owner's trash, which every search leaves out itself.
  expect(listed.map((id) => nameOf.get(id)).filter((name) => name !== undefined && name !== 'trashed').sort(), 'list').toEqual(single);
}

async function expectRequest(auth: AuthResult, driveId: string, set: PageSet, expected: Name[]) {
  await expectAgreement(set, await viewablePageIdsInDrives(auth, [driveId]), (id) => canPrincipalViewPage(auth, id), expected);
  if (auth.tokenType !== 'session') return;
  const actor = credentialActor(auth.userId, auth.authentication ?? null);
  await expectAgreement(set, await getUserAccessiblePagesInDrive(actor, driveId), (id) => canPrincipalViewPage(auth, id), expected);
}

async function expectTools(context: ToolExecutionContext, driveId: string, set: PageSet, expected: Name[]) {
  const listed = (await getActorAccessiblePagesInDrive(context, driveId)).map((page) => page.id);
  await expectAgreement(set, listed, (id) => canActorViewPage(context, id), expected);
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
    dbAvailable = true;
  } catch (error) {
    requireDb('page-list-agreement.integration.test.ts', error);
    return;
  }
  const [owner, member, guest] = [await user(), await user(), await user()];
  const strictOrg = await org(owner, member, { requireStrongSignIn: true });
  const ruledOrg = await org(owner, member, { modelAllowlist: [MODEL.model], crossDriveAgents: false });
  const [driveId, set] = await drive(owner);
  const [orgDrive, orgPages] = await drive(owner, { orgId: strictOrg, orgVisibility: 'OPEN' });
  const [ruledDrive, ruledPages] = await drive(owner, { orgId: ruledOrg, orgVisibility: 'OPEN' });
  const [home] = await drive(owner);
  await factories.createDriveMember(driveId, member, { role: 'MEMBER', acceptedAt: new Date() });
  await factories.createPagePermission(set.closed, guest, { canView: true });
  await factories.createPagePermission(set.closed2, guest, { canView: true, expiresAt: past });
  // The journal of the personal drive restates content of the org that asks for a passkey.
  const dreamer = await factories.createPage(home, { type: 'AI_CHAT' });
  await db.insert(agentDreams).values({ agentPageId: dreamer.id, userId: owner, trigger: 'manual', status: 'succeeded', journalPageId: set.journal, orgIds: [strictOrg] });
  w = { owner, member, guest, drive: driveId, pages: set, orgDrive, orgPages, ruledDrive, ruledPages, home };
});

afterAll(async () => {
  if (!dbAvailable) return;
  if (created.drives.length) await deleteDrives(inArray(drives.id, created.drives));
  if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  if (created.users.length) await db.delete(users).where(inArray(users.id, created.users));
  const { pool } = await import('@pagespace/db/db');
  await pool.end();
});

/** Every person's request and the same person's AI tools. */
async function expectPerson(userId: string, authentication: VerifiedAuthentication | null, driveId: string, set: PageSet, expected: Name[]) {
  await expectRequest(session(userId, authentication), driveId, set, expected);
  await expectTools(tools(userId, {}, authentication), driveId, set, expected);
}

describe('a person', () => {
  it('opens what their membership or share opens', async () => {
    if (!dbAvailable) return;
    await expectPerson(w.owner, passkey(), w.drive, w.pages, [...LIVE]);
    await expectPerson(w.member, passkey(), w.drive, w.pages, NOT_CLOSED);
    await expectPerson(w.guest, null, w.drive, w.pages, ['closed']);
  });

  it('opens a memory page only with the sign-in its org asks for', async () => {
    if (!dbAvailable) return;
    await expectPerson(w.owner, null, w.drive, w.pages, without([...LIVE], 'journal'));
    await expectPerson(w.member, null, w.drive, w.pages, without(NOT_CLOSED, 'journal'));
  });

  it('opens an org drive only with the sign-in the org asks for', async () => {
    if (!dbAvailable) return;
    await expectPerson(w.member, passkey(), w.orgDrive, w.orgPages, NOT_CLOSED);
    await expectPerson(w.member, null, w.orgDrive, w.orgPages, []);
    await expectPerson(w.owner, null, w.orgDrive, w.orgPages, []);
  });
});

/** What each role opens in the personal drive, whoever holds it. */
const ROLES: Array<{ name: string; membership: () => Promise<{ role: 'ADMIN' | 'MEMBER'; customRoleId?: string }>; opens: Name[] }> = [
  { name: 'admin', membership: async () => ({ role: 'ADMIN' }), opens: [...LIVE] },
  { name: 'member', membership: async () => ({ role: 'MEMBER' }), opens: NOT_CLOSED },
  {
    name: 'a role that opens the drive, one private page and not one other page',
    membership: async () => ({ role: 'MEMBER', customRoleId: await role(w.drive, { [w.pages.closed]: ON, [w.pages.open]: OFF }, ON) }),
    opens: ['open2', 'closed', 'channel', 'journal'],
  },
  {
    name: 'a role that opens one page and closes the rest',
    membership: async () => ({ role: 'MEMBER', customRoleId: await role(w.drive, { [w.pages.open2]: ON }, OFF) }),
    opens: ['open2'],
  },
  {
    name: 'a role with one page and nothing drive-wide',
    membership: async () => ({ role: 'MEMBER', customRoleId: await role(w.drive, { [w.pages.closed2]: ON }, null) }),
    opens: ['closed2'],
  },
  { name: 'an empty role', membership: async () => ({ role: 'MEMBER', customRoleId: await role(w.drive, {}, null) }), opens: [] },
];

describe('a key', () => {
  it.each(ROLES)("opens what its own role opens: $name", async ({ membership, opens }) => {
    if (!dbAvailable) return;
    const auth = await key(w.owner, w.drive, await membership(), passkey());
    await expectRequest(auth, w.drive, w.pages, opens);
    await expectTools(tools(w.owner, throughKey(auth), passkey()), w.drive, w.pages, opens);
  });

  it('opens no more than the person it belongs to', async () => {
    if (!dbAvailable) return;
    for (const [membership, authentication, opens] of [
      [{ role: 'ADMIN' }, passkey(), NOT_CLOSED],
      [{ role: null }, passkey(), NOT_CLOSED],
      [{ role: 'ADMIN' }, null, without(NOT_CLOSED, 'journal')],
      [{ role: null }, null, without(NOT_CLOSED, 'journal')],
    ] as Array<[Membership, VerifiedAuthentication | null, Name[]]>) {
      const auth = await key(w.member, w.drive, membership, authentication);
      await expectRequest(auth, w.drive, w.pages, opens);
      await expectTools(tools(w.member, throughKey(auth), authentication), w.drive, w.pages, opens);
    }
  });

  it('opens nothing outside its drives, nor an org drive without the sign-in', async () => {
    if (!dbAvailable) return;
    const elsewhere = await key(w.owner, w.home, { role: 'ADMIN' }, passkey());
    await expectRequest(elsewhere, w.drive, w.pages, []);
    await expectTools(tools(w.owner, throughKey(elsewhere), passkey()), w.drive, w.pages, []);

    const weak = await key(w.member, w.orgDrive, { role: 'MEMBER' });
    await expectRequest(weak, w.orgDrive, w.orgPages, []);
    await expectTools(tools(w.member, throughKey(weak)), w.orgDrive, w.orgPages, []);
  });
});

describe('an agent', () => {
  it.each(ROLES)('opens what its own membership opens: $name', async ({ membership, opens }) => {
    if (!dbAvailable) return;
    const id = await agent(w.home, w.drive, await membership());
    await expectTools(tools(w.owner, asAgent(id), passkey()), w.drive, w.pages, opens);
    // The person driving it signed in without the passkey the memory page's org asks for.
    await expectTools(tools(w.owner, asAgent(id)), w.drive, w.pages, without(opens, 'journal'));
  });

  it("opens no more than the key it runs through, and nothing in an org drive the driver's sign-in does not open", async () => {
    if (!dbAvailable) return;
    const admin = await agent(w.home, w.drive, { role: 'ADMIN' });
    const auth = await key(w.owner, w.drive, { role: 'MEMBER' }, passkey());
    await expectTools(tools(w.owner, { ...asAgent(admin), ...throughKey(auth) }, passkey()), w.drive, w.pages, NOT_CLOSED);

    const inOrg = await agent(w.orgDrive, w.orgDrive, { role: 'MEMBER' });
    await expectTools(tools(w.owner, asAgent(inOrg), passkey()), w.orgDrive, w.orgPages, NOT_CLOSED);
    await expectTools(tools(w.owner, asAgent(inOrg)), w.orgDrive, w.orgPages, []);
  });

  it('from another drive opens nothing where the org allows only its own', async () => {
    if (!dbAvailable) return;
    await expectTools(tools(w.owner, asAgent(await agent(w.home, w.ruledDrive, { role: 'ADMIN' }))), w.ruledDrive, w.ruledPages, []);
    await expectTools(tools(w.owner, asAgent(await agent(w.ruledDrive, w.ruledDrive, { role: 'ADMIN' }))), w.ruledDrive, w.ruledPages, [...LIVE]);
  });
});

describe("the AI's tools in a drive whose org allows one model", () => {
  const run = (more: Partial<ToolExecutionContext>) => tools(w.member, { runsModel: true, ...more });

  it('open its pages only to that model, and never on a personal model key', async () => {
    if (!dbAvailable) return;
    const allowed = { aiProvider: MODEL.provider, aiModel: MODEL.model };
    await expectTools(run(allowed), w.ruledDrive, w.ruledPages, NOT_CLOSED);
    await expectTools(run({ ...allowed, aiModel: 'other/model' }), w.ruledDrive, w.ruledPages, []);
    await expectTools(run({}), w.ruledDrive, w.ruledPages, []);
    await expectTools(run({ ...allowed, modelKeySource: 'user_key' }), w.ruledDrive, w.ruledPages, []);
  });
});
