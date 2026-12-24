// @vitest-environment node
/**
 * #3322: when a conversation's own environment is unavailable, the assistant is
 * told which others it can reach and may PROPOSE moving there; the person's click
 * moves that conversation and nothing else. Driven through the real route, the
 * resolver bash uses and the real workspace tree.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The tool registry reads the switches once, as it loads.
vi.hoisted(() => {
  vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
  vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
});
const bridge = vi.hoisted(() => ({ connected: true }));
vi.mock('@/lib/websocket/ws-env-connections', async (real) => ({
  ...(await real<typeof import('@/lib/websocket/ws-env-connections')>()),
  readEnvLiveConnection: () => (bridge.connected ? 'connected' : null),
  getAuthorizedEnvConnection: () => (bridge.connected ? {} : undefined),
}));

import { createId } from '@paralleldrive/cuid2';
import type { UIMessage } from 'ai';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { factories } from '@pagespace/db/test/factories';
import { MAX_ACTIVE_WORKSPACES_PER_OWNER } from '@pagespace/lib/agent-workspaces/session-contract';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { setImagoDriveAccess } from '@pagespace/lib/agents/imago-drive-access';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import {
  ensureHomeEnvForOwner, findSessionForConversation, findWorkspaceOfConversation, moveConversationToEnvironment, spawnSession, claimConversationInSession,
} from '@/lib/agent-workspaces/agent-workspaces-runtime';
import * as nodeRuntime from '@/lib/agent-workspaces/workspace-node-runtime';
import { listShells, spawnShell } from '@/lib/agent-workspaces/workspace-shells-runtime';
import { filterAssistantTools } from '@/lib/ai/chat-pipeline/assistant-surface';
import { applyAskUserResultsToPageMessage, findServerAnsweredToolCall } from '@/lib/ai/core/ask-user-resume';
import { withEnvApprovalTool } from '@/lib/ai/core/local-env-binding';
import { buildAssistantPersistencePayload } from '@/lib/ai/core/persistAssistantParts';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { copyContentTools } from '@/lib/ai/tools/copy-content-tools-runtime';
import { buildGitSandboxTools } from '@/lib/ai/tools/sandbox-git-tools-runtime';
import { buildSandboxTools, productionResolveEnvironmentTarget, resolveSandboxActorContext } from '@/lib/ai/tools/sandbox-tools-runtime';
import { buildSessionTools, buildSessionToolsDeps, resolveCallerSessionForWorker } from '@/lib/ai/tools/session-tools-runtime';
import { readAssistantEnvironmentDefault, writeAssistantEnvironmentDefault } from '@/lib/drive-envs/assistant-environment-default';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { messageRepository } from '@/lib/repositories/message-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET, POST } from '../route';

type Surface = 'imago' | 'classic';
type Env = typeof driveEnvs.$inferSelect;

const seededUserIds: string[] = [];
let person: { userId: string; token: string; homeId: string; imagoPageId: string; homeEnvId: string; actor: ReturnType<typeof credentialActor> };
/** Healthy cloud environment in the person's own drive. */
let staging: Env;
/** The person's computer; paused, it is the environment that is unavailable. */
let laptop: Env;
let teamDriveId: string;
let strangerEnvId: string;

async function localEnv(name: string): Promise<Env> {
  const [env] = await db.insert(driveEnvs).values({
    driveId: teamDriveId, createdBy: person.userId, costOwnerId: person.userId, name, substrate: 'local', visibleToGlobalAssistant: true,
  }).returning();
  await db.insert(driveEnvLocal).values({
    envId: env.id, ownerId: person.userId, label: name, enrollmentId: `enr_${env.id}`, machinePublicKey: 'pk', machineKeyFingerprint: 'fp',
    serverKeyId: 'key1', enrolledAt: new Date(), serverPolicy: { ops: ['exec'], checkpoint: false }, accessLevel: 'ask_me', effectiveAccessLevel: 'ask_me',
  });
  return env;
}

const pause = (env: Env, paused: boolean) => db.update(driveEnvLocal).set({ pausedAt: paused ? new Date() : null }).where(eq(driveEnvLocal.envId, env.id));
const machineRow = async (env: Env) => (await db.select().from(driveEnvLocal).where(eq(driveEnvLocal.envId, env.id)))[0];

async function conversation(surface: Surface): Promise<string> {
  const id = createId();
  await db.insert(conversations).values(surface === 'imago'
    ? { id, type: 'page', contextId: person.imagoPageId, userId: person.userId, isActive: true }
    : { id, type: 'global', userId: person.userId, isActive: true });
  return id;
}

/** Put conversations in one workspace that runs in `env`. */
async function bind(env: Env, conversationIds: string[]): Promise<string> {
  const spawned = await spawnSession({ actor: person.actor, driveId: env.substrate === 'local' ? null : env.driveId, envId: env.id, name: 'Old' });
  if (!spawned.ok) throw new Error(`spawn: ${spawned.reason}`);
  for (const conversationId of conversationIds) {
    expect(await claimConversationInSession({ conversationId, actor: person.actor, workspaceId: spawned.session.id })).toBe('claimed');
  }
  return spawned.session.id;
}

const contextOf = (surface: Surface, conversationId: string): ToolExecutionContext => ({
  userId: person.userId, accessActor: person.actor, conversationId,
  chatSource: surface === 'classic' ? { type: 'global' } : { type: 'page', agentPageId: person.imagoPageId },
});

async function propose(surface: Surface, conversationId: string, environmentId: string, pageId = person.imagoPageId) {
  const toolCallId = `call_${createId()}`;
  const messageId = createId();
  const parts = [{ type: 'tool-switch_environment', toolCallId, state: 'input-available', input: { environmentId } }] as unknown as UIMessage['parts'];
  const payload = buildAssistantPersistencePayload(messageId, parts);
  if (surface === 'imago') await messageRepository.savePageMessage({ messageId, pageId, conversationId, userId: null, role: 'assistant', ...payload });
  else await messageRepository.saveGlobalMessage({ messageId, conversationId, userId: person.userId, role: 'assistant', ...payload });
  return { conversationId, toolCallId, messageId, pageId: surface === 'imago' ? pageId : null };
}
type Proposal = Awaited<ReturnType<typeof propose>>;

const params = (p: Proposal) => ({ params: Promise.resolve({ toolCallId: p.toolCallId }) });
const headers = () => ({ 'content-type': 'application/json', authorization: `Bearer ${person.token}` });
const read = async (p: Proposal) =>
  (await GET(new Request(`http://localhost/api/ai/environment-changes/${p.toolCallId}?conversationId=${p.conversationId}`, { headers: headers() }), params(p))).json();
const click = (p: Proposal, body: Record<string, unknown>) =>
  POST(new Request(`http://localhost/api/ai/environment-changes/${p.toolCallId}`, { method: 'POST', headers: headers(), body: JSON.stringify({ conversationId: p.conversationId, ...body }) }), params(p));
const allow = (env: Env, changes: Record<string, unknown> = {}) => ({ decision: 'allow', shown: { name: env.name, driveId: env.driveId, environmentId: env.id, ...changes } });
const envOf = async (conversationId: string) => (await findSessionForConversation(conversationId))?.envId ?? null;
const liveWorkspaces = async () =>
  (await db.select({ id: agentWorkspaces.id, endedAt: agentWorkspaces.endedAt }).from(agentWorkspaces).where(eq(agentWorkspaces.ownerId, person.userId))).filter((row) => row.endedAt === null).length;

const call = (tools: Record<string, unknown>, name: string, input: unknown, context: ToolExecutionContext) =>
  (tools[name] as { execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>> }).execute(input, { toolCallId: createId(), messages: [], experimental_context: context });

beforeAll(async () => {
  await ensureTestDb();
  const user = await factories.createUser({ subscriptionTier: 'pro' });
  const stranger = await factories.createUser({ subscriptionTier: 'pro' });
  seededUserIds.push(user.id, stranger.id);
  const home = await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const { agents } = await provisionImagoAgents(user.id);
  const homeEnv = await ensureHomeEnvForOwner(user.id);
  if (!homeEnv.ok) throw new Error('expected Home');
  person = {
    userId: user.id, homeId: home.id, imagoPageId: agents.imago, homeEnvId: homeEnv.envId, actor: credentialActor(user.id, null),
    token: await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null }),
  };
  teamDriveId = (await factories.createDrive(user.id, { name: 'Acme', slug: 'acme' })).id;
  [staging] = await db.insert(driveEnvs).values({ driveId: teamDriveId, createdBy: user.id, costOwnerId: user.id, name: 'staging' }).returning();
  laptop = await localEnv('laptop');
  const journal = await factories.createDrive(user.id, { name: 'Journal', slug: 'journal' });
  await db.insert(driveEnvs).values({ driveId: journal.id, createdBy: user.id, costOwnerId: user.id, name: 'kept out' });
  expect((await setImagoDriveAccess(person.actor, journal.id, false)).ok).toBe(true);
  const strangerDrive = await factories.createDrive(stranger.id);
  [{ id: strangerEnvId }] = await db.insert(driveEnvs).values({ driveId: strangerDrive.id, createdBy: stranger.id, costOwnerId: stranger.id, name: 'not yours' }).returning();
}, 60_000);

beforeEach(async () => {
  await db.delete(agentWorkspaces).where(eq(agentWorkspaces.ownerId, person.userId));
  await writeAssistantEnvironmentDefault(person.userId, null);
  await pause(laptop, false);
});

afterEach(() => {
  vi.restoreAllMocks();
  bridge.connected = true;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (seededUserIds.length > 0) await db.delete(users).where(inArray(users.id, seededUserIds));
});

const SURFACES = ['imago', 'classic'] as const;

describe('when the conversation\'s own environment is unavailable', { timeout: 30_000 }, () => {
  /** Exactly what may be used: not the paused computer, a drive kept from the assistant, or a stranger's. */
  const reachable = () => [
    { id: person.homeEnvId, label: expect.any(String), substrate: 'sprite' },
    { id: staging.id, label: 'staging', substrate: 'sprite' },
  ];
  const expectList = (list: unknown) => {
    expect(list).toHaveLength(2);
    expect(list).toEqual(expect.arrayContaining(reachable()));
  };

  it.each(SURFACES)('given an unavailable default, every tool that needs the machine should list the ones it can move to (%s)', async (surface) => {
    await writeAssistantEnvironmentDefault(person.userId, laptop.id);
    await pause(laptop, true);
    const conversationId = await conversation(surface);
    const context = contextOf(surface, conversationId);

    const bash = await call(buildSandboxTools(), 'bash', { command: 'pwd' }, context);
    expect(bash).toMatchObject({ success: false, reason: 'assistant_default_unavailable', error: expect.stringContaining('switch_environment') });
    expectList(bash.reachableEnvironments);

    expectList((await call(buildGitSandboxTools(), 'git_status', {}, context)).reachableEnvironments);

    const copied = await call(copyContentTools, 'copy_content', { from: { kind: 'file', path: 'a.txt' }, to: { kind: 'file', path: 'b.txt' } }, context);
    expect(copied).toMatchObject({ success: false });
    expectList(copied.reachableEnvironments);

    const worker = await buildSessionToolsDeps().createWorkerSession({
      actor: person.actor, callerConversationId: conversationId, conversationId: createId(), agentPageId: null, name: 'Worker', workspace: undefined, allowedDriveIds: [],
    });
    expect(worker).toMatchObject({ ok: false, reason: 'assistant_default_unavailable' });
    expectList('reachableEnvironments' in worker ? worker.reachableEnvironments : null);
  });

  it('given a bound environment it can no longer reach, should list the others too', async () => {
    const conversationId = await conversation('imago');
    await bind(laptop, [conversationId]);
    await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, laptop.id));
    try {
      const bash = await call(buildSandboxTools(), 'bash', { command: 'pwd' }, contextOf('imago', conversationId));
      expect(bash).toMatchObject({ success: false, error: expect.stringContaining('switch_environment') });
      expectList(bash.reachableEnvironments);
    } finally {
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: true }).where(eq(driveEnvs.id, laptop.id));
    }
  });

  it.each([
    ['offline', 'local_not_connected', /no connected machine/, async () => { bridge.connected = false; }],
    ['paused', 'local_server_denied', /computer is paused.*owner has to resume it/, async () => { await pause(laptop, true); }],
  ])('given it is bound to a computer that is %s, every tool should say so and list the others', async (_label, reason, says, breakIt) => {
    const conversationId = await conversation('imago');
    const workspaceId = await bind(laptop, [conversationId]);
    await breakIt();
    const context = contextOf('imago', conversationId);
    for (const [tools, name, input] of [
      [buildSandboxTools(), 'bash', { command: 'pwd' }],
      [buildGitSandboxTools(), 'git_status', {}],
      [copyContentTools, 'copy_content', { from: { kind: 'file', path: 'a.txt' }, to: { kind: 'file', path: 'b.txt' } }],
    ] as const) {
      const refused = await call(tools, name, input, context);
      expect(refused, name).toMatchObject({ success: false, reason, environment: { label: 'laptop' } });
      expect(JSON.stringify(refused)).toContain('switch_environment');
      expect(JSON.stringify(refused), name).toMatch(says);
      expect(refused).not.toHaveProperty('recovery');
      expectList(refused.reachableEnvironments);
    }
    const shells = async () => (await listShells(workspaceId)).length;
    const before = await shells();
    const shell = await call(buildSessionTools(), 'spawn_shell', {}, context);
    expect(shell).toMatchObject({ success: false, error: expect.stringContaining('switch_environment') });
    expect(shell.error).toMatch(says);
    expectList(shell.reachableEnvironments);
    // Naming that computer opens no dead shell either.
    expect(await call(buildSessionTools(), 'spawn_shell', { environmentId: laptop.id }, context)).toMatchObject({ success: false });
    expect(await shells()).toBe(before);
    // Naming that computer outright is a different question, and keeps its own answer.
    expect(await call(buildSandboxTools(), 'bash', { command: 'pwd', environmentId: laptop.id }, context)).not.toHaveProperty('reachableEnvironments');
  });

  it('given it is bound to an environment out of reach, a worker and a shell should list the others', async () => {
    const conversationId = await conversation('imago');
    await bind(laptop, [conversationId]);
    await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, laptop.id));
    try {
      const deps = buildSessionToolsDeps();
      const worker = await deps.createWorkerSession({
        actor: person.actor, callerConversationId: conversationId, conversationId: createId(), agentPageId: null, name: 'Worker', workspace: undefined, allowedDriveIds: [],
      });
      expect(worker).toMatchObject({ ok: false, reason: 'not_permitted', detail: expect.stringContaining('switch_environment') });
      expectList('reachableEnvironments' in worker ? worker.reachableEnvironments : null);
      const shell = await deps.ensureOwnSessionSandbox({ conversationId, actor: person.actor, agentPageId: null });
      expectList('reachableEnvironments' in shell ? shell.reachableEnvironments : null);
    } finally {
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: true }).where(eq(driveEnvs.id, laptop.id));
    }
  });

  it('given a refused id of another environment, should list nothing', async () => {
    const conversationId = await conversation('imago');
    const bash = await call(buildSandboxTools(), 'bash', { command: 'pwd', environmentId: strangerEnvId }, contextOf('imago', conversationId));
    expect(bash).toMatchObject({ success: false });
    expect(bash).not.toHaveProperty('reachableEnvironments');
  });

  it.each([
    ['imago', 'default'], ['classic', 'default'], ['imago', 'bound'], ['classic', 'bound'],
  ] as const)('should still offer the switch, and never in read-only mode (%s, %s)', async (surface, unavailable) => {
    const conversationId = await conversation(surface);
    if (unavailable === 'default') {
      await writeAssistantEnvironmentDefault(person.userId, laptop.id);
      await pause(laptop, true);
    } else {
      await bind(laptop, [conversationId]);
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, laptop.id));
    }
    try {
      // The conversation's own machine really is out of use.
      const ctx = await resolveSandboxActorContext(contextOf(surface, conversationId));
      if ('error' in ctx) throw new Error(ctx.error);
      expect((await productionResolveEnvironmentTarget({ ctx, actor: person.actor, environmentId: conversationId })).ok).toBe(false);

      const offered = async (readOnly: boolean) => {
        const toolCatalog = await filterAssistantTools({
          actor: person.actor, readOnly, webSearch: false, imageGen: false, isAdmin: false, driveScoped: false,
          sandboxTierEligible: await resolveSandboxToolEligibilityForConversation(conversationId, surface === 'imago' ? { imagoHomeDriveId: person.homeId } : 'global', person.actor),
        });
        return withEnvApprovalTool({} as Record<string, unknown>, conversationId, { actor: person.actor, toolCatalog });
      };
      const turn = await offered(false);
      expect(Object.keys(turn.tools)).toContain('switch_environment');
      expect(turn.pauseToolNames).toContain('switch_environment');
      expect('execute' in (turn.tools.switch_environment as object)).toBe(false);
      expect(Object.keys((await offered(true)).tools)).not.toContain('switch_environment');
    } finally {
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: true }).where(eq(driveEnvs.id, laptop.id));
    }
  });
});

describe('moving the conversation', { timeout: 30_000 }, () => {
  it.each(SURFACES)('Allow moves this conversation only, and every later call without an id runs there (%s)', async (surface) => {
    await writeAssistantEnvironmentDefault(person.userId, laptop.id);
    const [conversationId, neighbour] = [await conversation(surface), await conversation(surface)];
    const oldWorkspace = await bind(laptop, [conversationId, neighbour]);
    const shell = await spawnShell({ workspaceId: oldWorkspace, owner: person.actor, name: 'server' });
    expect(shell.ok).toBe(true);

    const proposal = await propose(surface, conversationId, staging.id);
    const { view } = await read(proposal);
    expect(view).toMatchObject({ name: 'staging', driveId: teamDriveId, environmentId: staging.id, driveName: 'Acme', blocked: null });
    expect(view.consequence).toMatch(/without the files and running shells/);
    expect(view.consequence).toMatch(/default environment does not change/);
    expect(await envOf(conversationId)).toBe(laptop.id);

    const response = await click(proposal, allow(staging));
    expect(response.status).toBe(200);
    const { outcome } = await response.json();
    const workspaceId = await findWorkspaceOfConversation(conversationId);
    expect(outcome).toMatchObject({ outcome: 'allowed', workspaceId, environment: { id: staging.id, label: 'staging', substrate: 'sprite', driveId: teamDriveId } });
    expect((await findServerAnsweredToolCall(proposal))?.output).toEqual(outcome);

    // Omitted ids: the one resolver bash, files, git and copy ask, and the session workers and shells join.
    const ctx = await resolveSandboxActorContext(contextOf(surface, conversationId));
    if ('error' in ctx) throw new Error(ctx.error);
    expect(ctx).toMatchObject({ boundEnvironmentId: staging.id });
    expect(await productionResolveEnvironmentTarget({ ctx, actor: person.actor, environmentId: conversationId })).toMatchObject({ ok: true, target: { label: 'staging', substrate: 'sprite', driveId: teamDriveId }, payer: { driveId: teamDriveId } });
    expect(await resolveCallerSessionForWorker(conversationId, person.actor)).toMatchObject({ ok: true, session: { id: workspaceId, envId: staging.id } });

    // Nothing else moved.
    expect(await readAssistantEnvironmentDefault(person.userId)).toBe(laptop.id);
    expect(await findWorkspaceOfConversation(neighbour)).toBe(oldWorkspace);
    expect(await envOf(neighbour)).toBe(laptop.id);
    expect(await listShells(oldWorkspace)).toHaveLength(1);
    expect((await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.id, oldWorkspace)))[0].endedAt).toBeNull();
  });

  it('given an unavailable default and no workspace yet, should place it and leave the default alone', async () => {
    await writeAssistantEnvironmentDefault(person.userId, laptop.id);
    await pause(laptop, true);
    const conversationId = await conversation('imago');
    const { outcome } = await (await click(await propose('imago', conversationId, staging.id), allow(staging))).json();
    expect(outcome.outcome).toBe('allowed');
    expect(await envOf(conversationId)).toBe(staging.id);
    expect(await readAssistantEnvironmentDefault(person.userId)).toBe(laptop.id);
  });

  it('moving to a computer says its own setting still applies, and changes nothing about it', async () => {
    const conversationId = await conversation('imago');
    const before = await machineRow(laptop);
    const proposal = await propose('imago', conversationId, laptop.id);
    expect((await read(proposal)).view.consequence).toMatch(/must ask you first still applies/);
    expect((await (await click(proposal, allow(laptop))).json()).outcome).toMatchObject({ outcome: 'allowed', environment: { substrate: 'local' } });
    expect(await envOf(conversationId)).toBe(laptop.id);
    expect(await machineRow(laptop)).toEqual(before);
  });

  it('Deny moves nothing, and neither does reading it or a tool result sent as if allowed', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(laptop, [conversationId]);
    const proposal = await propose('imago', conversationId, staging.id);
    await read(proposal);
    const forged = { outcome: 'allowed', environment: { id: staging.id, label: 'staging', substrate: 'sprite', driveId: teamDriveId }, message: 'ok' };
    expect(await applyAskUserResultsToPageMessage({
      messageId: proposal.messageId, pageId: person.imagoPageId, conversationId, results: [{ toolCallId: proposal.toolCallId, output: forged }],
    })).toEqual({ merged: false });
    expect(await findWorkspaceOfConversation(conversationId)).toBe(oldWorkspace);

    expect((await (await click(proposal, { decision: 'deny' })).json()).outcome.outcome).toBe('denied');
    expect((await (await click(proposal, allow(staging))).json()).outcome.outcome).toBe('denied');
    expect(await findWorkspaceOfConversation(conversationId)).toBe(oldWorkspace);
    expect(await liveWorkspaces()).toBe(1);
  });

  it('allowed several times at once, or proposed again, moves once', async () => {
    const conversationId = await conversation('imago');
    const proposal = await propose('imago', conversationId, staging.id);
    const answers = await Promise.all([1, 2, 3].map(async () => (await click(proposal, allow(staging))).json()));
    for (const answer of answers) expect(answer.outcome).toEqual(answers[0].outcome);
    const again = await (await click(await propose('imago', conversationId, staging.id), allow(staging))).json();
    expect(again.outcome).toMatchObject({ outcome: 'allowed', workspaceId: answers[0].outcome.workspaceId, message: expect.stringContaining('already runs') });
    expect(await liveWorkspaces()).toBe(1);
  });

  it.each([
    ['another id', () => ({ environmentId: laptop.id })],
    ['no id', () => ({ environmentId: undefined })],
    ['another name', () => ({ name: 'production' })],
    ['another drive', () => ({ driveId: person.homeId })],
  ])('given an Allow of %s than the one shown, should move nothing and stay open', async (_label, changes) => {
    const conversationId = await conversation('imago');
    const proposal = await propose('imago', conversationId, staging.id);
    expect((await click(proposal, allow(staging, changes()))).status).toBe(409);
    expect(await envOf(conversationId)).toBeNull();
    expect((await findServerAnsweredToolCall(proposal))?.output).toBeUndefined();
  });

  it('given reach was lost after the card was shown, should refuse and leave the binding', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(staging, [conversationId]);
    const proposal = await propose('imago', conversationId, laptop.id);
    expect((await read(proposal)).view.blocked).toBeNull();
    await pause(laptop, true);
    expect((await (await click(proposal, allow(laptop))).json()).outcome).toMatchObject({ outcome: 'refused', message: expect.stringContaining('Nothing was') });
    expect(await findWorkspaceOfConversation(conversationId)).toBe(oldWorkspace);
    expect(await liveWorkspaces()).toBe(1);
  });

  it('given an environment out of reach, should not describe it', async () => {
    const { view } = await read(await propose('imago', await conversation('imago'), strangerEnvId));
    expect(view).toMatchObject({ name: strangerEnvId, driveId: null, driveName: null, blocked: expect.any(String) });
    expect(JSON.stringify(view)).not.toContain('not yours');
  });

  it('is never honoured for an ordinary page agent', async () => {
    const agent = await factories.createPage(teamDriveId, { title: 'Agent', type: 'AI_CHAT' });
    const conversationId = createId();
    await db.insert(conversations).values({ id: conversationId, type: 'page', contextId: agent.id, userId: person.userId, isActive: true });
    expect((await click(await propose('imago', conversationId, staging.id, agent.id), allow(staging))).status).toBe(404);
    expect(await envOf(conversationId)).toBeNull();
  });

  it('at the session limit is refused in words, with the binding as it was', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(staging, [conversationId]);
    await db.insert(agentWorkspaces).values(Array.from({ length: MAX_ACTIVE_WORKSPACES_PER_OWNER }, () => ({ ownerId: person.userId, driveId: person.homeId, name: 'Busy' })));
    const { outcome } = await (await click(await propose('imago', conversationId, laptop.id), allow(laptop))).json();
    expect(outcome).toMatchObject({ outcome: 'refused', reason: 'session_limit_reached', message: expect.stringContaining('End a session first') });
    expect(await findWorkspaceOfConversation(conversationId)).toBe(oldWorkspace);
  });

  it('given the new workspace could not take it, should put it back, even where the old environment is out of reach', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(laptop, [conversationId]);
    await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, laptop.id));
    try {
      vi.spyOn(conversationRepository, 'getConversation').mockResolvedValue(null);
      expect(await moveConversationToEnvironment({ conversationId, actor: person.actor, environmentId: staging.id, origin: {} })).toEqual({ ok: false, reason: 'move_failed' });
      expect(await findWorkspaceOfConversation(conversationId)).toBe(oldWorkspace);
      expect(await liveWorkspaces()).toBe(1);
    } finally {
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: true }).where(eq(driveEnvs.id, laptop.id));
    }
  });

  it('given the join committed but its answer was lost, should keep the conversation and its new session', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(laptop, [conversationId]);
    const write = nodeRuntime.applyWorkspaceMembershipWrite;
    vi.spyOn(nodeRuntime, 'applyWorkspaceMembershipWrite').mockImplementation(async (input) => {
      const result = await write(input);
      if (input.workspaceId !== oldWorkspace) throw new Error('connection lost');
      return result;
    });
    const moved = await moveConversationToEnvironment({ conversationId, actor: person.actor, environmentId: staging.id, origin: {} });
    expect(moved).toMatchObject({ ok: true, moved: true });
    expect(await findSessionForConversation(conversationId)).toMatchObject({ envId: staging.id, endedAt: null });
  });

  it('given a concurrent call bound it elsewhere in the gap, should still reach the target', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(laptop, [conversationId]);
    const other = await bind(laptop, []);
    let raced = false;
    const write = nodeRuntime.applyWorkspaceMembershipWrite;
    vi.spyOn(nodeRuntime, 'applyWorkspaceMembershipWrite').mockImplementation(async (input) => {
      const result = await write(input);
      if (!raced && input.workspaceId === oldWorkspace) {
        raced = true;
        expect(await claimConversationInSession({ conversationId, actor: person.actor, workspaceId: other })).toBe('claimed');
      }
      return result;
    });
    expect(await moveConversationToEnvironment({ conversationId, actor: person.actor, environmentId: staging.id, origin: {} })).toMatchObject({ ok: true, moved: true });
    expect(raced).toBe(true);
    expect(await envOf(conversationId)).toBe(staging.id);
  });

  it('given it cannot be put back either, should say it left its workspace and still end the new session', async () => {
    const conversationId = await conversation('imago');
    const oldWorkspace = await bind(laptop, [conversationId]);
    const proposal = await propose('imago', conversationId, staging.id);
    const write = nodeRuntime.applyWorkspaceMembershipWrite;
    let left = false;
    vi.spyOn(nodeRuntime, 'applyWorkspaceMembershipWrite').mockImplementation(async (input) => {
      if (left) throw new Error('write failed');
      left = true;
      return write(input);
    });
    const { outcome } = await (await click(proposal, allow(staging))).json();
    expect(outcome).toMatchObject({ outcome: 'refused', reason: 'left_workspace', message: expect.stringContaining('has left its previous workspace') });
    expect(outcome.message).not.toContain('Nothing was moved');
    const live = await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.ownerId, person.userId));
    expect(live.filter((row) => row.endedAt === null).map((row) => row.id)).toEqual([oldWorkspace]);
  });
});
