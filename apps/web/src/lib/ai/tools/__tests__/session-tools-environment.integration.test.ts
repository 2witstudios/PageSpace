/**
 * #3318 against real rows and the REAL environment resolver: a conversation
 * whose own sandbox cannot start still gets a shell on a healthy environment,
 * and an id the person may not reach is refused exactly as `bash` refuses it.
 * Only the machine itself (provisioning, PTY IO) is faked.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { Tool } from 'ai';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations } from '@pagespace/db/schema/conversations';
import { agentWorkspaces, agentWorkspaceShells } from '@pagespace/db/schema/agent-workspaces';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { accessLevelOps } from '@pagespace/lib/env-bridge/access-level';
import { ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { ensureGlobalSandboxSession, findSessionForConversation } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { createDbSessionShellStore } from '@pagespace/lib/services/agent-workspaces/workspace-shells-store';
import { buildSessionToolsDeps } from '../session-tools-runtime';
import { createSessionTools } from '../session-tools';
import { buildSandboxTools } from '../sandbox-tools-runtime';

const machines = vi.hoisted(() => ({ healthyEnvId: null as string | null }));
vi.mock('@/lib/agent-workspaces/agent-workspaces-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent-workspaces/agent-workspaces-runtime')>();
  return {
    ...actual,
    provisionSessionSandbox: vi.fn(async (row: { envId: string | null }) =>
      row.envId !== null && row.envId === machines.healthyEnvId
        ? { ok: true as const, sandboxId: 'sprite-healthy', resumed: true }
        : { ok: false as const, reason: 'provision_failed' as const, detail: 'own sandbox is down' }),
  };
});

let dbAvailable = false;

describe('shells on a named environment', { timeout: 20_000 }, () => {
  beforeAll(async () => {
    try {
      await db.select().from(pages).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('session-tools-environment.integration.test.ts', error);
    }
  });
  beforeEach(() => vi.stubEnv('CODE_EXECUTION_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());

  async function scenario() {
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const actor = credentialActor(owner.id, null);
    const drive = await factories.createDrive(owner.id);
    const [env] = await db.insert(driveEnvs).values({ driveId: drive.id, createdBy: owner.id, costOwnerId: owner.id, name: 'video-pipeline' }).returning();
    machines.healthyEnvId = env.id;
    const conversationId = createId();
    await resolveOrCreateConversation(owner.id, conversationId);
    expect((await ensureGlobalSandboxSession(conversationId, actor)).ok).toBe(true);

    const shellIo = {
      read: vi.fn(async () => ({ ok: true as const, live: true, hasOutput: true, output: 'DONE_0' })),
      send: vi.fn(async () => ({ ok: true as const, delivered: true as const })),
    };
    const tools = createSessionTools({ ...buildSessionToolsDeps(), shellIo });
    const call = (tool: Tool, input: object, context: object = {}) =>
      (tool.execute as (input: object, options: object) => Promise<Record<string, unknown>>)(input, {
        toolCallId: 'call', messages: [],
        experimental_context: { userId: owner.id, accessActor: actor, conversationId, chatSource: { type: 'global' }, ...context },
      });
    return { owner, drive, env, conversationId, tools, call, shellIo };
  }

  it('opens, lists, drives and closes a shell on the environment while the own sandbox is unavailable', async () => {
    if (!dbAvailable) return;
    const { owner, env, conversationId, tools, call, shellIo } = await scenario();
    const environment = { id: env.id, label: 'video-pipeline' };

    expect(await call(tools.spawn_shell, {})).toMatchObject({ success: false, error: expect.stringContaining('own sandbox is down') });

    const opened = await call(tools.spawn_shell, { environmentId: env.id, name: 'render' });
    expect(opened, JSON.stringify(opened)).toMatchObject({ success: true, name: 'render', environment });
    const shellId = opened.shellId as string;
    const [row] = await db.select().from(agentWorkspaceShells).where(eq(agentWorkspaceShells.id, shellId));
    const [workspace] = await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.id, row.workspaceId));
    expect(workspace).toMatchObject({ envId: env.id, ownerId: owner.id });
    expect(workspace.id).not.toBe((await findSessionForConversation(conversationId))?.id);

    expect((await call(tools.list_sessions, {})).shells).toEqual([{ shellId, name: 'render', createdAt: expect.any(String), environment }]);
    expect(await call(tools.send_shell, { shellId, keystrokes: 'render\n' })).toMatchObject({ success: true, environment });
    expect(shellIo.send).toHaveBeenCalledWith(expect.objectContaining({ shellId, assistantConversationId: conversationId }));
    expect(await call(tools.read_shell, { shellId })).toMatchObject({ success: true, output: 'DONE_0', environment });

    expect(await call(tools.kill_shell, { shellId })).toEqual({ success: true, shellId, killed: true, environment });
    expect(await db.select().from(agentWorkspaceShells).where(eq(agentWorkspaceShells.id, shellId))).toEqual([]);
  });

  it('stops answering for a shell once its workspace has ended', async () => {
    if (!dbAvailable) return;
    const { env, tools, call, shellIo } = await scenario();
    const { shellId } = await call(tools.spawn_shell, { environmentId: env.id });
    await db.update(agentWorkspaces).set({ endedAt: new Date() }).where(eq(agentWorkspaces.envId, env.id));
    expect(await call(tools.read_shell, { shellId })).toMatchObject({ success: false });
    expect(await call(tools.kill_shell, { shellId })).toMatchObject({ killed: false });
    expect((await call(tools.list_sessions, {})).shells).toEqual([]);
    expect(shellIo.read).not.toHaveBeenCalled();
  });

  it('keeps a terminal the owner opened on their own computer from an assistant whose commands there wait for a click', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    const { owner, drive, tools, call, shellIo } = await scenario();
    const [machine] = await db.insert(driveEnvs)
      .values({ driveId: drive.id, name: 'laptop', substrate: 'local', visibleToGlobalAssistant: true, createdBy: owner.id }).returning();
    await db.insert(driveEnvLocal).values({
      envId: machine.id, ownerId: owner.id, label: 'laptop', enrollmentId: `enr_${machine.id}`, machinePublicKey: 'pk',
      machineKeyFingerprint: 'fp', serverKeyId: 'k1', enrolledAt: new Date(), lastSeenAt: new Date(), serverPolicy: { ops: accessLevelOps('ask_me'), checkpoint: false }, accessLevel: 'ask_me', effectiveAccessLevel: 'ask_me',
    });
    const [workspace] = await db.insert(agentWorkspaces).values({ driveId: drive.id, ownerId: owner.id, envId: machine.id, name: 'By hand' }).returning();
    const [{ id: shellId }] = await db.insert(agentWorkspaceShells).values({ workspaceId: workspace.id, ownerId: owner.id, name: 'mine', agentType: 'shell' }).returning();

    expect((await call(tools.list_sessions, {})).shells).toEqual([]);
    for (const [tool, input] of [[tools.send_shell, { shellId, keystrokes: 'ls\n' }], [tools.read_shell, { shellId }], [tools.kill_shell, { shellId }]] as const) {
      expect(await call(tool, input)).toMatchObject({ success: false, error: expect.stringContaining('asks its owner') });
    }
    expect(shellIo.send).not.toHaveBeenCalled();
    expect(shellIo.read).not.toHaveBeenCalled();

    // Full access, confirmed by the machine: bash runs there without a click, so a shell may too.
    await db.update(driveEnvLocal).set({ accessLevel: 'full_access', effectiveAccessLevel: 'full_access' }).where(eq(driveEnvLocal.envId, machine.id));
    expect((await call(tools.list_sessions, {})).shells).toMatchObject([{ shellId, environment: { id: machine.id } }]);
    expect(await call(tools.read_shell, { shellId })).toMatchObject({ success: true });
  });

  it('refuses an unknown id, and another person\'s environment, as bash does; neither creates a workspace', async () => {
    if (!dbAvailable) return;
    const { tools, call } = await scenario();
    const stranger = await factories.createUser({ subscriptionTier: 'pro' });
    const theirs = await factories.createDrive(stranger.id);
    const [foreign] = await db.insert(driveEnvs).values({ driveId: theirs.id, createdBy: stranger.id, costOwnerId: stranger.id, name: 'Theirs' }).returning();

    for (const environmentId of [createId(), foreign.id]) {
      const refusal = { success: false, error: ENV_UNREACHABLE_MESSAGE };
      expect(await call(tools.spawn_shell, { environmentId })).toEqual(refusal);
      expect(await call(buildSandboxTools().bash, { environmentId, command: 'pwd' })).toEqual(refusal);
    }
    expect(await db.select().from(agentWorkspaces).where(eq(agentWorkspaces.envId, foreign.id))).toEqual([]);
  });

  it('gives a page agent, and another person, no way to a shell on an environment', async () => {
    if (!dbAvailable) return;
    const { owner, drive, env, tools, call, shellIo } = await scenario();
    const { shellId } = await call(tools.spawn_shell, { environmentId: env.id });
    expect(shellId).toEqual(expect.any(String));

    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Agent' });
    const pageThread = createId();
    await db.insert(conversations).values({ id: pageThread, userId: owner.id, type: 'page', contextId: agent.id, isActive: true });
    const asPageAgent = { conversationId: pageThread, chatSource: { type: 'page', agentPageId: agent.id } };
    expect(await call(tools.spawn_shell, { environmentId: env.id }, asPageAgent)).toEqual({ success: false, error: ENV_UNREACHABLE_MESSAGE });

    const other = await factories.createUser({ subscriptionTier: 'pro' });
    const otherThread = createId();
    await resolveOrCreateConversation(other.id, otherThread);
    const asOther = { userId: other.id, accessActor: credentialActor(other.id, null), conversationId: otherThread };

    for (const context of [asPageAgent, asOther]) {
      expect(await call(tools.send_shell, { shellId, keystrokes: 'ls\n' }, context)).toMatchObject({ success: false });
      expect(await call(tools.read_shell, { shellId }, context)).toMatchObject({ success: false });
      expect(await call(tools.kill_shell, { shellId }, context)).toMatchObject({ killed: false });
      expect((await call(tools.list_sessions, {}, context)).shells).toEqual([]);
    }
    expect(shellIo.send).not.toHaveBeenCalled();
    expect(shellIo.read).not.toHaveBeenCalled();
  });

  it('holds a conversation in the computer\'s own workspace to terminals an assistant opened with approval', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    const { owner, drive, conversationId, tools, call, shellIo } = await scenario();
    const [machine] = await db.insert(driveEnvs)
      .values({ driveId: drive.id, name: 'laptop', substrate: 'local', visibleToGlobalAssistant: true, createdBy: owner.id }).returning();
    await db.insert(driveEnvLocal).values({
      envId: machine.id, ownerId: owner.id, label: 'laptop', enrollmentId: `enr_${machine.id}`, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1',
      enrolledAt: new Date(), lastSeenAt: new Date(), serverPolicy: { ops: accessLevelOps('ask_me'), checkpoint: false }, accessLevel: 'ask_me', effectiveAccessLevel: 'ask_me',
    });
    const own = await findSessionForConversation(conversationId);
    await db.update(agentWorkspaces).set({ envId: machine.id }).where(eq(agentWorkspaces.id, own!.id));
    const store = await createDbSessionShellStore();
    const reserve = (name: string) => store.create({ workspaceId: own!.id, ownerId: owner.id, name, agentType: 'shell', command: null, now: new Date() });
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms);

    // Before the column existed: nobody recorded, so the owner's.
    const old = await reserve('old');
    await db.update(agentWorkspaceShells).set({ openedBy: null, coldTail: 'private', coldTailHasOutput: true }).where(eq(agentWorkspaceShells.id, old.id));
    const byHand = await reserve('by-hand');
    await store.recordOpened({ id: byHand.id, openedBy: 'owner', openedAt: at(0) });
    await store.recordColdTail({ id: byHand.id, tail: 'private', hasOutput: true, endedAt: at(10), openedBy: 'owner' });
    const mine = await reserve('mine');
    await store.recordOpened({ id: mine.id, openedBy: 'assistant_approved', openedAt: at(0) });

    const listed = (await call(tools.list_sessions, {})).shells as Array<{ shellId: string; unavailable?: string }>;
    expect(listed.filter((shell) => shell.unavailable === undefined).map((shell) => shell.shellId)).toEqual([mine.id]);
    expect(listed).toHaveLength(3);
    for (const shellId of [old.id, byHand.id]) {
      expect(await call(tools.read_shell, { shellId })).toMatchObject({ success: false });
      expect(await call(tools.send_shell, { shellId, keystrokes: 'ls\n' })).toMatchObject({ success: false });
    }
    expect(shellIo.read).not.toHaveBeenCalled();
    expect(shellIo.send).not.toHaveBeenCalled();
    expect(await call(tools.read_shell, { shellId: mine.id })).toMatchObject({ success: true });

    // An assistant's terminal on the same shell takes the owner's output with it, and a late write cannot bring it back.
    await store.recordOpened({ id: byHand.id, openedBy: 'assistant_approved', openedAt: at(20) });
    await store.recordColdTail({ id: byHand.id, tail: 'private', hasOutput: true, endedAt: at(15), openedBy: 'owner' });
    expect(await store.findById(byHand.id)).toMatchObject({ openedBy: 'assistant_approved', coldTail: null, coldTailHasOutput: false });

    await db.update(driveEnvLocal).set({ accessLevel: 'full_access', effectiveAccessLevel: 'full_access' }).where(eq(driveEnvLocal.envId, machine.id));
    expect(await call(tools.read_shell, { shellId: old.id })).toMatchObject({ success: true });
  });
});
