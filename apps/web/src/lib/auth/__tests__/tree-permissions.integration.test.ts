// @vitest-environment node
/**
 * The answers for a whole tree at once equal the ones asked page by page, for every kind of caller, and take as many
 * queries for a large tree as for a small one — REAL Postgres, the real permission code.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied. FAILS LOUDLY when no DB is reachable.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { driveAgentMembers, driveRoles, mcpTokenDrives } from '@pagespace/db/schema/members';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import type { DriveScopeRow } from '@pagespace/lib/auth/oauth/scopes';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { canActorDeletePage, canActorEditPage, getActorTreePermissions } from '@/lib/ai/tools/actor-permissions';
import { approvePermanentDelete } from '@/services/api/page-permanent-delete';
import type { AuthResult } from '../index';
import { canPrincipalDeletePage, canPrincipalEditPage, getPrincipalBatchPagePermissions, getPrincipalTreePermissions } from '../principal-permissions';

const ids = { users: [] as string[], drives: [] as string[], orgs: [] as string[] };
const on = (canEdit: boolean) => ({ canView: true, canEdit, canShare: false });
const off = { canView: false, canEdit: false, canShare: false };
const at = new Date();

type Tree = Record<'live' | 'child' | 'secret' | 'binned' | 'secretBinned' | 'channel' | 'binnedChannel' | 'agent' | 'memory' | 'oldMemory', string>;
interface World {
  personal: string; open: string; closed: string;
  trees: Record<string, Tree>;
  people: Record<string, string>;
  role: Record<string, string>;
  all: string[];
}
let w: World;

/** Each page below the one before it in a chain or beside it, live and in the trash, private and not. */
async function tree(driveId: string): Promise<Tree> {
  const add = async (parentId: string | null, over: Partial<typeof pages.$inferInsert> = {}) => (await factories.createPage(driveId, { parentId, ...over })).id;
  const trash = { isTrashed: true, trashedAt: at };
  const live = await add(null);
  const binned = await add(live, trash);
  const agent = await add(live, { type: 'AI_CHAT' });
  const memory = await add(agent, { isPrivate: true });
  return {
    live, binned, agent, memory,
    child: await add(live),
    secret: await add(live, { isPrivate: true }),
    secretBinned: await add(binned, { isPrivate: true, ...trash }),
    channel: await add(live, { type: 'CHANNEL' }),
    binnedChannel: await add(binned, { type: 'CHANNEL', ...trash }),
    oldMemory: await add(memory, trash),
  };
}

beforeAll(async () => {
  try {
    await db.select({ id: pages.id }).from(pages).limit(1);
  } catch (error) {
    requireDb('tree-permissions.integration.test.ts', error);
  }
  const user = async () => {
    const id = (await factories.createUser()).id;
    ids.users.push(id);
    return id;
  };
  const people = Object.fromEntries(await Promise.all(
    ['owner', 'admin', 'member', 'editor', 'narrow', 'lost', 'guest', 'stranger', 'shared', 'denied', 'pending', 'orgAdmin', 'orgMember'].map(async (name) => [name, await user()] as const),
  ));
  const [org] = await db.insert(organizations).values({
    name: 'Tree', slug: createId(), ownerId: people.owner, policies: { openDriveRoleFloor: 'edit', maximumSessionAgeMinutes: 60, modelAllowlist: ['only-this'] },
  }).returning();
  ids.orgs.push(org.id);
  await db.insert(orgMembers).values([
    { orgId: org.id, userId: people.owner, role: 'OWNER' }, { orgId: org.id, userId: people.orgAdmin, role: 'ADMIN' }, { orgId: org.id, userId: people.orgMember, role: 'MEMBER' },
  ]);
  const drive = async (over: Partial<typeof drives.$inferInsert> = {}) => {
    const id = (await factories.createDrive(people.owner, over)).id;
    ids.drives.push(id);
    return id;
  };
  const personal = await drive();
  const open = await drive({ orgId: org.id, orgVisibility: 'OPEN' });
  const closed = await drive({ orgId: org.id, orgVisibility: 'PRIVATE' });
  const trees = { personal: await tree(personal), open: await tree(open), closed: await tree(closed) };
  const t = trees.personal;

  const roleIn = async (driveId: string, permissions: Record<string, ReturnType<typeof on>>, driveWidePermissions: ReturnType<typeof on> | null) =>
    (await db.insert(driveRoles).values({ driveId, name: createId(), permissions, driveWidePermissions, updatedAt: at }).returning())[0].id;
  const role = {
    editor: await roleIn(personal, { [t.child]: off, [t.secretBinned]: on(true) }, on(true)),
    narrow: await roleIn(personal, { [t.live]: on(true), [t.binned]: on(false), [t.binnedChannel]: on(true) }, null),
    elsewhere: await roleIn(open, {}, on(true)),
  };
  const member = (name: string, over = {}, driveId = personal) => factories.createDriveMember(driveId, people[name], over);
  await member('admin', { role: 'ADMIN' });
  await member('member');
  await member('editor', { customRoleId: role.editor });
  await member('narrow', { customRoleId: role.narrow });
  await member('lost', { customRoleId: role.elsewhere });
  await member('guest', { role: 'GUEST' });
  await member('denied', { customRoleId: role.editor });
  await member('pending', { role: 'ADMIN', acceptedAt: null });
  for (const name of ['member', 'guest', 'shared', 'orgMember'] as const) {
    for (const tree of Object.values(trees)) {
      await factories.createPagePermission(tree.binned, people[name], { canEdit: true, canDelete: true });
      await factories.createPagePermission(tree.secretBinned, people[name], { canEdit: true });
      await factories.createPagePermission(tree.secret, people[name], { canEdit: true, canDelete: true, expiresAt: new Date(Date.now() - 1000) });
    }
  }
  for (const page of [t.live, t.binned]) await factories.createPagePermission(page, people.denied, { canView: false });

  const agentIn = (driveId: string, agentPageId: string, over = {}) => db.insert(driveAgentMembers).values({ driveId, agentPageId, ...over });
  await agentIn(personal, t.agent);
  await agentIn(open, t.agent, { role: 'ADMIN' });
  await agentIn(open, trees.open.agent, { role: 'ADMIN' });
  await agentIn(closed, trees.closed.agent);
  await agentIn(personal, trees.closed.agent, { customRoleId: role.editor });
  await db.insert(imagoDriveAccess).values({ userId: people.owner, driveId: open, enabled: false });

  w = { personal, open, closed, trees, people, role, all: Object.values(trees).flatMap((tree) => Object.values(tree)) };
}, 60_000);

afterAll(async () => {
  if (ids.drives.length) await deleteDrives(inArray(drives.id, ids.drives));
  if (ids.orgs.length) await db.delete(organizations).where(inArray(organizations.id, ids.orgs));
  if (ids.users.length) await db.delete(users).where(inArray(users.id, ids.users));
  await pool.end();
});

const base = (userId: string) => ({ userId, role: 'user' as const, tokenVersion: 0, adminRoleVersion: 0 });
const signedIn = (minutesAgo = 0) => ({ authenticatedAtMs: Date.now() - minutesAgo * 60_000, assurance: 'user_verified_passkey' as const });
const session = (name: string, minutesAgo = 0): AuthResult => ({ tokenType: 'session', sessionId: createId(), authentication: signedIn(minutesAgo), ...base(w.people[name]) });
type Scope = Omit<DriveScopeRow, 'driveId'>;
const scopes = (scope: Scope): DriveScopeRow[] => [{ driveId: w.personal, ...scope }, { driveId: w.open, role: scope.role, customRoleId: null }];
async function key(name: string, scope: Scope) {
  const [token] = await db.insert(mcpTokens).values({ userId: w.people[name], tokenHash: createId(), tokenPrefix: 'mcp_test', name: 'Key', isScoped: true }).returning();
  await db.insert(mcpTokenDrives).values(scopes(scope).map((row) => ({ tokenId: token.id, ...row })));
  return { tokenId: token.id, allowedDriveIds: [w.personal, w.open], authentication: signedIn(), ...base(w.people[name]) };
}
const oauth = (name: string, scope: Scope, manageKeys = false): AuthResult => ({
  tokenType: 'oauth', tokenId: createId(), scopes: { account: false, manageKeys } as Extract<AuthResult, { tokenType: 'oauth' }>['scopes'],
  driveScopes: scopes(scope), allowedDriveIds: [w.personal, w.open], authentication: signedIn(), ...base(w.people[name]),
});
const roles = (): Array<[string, Scope]> => [
  ['inherit', { role: null, customRoleId: null }], ['admin', { role: 'ADMIN', customRoleId: null }], ['member', { role: 'MEMBER', customRoleId: null }],
  ['custom', { role: 'MEMBER', customRoleId: w.role.narrow }], ['custom from another drive', { role: 'MEMBER', customRoleId: w.role.elsewhere }],
];

type Answers = Record<string, string>;
const word = (canEdit: boolean, canDelete: boolean) => `${canEdit ? 'edit' : '-'} ${canDelete ? 'delete' : '-'}`;
const together = (levels: ReadonlyMap<string, { canEdit: boolean; canDelete: boolean }>): Answers =>
  Object.fromEntries(w.all.map((id) => [id, word(levels.get(id)?.canEdit ?? false, levels.get(id)?.canDelete ?? false)]));
async function oneByOne(edit: (id: string) => Promise<boolean>, remove: (id: string) => Promise<boolean>): Promise<Answers> {
  return Object.fromEntries(await Promise.all(w.all.map(async (id) => [id, word(await edit(id), await remove(id))] as const)));
}
const kinds = (answers: Answers) => new Set(Object.values(answers));

async function agrees(auth: AuthResult) {
  const single = await oneByOne((id) => canPrincipalEditPage(auth, id), (id) => canPrincipalDeletePage(auth, id));
  expect(together(await getPrincipalTreePermissions(auth, w.all))).toEqual(single);
  return single;
}

describe('the answers for a tree equal the ones asked page by page', () => {
  it.each(['owner', 'admin', 'member', 'editor', 'narrow', 'lost', 'guest', 'stranger', 'shared', 'denied', 'pending', 'orgAdmin', 'orgMember'])('for a person: %s', async (name) => {
    await agrees(session(name));
  });

  it('and they differ within the tree, in the trash too', async () => {
    const t = w.trees.personal;
    expect(kinds(await agrees(session('member')))).toEqual(new Set(['- -', 'edit -', 'edit delete']));
    const member = await agrees(session('member'));
    expect([member[t.binned], member[t.secretBinned], member[t.binnedChannel], member[t.live]]).toEqual(['edit delete', 'edit -', 'edit -', '- -']);
    expect((await agrees(session('admin')))[t.secretBinned]).toBe('edit delete');
  });

  it("for a sign-in the organization's policy refuses", async () => {
    const old = await agrees(session('owner', 120));
    expect(old[w.trees.open.live]).toBe('- -');
    expect(old[w.trees.personal.binned]).toBe('edit delete');
  });

  it('for a scoped key, and a worker it started, with each role', async () => {
    for (const owner of ['owner', 'member', 'editor']) {
      for (const [, scope] of roles()) {
        const auth = await key(owner, scope);
        const single = await agrees({ tokenType: 'mcp', ...auth });
        expect(single[w.trees.closed.live]).toBe('- -');
        const { tokenId, ...rest } = auth;
        expect(await agrees({ tokenType: 'service', service: 'agent-dispatch', originatingMcpTokenId: tokenId, ...rest })).toEqual(single);
      }
    }
  }, 30_000);

  it('for a scoped OAuth token with each role, and one that only manages keys', async () => {
    for (const owner of ['owner', 'member', 'editor']) {
      for (const [, scope] of roles()) await agrees(oauth(owner, scope));
    }
    expect(kinds(await agrees(oauth('owner', { role: null, customRoleId: null }, true)))).toEqual(new Set(['- -']));
  }, 30_000);

  it('for the assistant', async () => {
    const context = (name: string, over: Partial<ToolExecutionContext> = {}) =>
      ({ userId: w.people[name], accessActor: credentialActor(w.people[name], signedIn()), ...over }) as ToolExecutionContext;
    const agentChat = (agentPageId: string): Partial<ToolExecutionContext> => ({ chatSource: { type: 'page', agentPageId } as ToolExecutionContext['chatSource'] });
    const own = (await factories.createPage(w.personal, { type: 'AI_CHAT' })).id;
    await db.insert(userBuiltinAgents).values({ userId: w.people.owner, key: 'imago', pageId: own });
    const [chat] = await db.insert(conversations).values({ id: createId(), userId: w.people.owner, type: 'page', contextId: own }).returning();
    const builtin = (await factories.createPage(w.personal, { type: 'AI_CHAT' })).id;
    await db.insert(userBuiltinAgents).values({ userId: w.people.admin, key: 'imago', pageId: builtin });
    const capped = await key('owner', { role: 'MEMBER', customRoleId: w.role.narrow });
    const inherits = await key('owner', { role: null, customRoleId: null });
    const ceiling = (auth: typeof capped): Partial<ToolExecutionContext> => ({ mcpTokenId: auth.tokenId, mcpAllowedDriveIds: auth.allowedDriveIds });

    const cases: Record<string, ToolExecutionContext> = {
      person: context('member'),
      owner: context('owner'),
      'a page that is no agent': context('owner', agentChat(w.trees.personal.live)),
      'an agent that is a member': context('owner', agentChat(w.trees.personal.agent)),
      'an agent that is an admin': context('owner', agentChat(w.trees.open.agent)),
      'an agent with a role': context('owner', agentChat(w.trees.closed.agent)),
      'own Imago, kept out of a drive': context('owner', { ...agentChat(own), conversationId: chat.id }),
      "someone else's Imago": context('owner', agentChat(builtin)),
      'a model the organization does not allow': context('owner', { aiProvider: 'openrouter', aiModel: 'another' }),
      'a key with a role': context('owner', ceiling(capped)),
      'a key with a role, through an agent': context('owner', { ...ceiling(capped), ...agentChat(w.trees.personal.agent) }),
      'a key that inherits': context('owner', ceiling(inherits)),
    };
    const seen: Record<string, Answers> = {};
    for (const [name, caller] of Object.entries(cases)) {
      seen[name] = await oneByOne((id) => canActorEditPage(caller, id), (id) => canActorDeletePage(caller, id));
      expect(together(await getActorTreePermissions(caller, w.all)), name).toEqual(seen[name]);
    }
    // The cases are not all alike: each gate decided something.
    expect(seen['an agent that is a member'][w.trees.personal.oldMemory]).toBe('edit -');
    expect(seen['own Imago, kept out of a drive'][w.trees.open.live]).toBe('- -');
    expect(seen['a model the organization does not allow'][w.trees.open.live]).toBe('- delete');
    expect(kinds(seen["someone else's Imago"])).toEqual(new Set(['- -']));
    expect(seen['a key with a role'][w.trees.personal.binnedChannel]).toBe('edit -');
  }, 30_000);

  it('while a listing still says no for a page in the trash', async () => {
    const listed = await getPrincipalBatchPagePermissions(session('owner'), w.all);
    expect(listed.get(w.trees.personal.binned)?.canView).toBe(false);
    expect(listed.get(w.trees.personal.live)?.canView).toBe(true);
  });
});

describe('the number of queries', () => {
  async function queries(run: () => Promise<unknown>): Promise<number> {
    const client = await pool.connect();
    const spy = vi.spyOn(Object.getPrototypeOf(client) as { query: (...args: unknown[]) => unknown }, 'query');
    client.release();
    try {
      await run();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

  it('is the same for five pages as for two hundred', async () => {
    const user = w.people.member;
    const many = (await Promise.all(Array.from({ length: 200 }, (_, i) =>
      factories.createPage(w.personal, { parentId: w.trees.personal.live, isTrashed: i % 2 === 0, isPrivate: i % 3 === 0 })))).map((page) => page.id);
    const few = many.slice(0, 5);
    const mcp: AuthResult = { tokenType: 'mcp', ...(await key('member', { role: 'MEMBER', customRoleId: null })) };
    const context = { userId: user, accessActor: credentialActor(user, null) } as ToolExecutionContext;
    const agent = { ...context, chatSource: { type: 'page', agentPageId: w.trees.personal.agent } } as ToolExecutionContext;
    const reads: Array<(pageIds: string[]) => Promise<unknown>> = [
      (pageIds) => getPrincipalTreePermissions(session('member'), pageIds),
      (pageIds) => getPrincipalTreePermissions(mcp, pageIds),
      (pageIds) => getPrincipalTreePermissions(oauth('member', { role: 'MEMBER', customRoleId: null }), pageIds),
      (pageIds) => getActorTreePermissions(context, pageIds),
      (pageIds) => getActorTreePermissions(agent, pageIds),
    ];
    const counts = [];
    for (const read of reads) counts.push([await queries(() => read(few)), await queries(() => read(many))]);
    for (const [small, large] of counts) expect([small > 0, large]).toEqual([true, small]);
  }, 30_000);

  it('is the same for deleting a small tree for good as for a large one', async () => {
    const trash = { isTrashed: true, trashedAt: at };
    const rootOf = async (size: number) => {
      const root = (await factories.createPage(w.personal, trash)).id;
      await Promise.all(Array.from({ length: size }, () => factories.createPage(w.personal, { parentId: root, ...trash })));
      return root;
    };
    const auth = session('admin');
    const approve = (root: string) => queries(() => approvePermanentDelete(root, (pageIds) => getPrincipalTreePermissions(auth, pageIds)));
    const [small, large] = [await rootOf(3), await rootOf(100)];
    expect(await approve(large)).toBe(await approve(small));
  });
});
