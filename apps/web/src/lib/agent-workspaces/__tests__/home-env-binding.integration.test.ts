/**
 * Auto-created sessions run in an ENV, not a fresh Sprite each (single-sandbox model).
 *
 * The bug this pins: every chat with the assistant spawned a session with
 * its own Sprite, nothing ended them, hibernated Sprites still counted as live,
 * and the owner hit the live-session cap with stale sessions. An env-bound
 * session holds NO Sprite of its own (CHECK `agent_workspaces_env_no_sprite_check`)
 * — it reads the env's — so binding auto-sessions to the owner's Home env
 * removes the pile-up at its source.
 *
 * Against a REAL migration-built Postgres, because the facts are the rows:
 * which env a session row carries, how many Home envs exist, and whether any
 * session row holds Sprite pointers.
 *
 * Requires DATABASE_URL → a running Postgres with migrations applied
 * (scripts/test-with-db.sh, port 5433). FAILS LOUDLY when no DB is reachable;
 * local runs without Docker opt out explicitly with ALLOW_SKIP_DB_TESTS=1.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, isNotNull } from '@pagespace/db/operators';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { organizations, orgMembers } from '@pagespace/db/schema/organizations';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { factories } from '@pagespace/db/test/factories';
import { requireDb } from '@pagespace/db/test/require-db';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { defaultSandboxBillingDeps } from '@pagespace/lib/services/sandbox/sandbox-billing';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { GET as readEnvironments, PUT as saveEnvironment, DELETE as revokeMachine } from '@/app/api/user/assistant-environments/route';
import { POST as openWorkspace } from '@/app/api/agent-workspaces/route';
import { buildGitSandboxTools } from '@/lib/ai/tools/sandbox-git-tools-runtime';
import { copyContentTools } from '@/lib/ai/tools/copy-content-tools-runtime';
import { createSandboxTools } from '@/lib/ai/tools/sandbox-tools';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { imagoChat, imagoPageOf, openImagoSession } from '@/test/imago-chat';
import { users } from '@pagespace/db/schema/auth';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { storeImagoDriveChoice } from '@pagespace/lib/agents/imago-reach';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import { buildRealSandboxRunDeps, productionListReachableEnvironments, productionResolveEnvironmentTarget, productionSandboxDiscoveryGate, productionSandboxGate, resolveSandboxActorContext } from '@/lib/ai/tools/sandbox-tools-runtime';
import { conversations } from '@pagespace/db/schema/conversations';
import { ENV_UNREACHABLE_MESSAGE } from '@pagespace/lib/env-bridge/decide-env-reach';
import {
  claimConversationInSession,
  ensureDriveSessionForConversation,
  ensureHomeEnvForOwner,
  findSessionForConversation,
  releaseAutoProvisionedConversations,
  spawnSession,
} from '../agent-workspaces-runtime';
import { productionBrowserGate } from '@/lib/ai/tools/browser-tools-runtime';
import { canRunCodeForSession } from '@pagespace/lib/services/agent-workspaces/agent-workspace-tenant';
import { buildSessionToolsDeps, resolveCallerSessionForWorker } from '@/lib/ai/tools/session-tools-runtime';
import { createSessionTools } from '@/lib/ai/tools/session-tools';

/** When set, automatic Home placement receives an organization policy refusal. */
const homeRefusal = vi.hoisted(() => ({ refuse: false }));

vi.mock('@/lib/drive-envs/drive-envs-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/drive-envs/drive-envs-runtime')>();
  return {
    ...actual,
    ensureHomeEnvInDrive: async (input: Parameters<typeof actual.ensureHomeEnvInDrive>[0]) =>
      homeRefusal.refuse
        ? { ok: false as const, reason: 'org_policy' as const, message: 'Persistent environments are off' }
        : actual.ensureHomeEnvInDrive(input),
  };
});

const localBridge = vi.hoisted(() => ({ environmentId: null as string | null, sendGrant: vi.fn() }));
vi.mock('@/lib/websocket/ws-env-connections', async (real) => ({
  ...(await real<typeof import('@/lib/websocket/ws-env-connections')>()),
  readEnvLiveConnection: (envId: string) => envId === localBridge.environmentId ? 'connected' : null,
  getAuthorizedEnvConnection: (envId: string) => envId === localBridge.environmentId ? {} : undefined,
}));
vi.mock('@/lib/env-bridge/bridge-client', async (real) => ({
  ...(await real<typeof import('@/lib/env-bridge/bridge-client')>()),
  getEnvBridgeClient: () => ({ sendGrant: localBridge.sendGrant }),
}));

let dbAvailable = false;

async function homeDriveIdOf(ownerId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: drives.id })
    .from(drives)
    .where(and(eq(drives.ownerId, ownerId), eq(drives.kind, 'HOME')))
    .limit(1);
  return row?.id ?? null;
}

async function homeEnvsOf(homeDriveId: string) {
  return db.select().from(driveEnvs).where(and(eq(driveEnvs.driveId, homeDriveId), eq(driveEnvs.isHome, true)));
}

async function pageConversation(ownerId: string, agentId: string): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, userId: ownerId, type: 'page', contextId: agentId, isActive: true });
  return id;
}


async function ownerRequest(userId: string) {
  const token = await sessionService.createSession({
    userId, type: 'user', scopes: ['*'], expiresInMs: 60_000, authentication: null,
  });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('expected a browser session');
  return (path: string, method = 'GET', body?: object): Request => new Request(`http://localhost:3000${path}`, {
    method,
    headers: {
      'content-type': 'application/json', origin: 'http://localhost:3000',
      cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'x-csrf-token': generateCSRFToken(claims.sessionId),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}

const environmentSettingsPath = '/api/user/assistant-environments';
const workspacePath = '/api/agent-workspaces';

// DB-backed: every ensure is several real round trips (Home drive, Home env,
// session insert, claim), so the default 5s is too tight — the same 20s the
// sibling runtime integration suite gives each test.
describe('auto-created sessions bind to an env (single-sandbox model)', { timeout: 20_000 }, () => {
  beforeAll(async () => {
    try {
      await db.select().from(pages).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('home-env-binding.integration.test.ts', error);
      dbAvailable = false;
    }
  });

  beforeEach(() => {
    homeRefusal.refuse = false;
    vi.stubEnv('WEB_APP_URL', 'http://localhost:3000');
  });
  afterEach(() => {
    localBridge.environmentId = null;
    localBridge.sendGrant.mockReset();
    vi.unstubAllEnvs();
  });

  it('persists a managed default for the assistant and preserves explicit and custom placement', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const actor = credentialActor(owner.id, null);
    const request = await ownerRequest(owner.id);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const [imago] = await db.select().from(userBuiltinAgents).where(and(eq(userBuiltinAgents.userId, owner.id), eq(userBuiltinAgents.key, 'imago')));
    const targetDrive = await factories.createDrive(owner.id);
    const userAgent = await factories.createPage(targetDrive.id, { type: 'AI_CHAT', title: 'Custom' });
    const [managed] = await db.insert(driveEnvs).values({
      driveId: targetDrive.id, createdBy: owner.id, costOwnerId: owner.id, name: 'Managed',
    }).returning();

    expect(await (await readEnvironments(request(environmentSettingsPath))).json()).toMatchObject({
      defaultEnvironmentId: null, environments: expect.arrayContaining([expect.objectContaining({
        env: expect.objectContaining({ id: managed.id }), selectable: true,
      })]),
    });
    expect((await saveEnvironment(request(environmentSettingsPath, 'PUT', { environmentId: managed.id }))).status).toBe(200);
    expect(await (await readEnvironments(request(environmentSettingsPath))).json()).toMatchObject({ defaultEnvironmentId: managed.id });
    for (const fields of [{}, { driveId: home.homeDriveId, agentPageId: imago.pageId }]) {
      const response = await openWorkspace(request(workspacePath, 'POST', fields));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(201);
      expect(await findSessionForConversation(body.conversationId)).toMatchObject({ driveId: targetDrive.id, envId: managed.id });
    }
    const assistantThread = await pageConversation(owner.id, imago.pageId);
    const workerConversation = createId();
    const worker = await buildSessionToolsDeps().createWorkerSession({
      actor, callerConversationId: assistantThread, conversationId: workerConversation, agentPageId: imago.pageId,
      name: 'Assistant worker', workspace: 'new', allowedDriveIds: [],
    });
    expect(worker).toMatchObject({ ok: true });
    expect(await findSessionForConversation(workerConversation)).toMatchObject({ driveId: targetDrive.id, envId: managed.id });
    const explicit = await openWorkspace(request(workspacePath, 'POST', {
      driveId: home.homeDriveId, agentPageId: imago.pageId, envId: home.envId,
    }));
    expect(explicit.status).toBe(201);
    expect(await findSessionForConversation((await explicit.json()).conversationId)).toMatchObject({ envId: home.envId });
    const custom = await pageConversation(owner.id, userAgent.id);
    expect(await resolveCallerSessionForWorker(custom, actor)).toMatchObject({ ok: true, session: { driveId: targetDrive.id, envId: null } });

    const toClaim = await pageConversation(owner.id, imago.pageId);
    const claim = { firstThing: 'claim', conversationId: toClaim };
    await storeImagoDriveChoice(db, owner.id, targetDrive.id, false);
    const refused = await openWorkspace(request(workspacePath, 'POST', claim));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ reason: 'assistant_default_unavailable' });
    expect(await findSessionForConversation(toClaim)).toBeNull();
    expect((await openWorkspace(request(workspacePath, 'POST', { ...claim, useHomeForSession: true }))).status).toBe(201);
    expect(await findSessionForConversation(toClaim)).toMatchObject({ envId: home.envId });
    expect(await (await readEnvironments(request(environmentSettingsPath))).json()).toMatchObject({ defaultEnvironmentId: managed.id });
  });

  it('names the sign-in refusal for an org environment the caller can otherwise reach', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const outsider = await factories.createUser();
    const [org] = await db.insert(organizations).values({
      ownerId: owner.id, name: 'Passkey org', slug: `passkey-${createId()}`, policies: { requireStrongSignIn: true },
    }).returning();
    await db.insert(orgMembers).values({ orgId: org.id, userId: owner.id, role: 'OWNER' });
    const drive = await factories.createDrive(owner.id, { orgId: org.id, orgVisibility: 'OPEN' });
    const [env] = await db.insert(driveEnvs).values({
      driveId: drive.id, createdBy: owner.id, costOwnerId: owner.id, name: 'Managed',
    }).returning();
    const save = async (userId: string) => {
      const request = await ownerRequest(userId);
      return saveEnvironment(request(environmentSettingsPath, 'PUT', { environmentId: env.id }));
    };

    const refused = await save(owner.id);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'org_strong_sign_in_required' });

    const inaccessible = await save(outsider.id);
    expect(inaccessible.status).toBe(409);
    expect(await inaccessible.json()).not.toHaveProperty('code');
  });

  it('uses the live local default and target payer for the first call', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const payer = await factories.createUser({ subscriptionTier: 'pro' });
    const actor = credentialActor(owner.id, null);
    const request = await ownerRequest(owner.id);
    const nonOwnerRequest = await ownerRequest(payer.id);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const [imago] = await db.select().from(userBuiltinAgents).where(and(eq(userBuiltinAgents.userId, owner.id), eq(userBuiltinAgents.key, 'imago')));
    const newThread = () => pageConversation(owner.id, imago.pageId);
    const targetDrive = await factories.createDrive(payer.id);
    const [machine] = await db.insert(driveEnvs).values({
      driveId: targetDrive.id, createdBy: payer.id, costOwnerId: payer.id,
      name: 'Local default', substrate: 'local', visibleToGlobalAssistant: true,
    }).returning();
    await db.insert(driveEnvLocal).values({
      envId: machine.id, ownerId: owner.id, label: 'Local default', enrollmentId: `enr_${machine.id}`,
      machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'key1', enrolledAt: new Date(),
      serverPolicy: { ops: ['exec'], checkpoint: false },
    });
    const setLocalDefault = () => saveEnvironment(request(environmentSettingsPath, 'PUT', { environmentId: machine.id }));
    expect((await setLocalDefault()).status).toBe(409); // offline
    localBridge.environmentId = machine.id;
    expect((await saveEnvironment(nonOwnerRequest(environmentSettingsPath, 'PUT', { environmentId: machine.id }))).status).toBe(409);
    expect((await setLocalDefault()).status).toBe(200);
    const conversationId = await newThread();
    const chatSource = { type: 'page' as const, agentPageId: imago.pageId };
    const context = { userId: owner.id, accessActor: actor, conversationId, chatSource };
    const ctx = await resolveSandboxActorContext(context);
    if ('error' in ctx) throw new Error(ctx.error);
    const resolved = await productionResolveEnvironmentTarget({ actor, ctx, environmentId: conversationId });
    if (!resolved.ok) throw new Error(resolved.error);
    expect(resolved.payer).toMatchObject({ driveId: targetDrive.id, ownerId: payer.id });
    expect(resolved.target).toMatchObject({ preferredEnvironmentId: machine.id, substrate: 'local' });
    expect(await buildRealSandboxRunDeps({ actor }).resolveBillingSession?.({ ...ctx, environment: resolved.target }))
      .toMatchObject({ driveId: targetDrive.id, ownerId: owner.id });
    expect(await findSessionForConversation(conversationId)).toMatchObject({ envId: machine.id, driveId: home.homeDriveId });
    const workerThread = await newThread();
    expect(await resolveCallerSessionForWorker(workerThread, actor)).toMatchObject({ ok: true, session: { envId: machine.id } });

    localBridge.environmentId = null;
    const unboundThread = await newThread();
    const offlineContext = await resolveSandboxActorContext({ ...context, conversationId: unboundThread });
    if ('error' in offlineContext) throw new Error(offlineContext.error);
    expect(await productionResolveEnvironmentTarget({ actor, ctx: offlineContext, environmentId: unboundThread }))
      .toMatchObject({ ok: false, reason: 'assistant_default_unavailable' });
    expect(await productionResolveEnvironmentTarget({ actor, ctx: offlineContext, environmentId: home.envId }))
      .toMatchObject({ ok: true, target: { id: home.envId, kind: 'environment' } });
    expect(await findSessionForConversation(unboundThread)).toBeNull();

    const options = { toolCallId: 'first-use', messages: [], experimental_context: { ...context, conversationId: unboundThread } };
    const dispatch = vi.fn();
    const workers = createSessionTools({ ...buildSessionToolsDeps(), dispatch });
    const callerRecovery = { kind: 'conversation', conversationId: unboundThread };
    const blocked = { success: false, reason: 'assistant_default_unavailable', recovery: callerRecovery };
    const copy = { from: { kind: 'file', path: 'report.md' }, to: { kind: 'file', path: 'copy.md' } };
    expect(await buildGitSandboxTools().git_status.execute?.({}, options)).toMatchObject(blocked);
    // #3320: an API-only GitHub tool is not stopped by the machine. It gets past the gate, to the account check.
    expect(await buildGitSandboxTools().gh_search.execute?.({ type: 'repos', query: 'x' }, options))
      .toMatchObject({ success: false, error: expect.stringContaining('No GitHub connection found') });
    expect(await copyContentTools.copy_content.execute?.(copy, options)).toMatchObject(blocked);
    // Named, the healthy Home environment is reached past the unavailable default (#3319); an unknown id is refused.
    const copyInto = (environmentId: string) => copyContentTools.copy_content.execute?.({ ...copy, from: { ...copy.from, environmentId }, to: { ...copy.to, environmentId } }, options);
    const reached = await copyInto(home.envId);
    expect(reached).toMatchObject({ environment: { id: home.envId } });
    expect(reached).not.toHaveProperty('reason');
    const unknown = await copyInto(createId());
    expect(unknown).toMatchObject({ success: false, message: ENV_UNREACHABLE_MESSAGE });
    expect(unknown).not.toHaveProperty('environment');
    expect(await workers.spawn_session.execute?.({ name: 'Worker', prompt: 'Check the report' }, options)).toMatchObject(blocked);
    const freshRecovery = {
      kind: 'worker_workspace',
      driveId: home.homeDriveId,
      agentPageId: imago.pageId,
      name: 'Report workspace',
    };
    expect(await workers.spawn_session.execute?.({
      name: 'Worker', prompt: 'Check the report', workspace: 'new', workspaceName: 'Report workspace',
    }, options)).toMatchObject({ success: false, reason: 'assistant_default_unavailable', recovery: freshRecovery });
    expect(dispatch).not.toHaveBeenCalled();
    expect(localBridge.sendGrant).not.toHaveBeenCalled();
    expect(await findSessionForConversation(unboundThread)).toBeNull();

    const freshHome = await openWorkspace(request(workspacePath, 'POST', {
      driveId: freshRecovery.driveId, agentPageId: freshRecovery.agentPageId, name: freshRecovery.name, useHomeForSession: true,
    }));
    const ready = await freshHome.json();
    expect(freshHome.status, JSON.stringify(ready)).toBe(201);
    expect(await findSessionForConversation(ready.conversationId)).toMatchObject({ envId: home.envId });
    expect(await findSessionForConversation(unboundThread)).toBeNull();
    expect((await openWorkspace(request(workspacePath, 'POST', {
      firstThing: 'claim', conversationId: unboundThread, useHomeForSession: true,
    }))).status).toBe(201);
    expect(await findSessionForConversation(unboundThread)).toMatchObject({ envId: home.envId });

    const revokePath = `${environmentSettingsPath}?environmentId=${machine.id}`;
    expect((await revokeMachine(nonOwnerRequest(revokePath, 'DELETE'))).status).toBe(404);
    expect((await revokeMachine(request(revokePath, 'DELETE'))).status).toBe(200);
    const saved = await (await readEnvironments(request(environmentSettingsPath))).json();
    expect(saved).toMatchObject({
      defaultEnvironmentId: machine.id, environments: expect.arrayContaining([expect.objectContaining({
        env: expect.objectContaining({ id: machine.id }), revoked: true, selectable: false,
      })]),
    });
    expect(await findSessionForConversation(conversationId)).toMatchObject({ envId: machine.id });
    expect(await resolveCallerSessionForWorker(await newThread(), actor)).toMatchObject({ ok: false, reason: 'assistant_default_unavailable' });
  });

  it('checks the live target and preserves Home', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const payer = await factories.createUser({ subscriptionTier: 'pro' });
    const actor = credentialActor(owner.id, null);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const [pointer] = await db.select().from(userBuiltinAgents).where(and(eq(userBuiltinAgents.userId, owner.id), eq(userBuiltinAgents.key, 'imago')));
    const conversationId = await pageConversation(owner.id, pointer.pageId);
    const chatSource = { type: 'page' as const, agentPageId: pointer.pageId };
    const call = { userId: owner.id, accessActor: actor, conversationId, chatSource };
    const assistantSurface = { imagoHomeDriveId: home.homeDriveId };
    expect(await resolveSandboxToolEligibilityForConversation(conversationId, assistantSurface, actor)).toBe(true);
    const worker = await resolveCallerSessionForWorker(conversationId, actor);
    expect(worker).toMatchObject({ ok: true, session: { envId: home.envId } });

    const drive = await factories.createDrive(payer.id);
    const [local] = await db.insert(driveEnvs).values({
      driveId: drive.id, createdBy: payer.id, costOwnerId: payer.id, name: 'Local', substrate: 'local', visibleToGlobalAssistant: true,
    }).returning();
    await db.insert(driveEnvLocal).values({
      envId: local.id, ownerId: owner.id, label: 'Local machine', enrollmentId: `enr_${local.id}`,
      machinePublicKey: 'test-public-key', machineKeyFingerprint: 'test-key-print', serverKeyId: 'test-key',
    });
    const ctx = await resolveSandboxActorContext(call);
    if ('error' in ctx) throw new Error(ctx.error);
    expect(ctx.conversationKind).toBe('global');
    const resolve = (environmentId: string) => productionResolveEnvironmentTarget({ ctx, actor, environmentId });
    expect(await productionListReachableEnvironments(ctx, actor)).toEqual(expect.arrayContaining([expect.objectContaining({ id: local.id })]));
    expect(await resolve(local.id)).toMatchObject({ ok: true, target: { id: local.id, substrate: 'local' }, payer: { ownerId: payer.id, tier: 'pro' } });
    expect(await resolve(conversationId)).toMatchObject({ ok: true, target: { kind: 'conversation', label: 'Home' } });
    expect((await findSessionForConversation(conversationId))?.envId).toBe(home.envId);

    await storeImagoDriveChoice(db, owner.id, drive.id, false);
    expect(await resolve(local.id)).toMatchObject({ ok: false });
    expect(await productionListReachableEnvironments(ctx, actor)).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: local.id })]));
    await storeImagoDriveChoice(db, owner.id, drive.id, true);
    await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, local.id));
    expect(await resolve(local.id)).toMatchObject({ ok: false });
    expect(await resolve(conversationId)).toMatchObject({ ok: true });

    await db.update(users).set({ subscriptionTier: 'free' }).where(eq(users.id, owner.id));
    expect(await resolve(conversationId)).toMatchObject({ ok: false });
    // With the operator switch on, a downgrade keeps Home, the one machine the Free plan includes.
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    expect(await resolve(conversationId)).toMatchObject({ ok: true, payer: { tier: 'free', homeEnvId: home.envId } });
    expect((await findSessionForConversation(conversationId))?.envId).toBe(home.envId);
  });


  it.each(['new', 'claim'] as const)('runs omitted bash on an other-drive local machine selected by Imago %s', async (entry) => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    vi.stubEnv('SPRITES_API_TOKEN', 'fixture-unused-sprites-token');
    vi.stubEnv('SANDBOX_CHECKPOINT_BEFORE_AGENT_BATCH', 'false');
    vi.stubEnv('WEB_APP_URL', 'http://localhost:3000');
    vi.stubEnv('CSRF_SECRET', 'test-csrf-secret-at-least-32-characters');
    const owner = await factories.createUser({ subscriptionTier: 'free' });
    const payer = await factories.createUser({ subscriptionTier: 'pro' });
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const [imago] = await db.select().from(userBuiltinAgents).where(and(eq(userBuiltinAgents.userId, owner.id), eq(userBuiltinAgents.key, 'imago')));
    await db.update(pages).set({ sandboxEnabled: false }).where(eq(pages.id, imago.pageId));
    const targetDrive = await factories.createDrive(payer.id);
    const [machine] = await db.insert(driveEnvs).values({
      driveId: targetDrive.id, createdBy: payer.id, costOwnerId: payer.id,
      name: 'Alternate machine', substrate: 'local', visibleToGlobalAssistant: true,
    }).returning();
    await db.insert(driveEnvLocal).values({
      envId: machine.id, ownerId: owner.id, label: 'Alternate machine', enrollmentId: `enr_${machine.id}`,
      machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'key1', enrolledAt: new Date(),
      serverPolicy: { ops: ['exec'], checkpoint: false },
    });
    localBridge.environmentId = machine.id;
    localBridge.sendGrant.mockImplementation(async ({ authorizeAssistantRequest }) => {
      expect(await authorizeAssistantRequest()).toBe(true);
      return { type: 'exec_result', grantId: 'fixture', exitCode: 0, stdoutB64: 'b2s=', stderrB64: '', truncated: false, sig: 'c2ln' };
    });
    const token = await sessionService.createSession({
      userId: owner.id, type: 'user', scopes: ['*'], expiresInMs: 60_000, authentication: null,
    });
    const claims = await sessionService.validateSession(token);
    if (!claims) throw new Error('expected a browser session');
    const input = entry === 'new'
      ? { agentPageId: imago.pageId, driveId: home.homeDriveId, envId: machine.id }
      : { firstThing: 'claim', conversationId: await pageConversation(owner.id, imago.pageId), envId: machine.id };
    const response = await openWorkspace(new Request('http://localhost:3000/api/agent-workspaces', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', origin: 'http://localhost:3000',
        cookie: `${COOKIE_CONFIG.session.name}=${token}`, 'x-csrf-token': generateCSRFToken(claims.sessionId),
      },
      body: JSON.stringify(input),
    }));
    const placed = await response.json();
    expect(response.status, JSON.stringify(placed)).toBe(201);
    const conversationId: string = placed.conversationId;
    const bound = await findSessionForConversation(conversationId);
    expect(bound).toMatchObject({ driveId: home.homeDriveId, envId: machine.id });
    if (!bound) throw new Error('expected a persisted local binding');

    const actor = credentialActor(owner.id, null);
    const resolveCharge = vi.fn(defaultSandboxBillingDeps.resolveCharge);
    const gate = vi.fn(async () => ({ allowed: true }));
    const tools = createSandboxTools({
      resolveContext: resolveSandboxActorContext, gate: productionSandboxGate, gateDiscovery: productionSandboxDiscoveryGate,
      listEnvironments: productionListReachableEnvironments, resolveEnvironment: productionResolveEnvironmentTarget,
      runDeps: (actor) => ({
        ...buildRealSandboxRunDeps({ actor }),
        buildEnv: () => ({}), measureStorage: undefined,
        billing: {
          resolveCharge, gate, trackUsage: async () => ({ persisted: true, creditsSettled: true }), releaseHold: async () => {},
        },
      }),
    });
    const options = { toolCallId: 'omitted-target', messages: [], experimental_context: {
      userId: owner.id, accessActor: actor, conversationId, chatSource: { type: 'page' as const, agentPageId: imago.pageId },
    } };
    const result = await tools.bash.execute?.({ command: 'pwd' }, options);
    expect(result, JSON.stringify(result)).toMatchObject({ success: true, stdout: 'ok' });
    expect(localBridge.sendGrant).toHaveBeenCalledWith(expect.objectContaining({
      envId: machine.id, principal: { userId: owner.id, sessionId: bound.id, conversationId }, assistant: true,
    }));

    await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, machine.id));
    expect(await tools.bash.execute?.({ command: 'pwd' }, options)).toMatchObject({ success: false });
    await db.update(driveEnvs).set({ visibleToGlobalAssistant: true }).where(eq(driveEnvs.id, machine.id));
    await storeImagoDriveChoice(db, owner.id, targetDrive.id, false);
    expect(await tools.bash.execute?.({ command: 'pwd' }, options)).toMatchObject({ success: false });
    expect(localBridge.sendGrant).toHaveBeenCalledOnce();
    // It ran on their own computer: nobody is charged, so nobody's credits are looked at.
    expect(resolveCharge).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(await findSessionForConversation(conversationId)).toMatchObject({ id: bound.id, envId: machine.id });
  });

  it('does not discover or dispatch to an excluded bound shell', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'pro' });
    const actor = credentialActor(owner.id, null);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const [pointer] = await db.select().from(userBuiltinAgents).where(and(eq(userBuiltinAgents.userId, owner.id), eq(userBuiltinAgents.key, 'imago')));
    const drive = await factories.createDrive(owner.id);
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    const [env] = await db.insert(driveEnvs).values({
      driveId: drive.id, createdBy: owner.id, costOwnerId: owner.id, name: 'Bound local machine',
      substrate: 'local', visibleToGlobalAssistant: true,
    }).returning();
    await db.insert(driveEnvLocal).values({
      envId: env.id, ownerId: owner.id, label: 'Bound local machine', enrollmentId: `enr_${env.id}`,
      machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1',
    });
    const bound = await spawnSession({ actor, driveId: home.homeDriveId, name: 'Bound' });
    if (!bound.ok) throw new Error('expected bound workspace');
    // Seed a persisted local binding without needing a connected daemon.
    await db.update(agentWorkspaces).set({ envId: env.id }).where(eq(agentWorkspaces.id, bound.session.id));

    const conversationId = await pageConversation(owner.id, pointer.pageId);
    expect(await claimConversationInSession({ conversationId, actor, workspaceId: bound.session.id })).toBe('claimed');
    const deps = buildSessionToolsDeps();
    expect(await deps.findOwnWorkspace(conversationId, actor)).toMatchObject({ workspaceId: bound.session.id });
    expect(await deps.listOwnWorkspaces({ actor, callerConversationId: conversationId })).toEqual(
      expect.arrayContaining([expect.objectContaining({ workspaceId: bound.session.id })]),
    );
    await storeImagoDriveChoice(db, owner.id, drive.id, false);
    const assistantSurface = { imagoHomeDriveId: home.homeDriveId };
    expect(await resolveSandboxToolEligibilityForConversation(conversationId, assistantSurface, actor)).toBe(true);
    expect(await deps.listOwnWorkspaces({ actor, callerConversationId: conversationId })).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ workspaceId: bound.session.id })]),
    );
    expect(await deps.createWorkerSession({
      conversationId: createId(), callerConversationId: conversationId, actor, agentPageId: null,
      name: 'Denied worker', workspace: bound.session.id, allowedDriveIds: [],
    })).toMatchObject({ ok: false, reason: 'workspace_not_found' });
    expect(await deps.findOwnWorkspace(conversationId, actor)).toBeNull();
    expect(await deps.ensureOwnSessionSandbox({ conversationId, actor, agentPageId: null })).toMatchObject({ ok: false });
    expect(await deps.spawnShell({ conversationId, actor, name: 'Denied' })).toMatchObject({ ok: false });

    const findShell = vi.fn(async () => ({
      shellId: 'stored-pty', workspaceId: bound.session.id, name: 'Private terminal',
      cold: { tail: 'private scrollback', at: new Date(), hasOutput: true },
    }));
    const tools = createSessionTools({ ...deps, findShell });
    const context = { userId: owner.id, accessActor: actor, conversationId };
    const options = { toolCallId: 'shell-call', messages: [], experimental_context: context };
    // The row is read (a shell is addressed by its own id), and nothing on it is answered:
    // the refusal is the one an id that never existed gets.
    const unknown = { success: false, error: 'There is no shell "stored-pty" in this conversation\'s session. Call list_sessions to see your shells, or spawn_shell to open one.' };
    expect(await tools.read_shell.execute?.({ shellId: 'stored-pty' }, options)).toEqual(unknown);
    expect(await tools.send_shell.execute?.({ shellId: 'stored-pty', keystrokes: 'pwd' }, options)).toEqual(unknown);
    expect((await findSessionForConversation(conversationId))?.id).toBe(bound.session.id);
  });

  it('given a chat with Imago, should bind its session to the owner\'s Home env in the Home drive, keeping its label', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();

    const ensured = await openImagoSession(await imagoChat(owner.id), credentialActor(owner.id, null));

    if (!ensured.ok) throw new Error(`ensure failed: ${ensured.reason}`);
    const homeDriveId = await homeDriveIdOf(owner.id);
    const [home] = await homeEnvsOf(homeDriveId as string);
    expect(home).toMatchObject({ name: 'Home', isHome: true, createdBy: owner.id });
    expect(ensured.session).toMatchObject({ driveId: homeDriveId, envId: home.id, name: 'Imago' });
  });

  it('given twelve chats with Imago, should run them all on ONE machine — the Home env — with no per-conversation Sprite', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const actor = credentialActor(owner.id, null);

    const sessions = [];
    for (let i = 0; i < 12; i += 1) {
      const ensured = await openImagoSession(await imagoChat(owner.id), actor);
      if (!ensured.ok) throw new Error(`ensure ${i} failed: ${ensured.reason}`);
      sessions.push(ensured.session);
    }

    const homeDriveId = await homeDriveIdOf(owner.id);
    const homes = await homeEnvsOf(homeDriveId as string);
    expect(homes).toHaveLength(1);
    expect(new Set(sessions.map((session) => session.envId))).toEqual(new Set([homes[0].id]));
    // No session row holds a Sprite of its own: the only machine is the env's.
    const withSprites = await db
      .select({ id: agentWorkspaces.id })
      .from(agentWorkspaces)
      .where(and(eq(agentWorkspaces.ownerId, owner.id), isNotNull(agentWorkspaces.sandboxId)));
    expect(withSprites).toHaveLength(0);
  }, 60_000);

  it('given concurrent first uses of Home, should leave exactly one Home env', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    await ensureHomeEnvForOwner(owner.id);
    const homeDriveId = (await homeDriveIdOf(owner.id)) as string;
    await db.delete(driveEnvs).where(eq(driveEnvs.driveId, homeDriveId));

    const results = await Promise.all(Array.from({ length: 5 }, () => ensureHomeEnvForOwner(owner.id)));

    expect(results.every((result) => result.ok)).toBe(true);
    expect(await homeEnvsOf(homeDriveId)).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Home (#3015) x the global assistant's reach (#2616). Home is the default
  // every automatic path lands in; a LOCAL machine is reachable only through an
  // explicit opaque environmentId. These pin that the two never meet: not even
  // a local env that is the owner's, in the Home drive, named "Home" and
  // switched ON for the global assistant becomes Home or receives the session.
  // ---------------------------------------------------------------------------
  it('given the owner\'s own LOCAL machine named "Home" in the Home drive, visible to the global assistant, should mint a SPRITE Home beside it and bind the chat there — never to the machine', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    await ensureHomeEnvForOwner(owner.id);
    const homeDriveId = (await homeDriveIdOf(owner.id)) as string;
    await db.delete(driveEnvs).where(eq(driveEnvs.driveId, homeDriveId));
    const now = new Date();
    const [machine] = await db
      .insert(driveEnvs)
      .values({ driveId: homeDriveId, name: 'Home', substrate: 'local', visibleToGlobalAssistant: true, createdBy: owner.id, createdAt: now, updatedAt: now })
      .returning();
    await db.insert(driveEnvLocal).values({ envId: machine.id, ownerId: owner.id, label: 'owner-laptop', enrollmentId: `enr_${machine.id}`, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1' });

    const ensured = await openImagoSession(await imagoChat(owner.id), credentialActor(owner.id, null));

    if (!ensured.ok) throw new Error(`ensure failed: ${ensured.reason}`);
    const homes = await homeEnvsOf(homeDriveId);
    expect(homes).toHaveLength(1);
    expect(homes[0]).toMatchObject({ substrate: 'sprite', name: 'Home sandbox', isHome: true });
    expect(ensured.session.envId).toBe(homes[0].id);
    expect(ensured.session.envId).not.toBe(machine.id);
    const [stillMachine] = await db.select().from(driveEnvs).where(eq(driveEnvs.id, machine.id));
    expect(stillMachine).toMatchObject({ substrate: 'local', isHome: false });
  });

  it('given the owner\'s visible LOCAL machine and an existing Home, should keep every Imago auto-session on Home — a visible machine is reachable, never the default', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    const now = new Date();
    const [machine] = await db
      .insert(driveEnvs)
      .values({ driveId: home.homeDriveId, name: 'laptop', substrate: 'local', visibleToGlobalAssistant: true, createdBy: owner.id, createdAt: now, updatedAt: now })
      .returning();
    await db.insert(driveEnvLocal).values({ envId: machine.id, ownerId: owner.id, label: 'owner-laptop', enrollmentId: `enr_${machine.id}`, machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1' });

    const actor = credentialActor(owner.id, null);
    const first = await openImagoSession(await imagoChat(owner.id), actor);
    const second = await openImagoSession(await imagoChat(owner.id), actor);

    if (!first.ok || !second.ok) throw new Error('ensure failed');
    expect([first.session.envId, second.session.envId]).toEqual([home.envId, home.envId]);
    const onMachine = await db
      .select({ id: agentWorkspaces.id })
      .from(agentWorkspaces)
      .where(eq(agentWorkspaces.envId, machine.id));
    expect(onMachine).toHaveLength(0);
  });

  it('given a page agent with Sandbox on and a defaultEnvId, should bind its auto-session to that env', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const [env] = await db.insert(driveEnvs).values({ driveId: drive.id, name: `dev-${createId()}`, updatedAt: new Date() }).returning();
    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Builder', sandboxEnabled: true, defaultEnvId: env.id });

    const resolved = await resolveCallerSessionForWorker(await pageConversation(owner.id, agent.id), credentialActor(owner.id, null));

    if (!resolved.ok) throw new Error(`resolve failed: ${resolved.reason}`);
    expect(resolved.session).toMatchObject({ driveId: drive.id, envId: env.id, name: 'Builder' });
  });

  it('given a page agent in a team drive with no default env, should stay ephemeral — Home lives in the Home drive', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Plain' });

    const resolved = await resolveCallerSessionForWorker(await pageConversation(owner.id, agent.id), credentialActor(owner.id, null));

    if (!resolved.ok) throw new Error(`resolve failed: ${resolved.reason}`);
    expect(resolved.session).toMatchObject({ driveId: drive.id, envId: null });
  });

  it('given a team-drive agent for an owner with NO Home drive yet, should spawn ephemeral without provisioning a Home drive as a side effect', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Plain' });
    expect(await homeDriveIdOf(owner.id)).toBeNull();

    const resolved = await resolveCallerSessionForWorker(await pageConversation(owner.id, agent.id), credentialActor(owner.id, null));

    if (!resolved.ok) throw new Error(`resolve failed: ${resolved.reason}`);
    expect(resolved.session).toMatchObject({ driveId: drive.id, envId: null });
    expect(await homeDriveIdOf(owner.id)).toBeNull();
  });

  it('given a page agent whose default env was deleted, should fall back to an ephemeral session rather than fail', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);

    const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Builder' });
    const ensured = await ensureDriveSessionForConversation(
      await pageConversation(owner.id, agent.id),
      credentialActor(owner.id, null),
      drive.id,
      'Builder',
      createId(),
    );

    if (!ensured.ok) throw new Error(`ensure failed: ${ensured.reason}`);
    expect(ensured.session).toMatchObject({ driveId: drive.id, envId: null });
  });

  it('keeps a conversation unbound when its automatic Home placement is refused', async () => {
    if (!dbAvailable) return;
    homeRefusal.refuse = true;
    const owner = await factories.createUser();

    const conversationId = await imagoChat(owner.id);
    expect(await openImagoSession(conversationId, credentialActor(owner.id, null))).toEqual({ ok: false, reason: 'spawn_failed' });
    expect(await findSessionForConversation(conversationId)).toBeNull();
  });

  it('given "End all" on a pre-Home ephemeral session, should release the owner\'s Imago threads so their next tool call lands in Home — while a team agent\'s thread stays bound', async () => {
    if (!dbAvailable) return;
    const owner = await factories.createUser();
    const actor = credentialActor(owner.id, null);
    // The pre-Home pile-up: an ephemeral session holding an Imago thread
    // and a team agent's thread.
    const legacy = await spawnSession({ actor, driveId: null, name: 'Imago 7' });
    if (!legacy.ok) throw new Error('expected a legacy session');
    expect(legacy.session.envId).toBeNull();
    const imagoThread = await imagoChat(owner.id);
    const teamDrive = await factories.createDrive(owner.id);
    const teamAgent = await factories.createPage(teamDrive.id, { type: 'AI_CHAT', title: 'Team' });
    const teamThread = await pageConversation(owner.id, teamAgent.id);
    for (const conversationId of [imagoThread, teamThread]) {
      expect(await claimConversationInSession({ conversationId, actor, workspaceId: legacy.session.id })).toBe('claimed');
    }

    const released = await releaseAutoProvisionedConversations({ workspaceId: legacy.session.id, actor });
    await db.update(agentWorkspaces).set({ endedAt: new Date() }).where(eq(agentWorkspaces.id, legacy.session.id));

    expect(released).toBe(1);
    expect(await findSessionForConversation(imagoThread)).toBeNull();
    expect((await findSessionForConversation(teamThread))?.id).toBe(legacy.session.id);
    // The released thread's next tool call: Home, not the old session's own Sprite.
    const ensured = await openImagoSession(imagoThread, actor);
    if (!ensured.ok) throw new Error(`ensure failed: ${ensured.reason}`);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    expect(ensured.session).toMatchObject({ envId: home.envId });
    expect(ensured.session.id).not.toBe(legacy.session.id);
  });

  it('given a Free owner, should let code run in their Home env and on no other machine', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'free' });
    const actor = credentialActor(owner.id, null);
    const agentPageId = await imagoPageOf(owner.id);
    const imagoHomeDriveId = (await homeDriveIdOf(owner.id)) as string;
    const toolContext = (conversationId: string) => ({ userId: owner.id, accessActor: actor, conversationId, chatSource: { type: 'page' as const, agentPageId } });
    /** What an addressed sandbox call decides: resolve the caller, resolve the target, gate on the target's payer. */
    const gate = async (conversationId: string, environmentId = conversationId) => {
      const ctx = await resolveSandboxActorContext(toolContext(conversationId));
      if ('error' in ctx) throw new Error(ctx.error);
      const resolved = await productionResolveEnvironmentTarget({ ctx, actor, environmentId });
      if (!resolved.ok) return 'unreachable';
      const { gateDriveId, ...payer } = resolved.payer;
      const decision = await productionSandboxGate({ ...ctx, homeEnvId: undefined, ...payer, driveId: gateDriveId, environment: resolved.target }, actor);
      return decision.ok ? 'allowed' : decision.reason;
    };

    // First call of a brand-new conversation: no session, no Home env yet.
    const first = await imagoChat(owner.id);
    expect(await resolveSandboxToolEligibilityForConversation(first, { imagoHomeDriveId }, actor)).toBe('home');
    expect(await gate(first)).toBe('allowed');

    const ensured = await openImagoSession(first, actor);
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!ensured.ok || !home.ok) throw new Error('expected a session in Home');
    expect(ensured.session.envId).toBe(home.envId);
    expect(await gate(first)).toBe('allowed');
    expect(await resolveSandboxToolEligibilityForConversation(first, { imagoHomeDriveId }, actor)).toBe('home');

    // The browser shares this context but is its own paid machine.
    const bound = await resolveSandboxActorContext(toolContext(first));
    if ('error' in bound) throw new Error(bound.error);
    expect(await productionBrowserGate(bound, actor)).toMatchObject({ ok: false, reason: 'tier_ineligible' });

    // Another env in the very same Home drive, and an ephemeral session there.
    const [other] = await db.insert(driveEnvs).values({
      driveId: home.homeDriveId, createdBy: owner.id, costOwnerId: owner.id, name: 'Second',
    }).returning();
    expect(await gate(first, other.id)).toBe('unreachable');
    const canRun = (envId: string | null, driveId = home.homeDriveId) => canRunCodeForSession({ actor, driveId, ownerId: owner.id, envId });
    expect(await canRun(home.envId)).toBe(true);
    expect(await canRun(other.id)).toBe(false);
    expect(await canRun(null)).toBe(false);

    // The operator switch withdraws Home at the same gates, and restores it.
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    expect(await canRun(home.envId)).toBe(false);
    expect(await gate(first)).not.toBe('allowed');
    expect(await resolveSandboxToolEligibilityForConversation(first, { imagoHomeDriveId }, actor)).toBe(false);
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    expect(await gate(first)).toBe('allowed');

    // Someone else's Home, and this Home named against another drive.
    const stranger = await factories.createUser({ subscriptionTier: 'free' });
    const strangerHome = await ensureHomeEnvForOwner(stranger.id);
    if (!strangerHome.ok) throw new Error('expected Home');
    expect(await canRun(strangerHome.envId, strangerHome.homeDriveId)).toBe(false);
    const team = await factories.createDrive(owner.id);
    expect(await canRun(home.envId, team.id)).toBe(false);
  });

  it('given a Free owner, should run an Imago chat from before Home environments in Home, unless that chat had a machine', async () => {
    if (!dbAvailable) return;
    vi.stubEnv('CODE_EXECUTION_ENABLED', 'true');
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    const owner = await factories.createUser({ subscriptionTier: 'free' });
    const actor = credentialActor(owner.id, null);
    const agentPageId = await imagoPageOf(owner.id);
    const homeDriveId = (await homeDriveIdOf(owner.id)) as string;
    const conversationId = await imagoChat(owner.id);
    // The session such a chat has: in the Home drive, in no environment.
    const old = await spawnSession({ actor, driveId: homeDriveId, name: 'Imago' });
    if (!old.ok) throw new Error('spawn failed');
    expect(await claimConversationInSession({ conversationId, actor, workspaceId: old.session.id })).toBe('claimed');
    expect(await findSessionForConversation(conversationId)).toMatchObject({ id: old.session.id, envId: null });

    const resolveOwn = async () => {
      const ctx = await resolveSandboxActorContext({ userId: owner.id, accessActor: actor, conversationId, chatSource: { type: 'page', agentPageId } });
      if ('error' in ctx) throw new Error(ctx.error);
      const resolved = await productionResolveEnvironmentTarget({ ctx, actor, environmentId: conversationId });
      if (!resolved.ok) return { decision: 'unreachable' };
      const { gateDriveId, ...payer } = resolved.payer;
      const gate = await productionSandboxGate({ ...ctx, homeEnvId: undefined, ...payer, driveId: gateDriveId, environment: resolved.target }, actor);
      return { target: resolved.target, decision: gate.ok ? 'allowed' : gate.reason };
    };

    const atHome = await resolveOwn();
    const home = await ensureHomeEnvForOwner(owner.id);
    if (!home.ok) throw new Error('expected Home');
    expect(atHome).toMatchObject({ decision: 'allowed', target: { id: home.envId, kind: 'environment', label: 'Home' } });
    expect(await resolveSandboxToolEligibilityForConversation(conversationId, { imagoHomeDriveId: homeDriveId }, actor)).toBe('home');

    // A machine of its own, from a plan that covered it: its files are not in Home, so the chat is not moved unasked.
    await db.update(agentWorkspaces).set({ sandboxId: 'sprite-old' }).where(eq(agentWorkspaces.id, old.session.id));
    expect(await resolveOwn()).toMatchObject({ decision: 'tier_ineligible', target: { kind: 'conversation' } });
    await db.update(agentWorkspaces).set({ sandboxId: null }).where(eq(agentWorkspaces.id, old.session.id));

    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', undefined);
    expect(await resolveOwn()).toMatchObject({ decision: 'tier_ineligible' });
    vi.stubEnv('FREE_HOME_COMPUTE_ENABLED', 'true');
    await db.update(users).set({ subscriptionTier: 'pro' }).where(eq(users.id, owner.id));
    expect(await resolveOwn()).toMatchObject({ decision: 'allowed', target: { kind: 'conversation' } });
  });
});
