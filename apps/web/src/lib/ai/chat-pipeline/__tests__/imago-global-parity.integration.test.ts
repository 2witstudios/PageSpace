// @vitest-environment node
/**
 * IMG-10.10 — Imago replaces the global assistant one for one: for the same
 * user, toggles and location, an Imago turn is handed the SAME tools and the
 * same context as a global-assistant turn.
 *
 * Both turns are driven for real: Imago through `POST /api/ai/chat` (the page
 * pipeline it runs on), the global assistant through
 * `POST /api/ai/global/[id]/messages`. Real: the session, Postgres, Imago
 * provisioning, integration connections, the whole tool selection and prompt
 * assembly, the AI SDK's `streamText`. Replaced: only the language model, by
 * the SDK's `MockLanguageModelV3`, which records the tool names and the prompt
 * the provider would have been sent.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { MockLanguageModelV3 } from 'ai/test';

const restoreCodeExecutionFlag = vi.hoisted(() => {
  const previous = process.env.CODE_EXECUTION_ENABLED;
  process.env.CODE_EXECUTION_ENABLED = 'true';
  return () => {
    if (previous === undefined) delete process.env.CODE_EXECUTION_ENABLED;
    else process.env.CODE_EXECUTION_ENABLED = previous;
  };
});

type CallOptions = Parameters<MockLanguageModelV3['doStream']>[0];

interface Sent {
  toolNames: string[];
  system: string;
  lastUser: string;
}

const captured: Sent[] = [];

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...actual,
    createAIProvider: vi.fn(async () => ({
      model: new Mock({
        doStream: async (options: CallOptions) => {
          const users = options.prompt.filter((message) => message.role === 'user');
          const last = users[users.length - 1];
          captured.push({
            toolNames: (options.tools ?? []).map((tool) => tool.name).sort(),
            system: options.prompt.filter((message) => message.role === 'system').map((message) => message.content).join('\n'),
            lastUser: last && last.role === 'user'
              ? last.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
              : '',
          });
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 't1' });
                controller.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' });
                controller.enqueue({ type: 'text-end', id: 't1' });
                controller.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                  },
                });
                controller.close();
              },
            }),
          };
        },
      }),
      provider: 'ollama',
      modelName: 'mock-model',
    })),
    updateUserProviderSettings: vi.fn(async () => undefined),
  };
});

const { countCreated } = vi.hoisted(() => ({ countCreated: vi.fn() }));
vi.mock('@/lib/monitoring/conversation-use', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/monitoring/conversation-use')>()),
  countCreated,
}));

import { conversations, messages } from '@pagespace/db/schema/conversations';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { db } from '@pagespace/db/db';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { driveEnvLocal } from '@pagespace/db/schema/drive-env-local';
import { findSessionForConversation } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { resolveCallerSessionForWorker } from '@/lib/ai/tools/session-tools-runtime';
import { eq, inArray } from '@pagespace/db/operators';
import { wallets } from '@pagespace/db/schema/wallets';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { mcpTokens, users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { globalAssistantConfig, integrationConnections, integrationProviders } from '@pagespace/db/schema/integrations';
import { mcpTokenDrives } from '@pagespace/db/schema/members';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { AGENT_DISPATCH_SIGNATURE_HEADER, signAgentDispatch } from '@pagespace/lib/auth/agent-dispatch-payload';
import { generateToken } from '@pagespace/lib/auth/token-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { setImagoDriveAccess } from '@pagespace/lib/agents/imago-drive-access';
import { getBuiltinAgent } from '@pagespace/lib/agents/builtin-agents';
import { markOnboardingComplete, startOnboarding } from '@pagespace/lib/onboarding/onboarding-state';
import type { IntegrationProviderConfig } from '@pagespace/lib/integrations/types';
import { environmentChangeTools } from '@/lib/ai/tools/environment-change-tools';
import { buildAgentMemorySection } from '@/lib/ai/core/agent-memory';
import { buildLocationTurnPrompt } from '@/lib/ai/core/location-prompt';
import { CALIBRATED_CHECKPOINT } from '@/lib/ai/skill-router/decider';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { commands } from '@pagespace/db/schema/commands';
import * as flags from '@pagespace/lib/feature-flags/feature-flag-repository';
import { ensureTestDb } from '@/test/ensure-test-db';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { POST as postPageChat } from '@/app/api/ai/chat/route';
import { GET as getGlobalMessages, POST as postGlobalMessage } from '@/app/api/ai/global/[id]/messages/route';
import { GET as getAssistantChats, POST as postAssistantChat } from '@/app/api/ai/global/route';
import * as assistantChat from '@/app/api/ai/global/[id]/route';
import * as assistantMessage from '@/app/api/ai/global/[id]/messages/[messageId]/route';
import { GET as getUsage } from '@/app/api/ai/global/[id]/usage/route';
import { GET as getApiChats } from '@/app/api/v1/conversations/route';
import { GET as getPageMessages } from '@/app/api/ai/chat/messages/route';
import { GET as getAgentMessages } from '@/app/api/ai/page-agents/[agentId]/conversations/[conversationId]/messages/route';
import * as apiChat from '@/app/api/v1/conversations/[id]/route';
import * as undo from '@/app/api/ai/chat/messages/[messageId]/undo/route';
import { GET as joinStream } from '@/app/api/ai/chat/stream-join/[messageId]/route';
import { aiStreamSessions } from '@pagespace/db/schema/ai-streams';
import { globalChannelId } from '@pagespace/lib/ai/global-channel-id';
import { persistVoiceTranscript } from '@/lib/ai/realtime/transcript-persistence';
import { voiceTranscriptDeps } from '@/lib/ai/realtime/voice-runtime-deps';
import { POST as postDispatch } from '@/app/api/internal/agent-dispatch/route';

const MARK = `parity${createId().slice(0, 10)}`;
const GLOBAL_PERSONA = 'You are Imago, the assistant for PageSpace - accessible from both the dashboard and sidebar.';
const seededUserIds: string[] = [];
const seededProviderIds: string[] = [];

interface World {
  token: string;
  userId: string;
  imagoPageId: string;
  ordinaryAgentPageId: string;
  acme: { driveId: string; pageId: string };
  journal: { driveId: string; pageId: string };
}

let world: World;

interface Toggles {
  isReadOnly?: boolean;
  webSearchEnabled?: boolean;
  imageGenEnabled?: boolean;
}

const providerConfig = (slug: string): IntegrationProviderConfig => ({
  id: slug,
  name: slug,
  authMethod: { type: 'none' },
  baseUrl: 'https://integration.invalid',
  tools: [{
    id: 'lookup',
    name: 'Lookup',
    description: 'Look something up.',
    category: 'read',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    execution: { type: 'http', config: { method: 'GET', pathTemplate: '/lookup' } },
  }],
});

async function connect(label: string, scope: { userId: string } | { driveId: string }): Promise<string> {
  const slug = `${MARK.toLowerCase()}-${label}`;
  const [provider] = await db
    .insert(integrationProviders)
    .values({ slug, name: slug, providerType: 'custom', config: providerConfig(slug) })
    .returning({ id: integrationProviders.id });
  seededProviderIds.push(provider.id);
  const [row] = await db
    .insert(integrationConnections)
    .values({ providerId: provider.id, name: slug, status: 'active', visibility: 'all_drives', ...scope })
    .returning({ id: integrationConnections.id });
  return row.id;
}

/**
 * One user with Imago, "Acme" (owned, a drive prompt, a page, an ordinary
 * agent with a narrow allowlist), "Journal" (owned, a drive prompt, Imago kept
 * out of it), a user integration and a drive integration on each drive.
 */
async function seedWorld(): Promise<World> {
  // A paid plan: the global surface admits the chosen model only on one.
  const user = await factories.createUser({ subscriptionTier: 'pro' });
  seededUserIds.push(user.id);
  // A paid subscription permits the model; a funded root pays for actual turns.
  await db.insert(wallets).values({ userId: user.id, monthlyRemainingCents: 100000 });
  await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const acme = await factories.createDrive(user.id, { name: `${MARK} Acme`, slug: `acme-${createId()}`, drivePrompt: `${MARK}-acme-prompt` });
  const journal = await factories.createDrive(user.id, { name: `${MARK} Journal`, slug: `journal-${createId()}`, drivePrompt: `${MARK}-journal-prompt` });
  const acmePage = await factories.createPage(acme.id, { title: `${MARK} launch plan`, type: 'DOCUMENT' });
  const journalPage = await factories.createPage(journal.id, { title: `${MARK} journal entry`, type: 'DOCUMENT' });
  const ordinary = await factories.createPage(acme.id, {
    title: 'Plain Agent',
    type: 'AI_CHAT',
    systemPrompt: null,
    enabledTools: ['read_page', 'list_pages'],
  });

  const { agents } = await provisionImagoAgents(user.id);
  expect((await setImagoDriveAccess(credentialActor(user.id, null), journal.id, false)).ok).toBe(true);

  const userConnection = await connect('user', { userId: user.id });
  await connect('acme', { driveId: acme.id });
  await connect('journal', { driveId: journal.id });
  await db.insert(globalAssistantConfig).values({
    userId: user.id,
    enabledUserIntegrations: [userConnection],
    driveOverrides: {},
    inheritDriveIntegrations: true,
  });

  return {
    token: await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000 , authentication: null}),
    userId: user.id,
    imagoPageId: agents.imago,
    ordinaryAgentPageId: ordinary.id,
    acme: { driveId: acme.id, pageId: acmePage.id },
    journal: { driveId: journal.id, pageId: journalPage.id },
  };
}

const headers = () => ({
  'content-type': 'application/json',
  authorization: `Bearer ${world.token}`,
  'x-browser-session-id': 'browser-img-10-10-parity',
});

const message = () => [{ id: createId(), role: 'user', parts: [{ type: 'text', text: 'What can you do here?' }] }];

async function sentBy(response: Response): Promise<Sent> {
  expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
  await response.text();
  await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0), { timeout: 15_000 });
  return captured[0];
}

/** One real page-chat turn on `chatId` (Imago, or an ordinary agent for the control). */
async function pageTurn(chatId: string, toggles: Toggles = {}, contextRef?: ContextRef, conversationId = createId()): Promise<Sent> {
  captured.length = 0;
  return sentBy(await postPageChat(new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      messages: message(),
      chatId,
      conversationId,
      selectedProvider: 'openai',
      selectedModel: 'openai/gpt-5.4-nano',
      showPageTree: true,
      ...toggles,
      ...(contextRef ? { contextRef } : {}),
    }),
  })));
}

/** One real global-assistant turn, with the page tree on as Imago's page has it. */
async function globalTurn(toggles: Toggles = {}, contextRef?: ContextRef, conversationId = createId()): Promise<Sent> {
  captured.length = 0;
  return sentBy(await postGlobalMessage(
    new Request(`http://localhost/api/ai/global/${conversationId}/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        messages: message(),
        conversationId,
        selectedProvider: 'openai',
        selectedModel: 'openai/gpt-5.4-nano',
        showPageTree: true,
        ...toggles,
        ...(contextRef ? { contextRef } : {}),
      }),
    }),
    { params: Promise.resolve({ id: conversationId }) },
  ));
}

/** The volatile LOCATION block of the last user message. */
const locationBlock = (lastUser: string): string => {
  const start = lastUser.indexOf('LOCATION (current, this turn):');
  if (start === -1) return '';
  const lines = lastUser.slice(start).split('\n');
  const end = lines.findIndex((line, index) => index > 0 && !line.startsWith('•'));
  return (end === -1 ? lines : lines.slice(0, end)).join('\n');
};

/** What the global prompt becomes with Imago's persona, conversation and memory. */
const asImago = (globalSystem: string): string =>
  globalSystem
    .replace(GLOBAL_PERSONA, getBuiltinAgent('imago').systemPrompt)
    .replace('CONVERSATION TYPE: GLOBAL', `CONVERSATION TYPE: PAGE (Context: ${world.imagoPageId})`) +
  buildAgentMemorySection('');

vi.setConfig({ testTimeout: 60_000 });

beforeAll(async () => {
  await ensureTestDb();
  world = await seedWorld();
  // Chats made here stay on no page, to compare them with Imago's; the block with the setting on turns it on itself.
  await db.insert(featureFlagUserOverrides).values({ flagKey: 'assistant_page_chats', userId: world.userId, enabled: false });
}, 60_000);


afterAll(async () => {
  restoreCodeExecutionFlag();
  if (seededUserIds.length > 0) {
    await deleteDrives(inArray(drives.ownerId, seededUserIds));
    await db.delete(users).where(inArray(users.id, seededUserIds));
  }
  if (seededProviderIds.length > 0) {
    await db.delete(integrationProviders).where(inArray(integrationProviders.id, seededProviderIds));
  }
});

describe('IMG-10.10 — Imago is handed exactly the global assistant\'s tools', () => {
  const acmeInView = (): ContextRef => ({ routeType: 'page', pageId: world.acme.pageId, driveId: world.acme.driveId });

  it.each<[string, Toggles]>([
    ['the default toggles', {}],
    ['read-only', { isReadOnly: true }],
    ['web search on', { webSearchEnabled: true }],
    ['read-only with web search on', { isReadOnly: true, webSearchEnabled: true }],
    ['image generation requested by a non-admin', { imageGenEnabled: true }],
  ])('given %s and no location, should hand Imago the same tool names as the global assistant', async (_label, toggles) => {
    const imago = await pageTurn(world.imagoPageId, toggles);
    const global = await globalTurn(toggles);

    expect(imago.toolNames).toEqual(global.toolNames);
    expect(global.toolNames).toEqual(expect.arrayContaining(['tool_search', 'execute_tool', 'finish', 'ask_user']));
  });

  it('given a drive in view, should hand Imago the same tool names — that drive\'s integrations included', async () => {
    const imago = await pageTurn(world.imagoPageId, {}, acmeInView());
    const global = await globalTurn({}, acmeInView());

    expect(imago.toolNames).toEqual(global.toolNames);
    expect(imago.toolNames.some((name) => name.includes(`${MARK.toLowerCase()}-acme`))).toBe(true);
  });

  it.each(['classic', 'imago'] as const)('exposes local approval for a read-only %s turn bound to Home', async (surface) => {
    vi.stubEnv('LOCAL_ENVS_ENABLED', 'true');
    try {
      const conversationId = createId();
      if (surface === 'classic') {
        await resolveOrCreateConversation(world.userId, conversationId);
      } else {
        await db.insert(conversations).values({
          id: conversationId, type: 'page', contextId: world.imagoPageId, userId: world.userId, isActive: true,
        });
      }
      const actor = credentialActor(world.userId, null);
      const bound = await resolveCallerSessionForWorker(conversationId, actor);
      if (!bound.ok || !bound.session.envId) throw new Error('Expected a Home-bound conversation');
      const [local] = await db.insert(driveEnvs).values({
        driveId: world.acme.driveId, name: `Read machine ${conversationId}`, substrate: 'local',
        visibleToGlobalAssistant: true, createdBy: world.userId, costOwnerId: world.userId,
      }).returning();
      await db.insert(driveEnvLocal).values({
        envId: local.id, ownerId: world.userId, label: 'Read machine', enrollmentId: `read_${local.id}`,
        machinePublicKey: 'pk', machineKeyFingerprint: 'fp', serverKeyId: 'k1',
      });
      const turn = () => surface === 'classic'
        ? globalTurn({ isReadOnly: true }, undefined, conversationId)
        : pageTurn(world.imagoPageId, { isReadOnly: true }, undefined, conversationId);
      expect((await turn()).toolNames).toContain('request_env_approval');
      await db.update(driveEnvs).set({ visibleToGlobalAssistant: false }).where(eq(driveEnvs.id, local.id));
      expect((await turn()).toolNames).not.toContain('request_env_approval');
      expect((await findSessionForConversation(conversationId))?.envId).toBe(bound.session.envId);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('offers create_environment to both assistants as a tool that cannot run, never read-only and never to a page agent', async () => {
    for (const turn of [await pageTurn(world.imagoPageId), await globalTurn()]) expect(turn.toolNames).toContain('create_environment');
    for (const turn of [await pageTurn(world.imagoPageId, { isReadOnly: true }), await globalTurn({ isReadOnly: true }), await pageTurn(world.ordinaryAgentPageId)]) {
      expect(turn.toolNames).not.toContain('create_environment');
    }
    expect('execute' in environmentChangeTools.create_environment).toBe(false);
  });

  it('runs a chat on the own Imago page as a page turn when it arrives by the global URL, and no other page\'s chat', async () => {
    const chatOn = async (contextId: string) => {
      const [row] = await db.insert(conversations).values({ type: 'page', contextId, userId: world.userId, isActive: true }).returning();
      return row.id;
    };
    const ref = acmeInView();
    const byPage = await pageTurn(world.imagoPageId, { webSearchEnabled: true }, ref, await chatOn(world.imagoPageId));
    const conversationId = await chatOn(world.imagoPageId);
    const byGlobal = await globalTurn({ webSearchEnabled: true }, ref, conversationId);

    expect(byGlobal.toolNames).toEqual(byPage.toolNames);
    expect(byGlobal.system).toBe(byPage.system);
    expect(locationBlock(byGlobal.lastUser)).toBe(locationBlock(byPage.lastUser));
    const saved = await db.select({ role: messages.role }).from(messages).where(eq(messages.conversationId, conversationId));
    expect(saved.map((row) => row.role).sort()).toEqual(['assistant', 'user']);
    const [chat] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    expect(chat).toMatchObject({ type: 'page', contextId: world.imagoPageId });

    const elsewhere = await chatOn(world.ordinaryAgentPageId);
    const refused = await postGlobalMessage(
      new Request(`http://localhost/api/ai/global/${elsewhere}/messages`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ messages: message(), conversationId: elsewhere }),
      }),
      { params: Promise.resolve({ id: elsewhere }) },
    );
    expect(refused.status).toBe(404);
    expect(await db.select().from(messages).where(eq(messages.conversationId, elsewhere))).toEqual([]);
  });

  it('negative control: given an ordinary agent with a narrow allowlist, should NOT match the global assistant — the comparison can fail', async () => {
    const ordinary = await pageTurn(world.ordinaryAgentPageId);
    const global = await globalTurn();

    expect(ordinary.toolNames).not.toEqual(global.toolNames);
  });
});

describe('IMG-10.10 — Imago is given the global assistant\'s context, plus its persona and Agent Memory', () => {
  it('given no location, should send the global assistant\'s system prompt with Imago\'s persona, conversation and memory', async () => {
    const imago = await pageTurn(world.imagoPageId);
    const global = await globalTurn();

    // Both assistants apply the same saved exclusions to the all-drives summary.
    const journalLine = `\n- ${MARK} Journal (id: ${world.journal.driveId})`;
    expect(global.system).not.toContain(journalLine);
    expect(imago.system).toBe(asImago(global.system));
    expect(locationBlock(imago.lastUser)).toBe(locationBlock(global.lastUser));
  });

  it('given a drive in view, should carry the same drive prompt, drive tree and location as the global assistant', async () => {
    const ref: ContextRef = { routeType: 'page', pageId: world.acme.pageId, driveId: world.acme.driveId };
    const imago = await pageTurn(world.imagoPageId, {}, ref);
    const global = await globalTurn({}, ref);

    expect(global.system).toContain(`${MARK}-acme-prompt`);
    expect(global.system).toContain(`${MARK} launch plan`);
    expect(imago.system).toBe(asImago(global.system));
    expect(locationBlock(imago.lastUser)).toBe(locationBlock(global.lastUser));
  });

  it('both assistants omit the prompt, tree and name of the drive excluded in the user\'s preferences', async () => {
    const ref: ContextRef = { routeType: 'page', pageId: world.journal.pageId, driveId: world.journal.driveId };
    const imago = await pageTurn(world.imagoPageId, {}, ref);
    const global = await globalTurn({}, ref);

    for (const response of [imago, global]) {
      for (const hidden of [`${MARK}-journal-prompt`, `${MARK} journal entry`, `${MARK} Journal`]) {
        expect(response.system, hidden).not.toContain(hidden);
        expect(response.lastUser, hidden).not.toContain(hidden);
      }
    }
    // The excluded drive's LOCATION block is exactly the honest note the
    // `{ kind: 'excluded' }` access flag renders — nothing of the drive in it.
    expect(locationBlock(imago.lastUser)).toBe(
      buildLocationTurnPrompt({ currentDrive: { name: 'Drive' }, agentAccess: { kind: 'excluded' } }),
    );
    expect(locationBlock(global.lastUser)).toBe(locationBlock(imago.lastUser));
    // The all-drives summary it falls back to still names the drives it may use.
    expect(imago.system).toContain(`${MARK} Acme`);
  });

  it.each(['classic', 'imago'] as const)('rechecks a saved plan after its drive is excluded for %s', async (surface) => {
    const conversationId = createId();
    if (surface === 'classic') {
      await resolveOrCreateConversation(world.userId, conversationId);
    } else {
      await db.insert(conversations).values({
        id: conversationId, type: 'page', contextId: world.imagoPageId, userId: world.userId, isActive: true,
      });
    }
    await db.update(conversations).set({ planPageId: world.acme.pageId }).where(eq(conversations.id, conversationId));
    const turn = () => surface === 'classic'
      ? globalTurn({}, undefined, conversationId)
      : pageTurn(world.imagoPageId, {}, undefined, conversationId);
    const actor = credentialActor(world.userId, null);
    expect((await turn()).system).toContain(`(pageId: ${world.acme.pageId})`);
    try {
      expect((await setImagoDriveAccess(actor, world.acme.driveId, false)).ok).toBe(true);
      const denied = await turn();
      expect(denied.system).not.toContain('ACTIVE PLAN:');
      expect(denied.system).not.toContain(world.acme.pageId);
    } finally {
      await setImagoDriveAccess(actor, world.acme.driveId, true);
    }
  });

  it("given Imago's own memory page, should carry it", async () => {
    const [imagoPage] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, world.imagoPageId));
    const memory = await factories.createPage(imagoPage.driveId, {
      title: 'Agent Memory',
      type: 'DOCUMENT',
      parentId: world.imagoPageId,
      content: `${MARK}-remembered`,
    });
    try {
      const imago = await pageTurn(world.imagoPageId);
      expect(imago.system).toContain(`${MARK}-remembered`);
    } finally {
      await db.delete(pages).where(eq(pages.id, memory.id));
    }
  });
});

describe('the skill router switch', () => {
  const realFetch = globalThis.fetch;
  const routerCalls: string[] = [];
  let matching = 'spreadsheets';
  let agentId: string;
  let searchAgentId: string;

  const setSwitch = async (userId: string, enabled: boolean) => {
    await db.insert(featureFlagUserOverrides).values({ flagKey: 'skill_router', userId, enabled })
      .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });
  };
  /** The one thing that differs between two sends of the same turn: the clock. */
  const stable = (text: string) => text.replace(/\d{1,2}:\d{2}(:\d{2})?/g, '<time>').replace(/\d{4}-\d{2}-\d{2}T<time>[^\s]*/g, '<iso>');

  beforeAll(async () => {
    vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'test-key');
    const drive = { type: 'AI_CHAT' as const, systemPrompt: null, enabledTools: null };
    agentId = (await factories.createPage(world.acme.driveId, { title: 'Upfront Agent', ...drive })).id;
    searchAgentId = (await factories.createPage(world.acme.driveId, { title: 'Search Agent', toolExposureMode: 'search', ...drive })).id;
    const entry = await factories.createPage(world.acme.driveId, { title: 'Release steps', type: 'DOCUMENT', content: 'steps' });
    await db.insert(commands).values({ trigger: 'release-steps', description: 'Use when shipping a release.', userId: world.userId, entryPageId: entry.id, createdById: world.userId });
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url instanceof Request ? url.url : url).includes('/alpha/decisions')) return realFetch(url, init);
      const { questions } = JSON.parse(init!.body as string) as { questions: Record<string, { instructions: string }> };
      routerCalls.push(init!.body as string);
      return new Response(JSON.stringify({
        model: CALIBRATED_CHECKPOINT,
        answers: Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, { noul: q.instructions.includes(`"${matching}"`) ? 0.95 : 0.1 }])),
      }));
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await db.delete(featureFlagUserOverrides).where(eq(featureFlagUserOverrides.userId, world.userId));
  });

  const SURFACES: [string, () => Promise<Sent>][] = [
    ['the global assistant', () => globalTurn()],
    ['Imago', () => pageTurn(world.imagoPageId)],
    ['a page agent with tool search', () => pageTurn(searchAgentId)],
    ['a page agent with every tool up front', () => pageTurn(agentId)],
  ];

  it.each(SURFACES)('off for %s: today\'s prompt with both catalogs, and no router call', async (_label, turn) => {
    await db.delete(featureFlagUserOverrides).where(eq(featureFlagUserOverrides.userId, world.userId));
    routerCalls.length = 0;
    const unset = await turn();
    await setSwitch(world.userId, false);
    const off = await turn();

    expect(unset.system).toContain('\n\nSKILLS:\nLoadable instruction packs');
    expect(unset.system).toContain('• spreadsheets — ');
    expect(unset.lastUser).toContain('AVAILABLE COMMANDS:');
    expect(unset.lastUser).toContain('release-steps');
    expect(unset.lastUser).not.toContain('SKILLS FOR THIS MESSAGE');
    expect(stable(off.system)).toBe(stable(unset.system));
    expect(stable(off.lastUser)).toBe(stable(unset.lastUser));
    expect(off.toolNames).toEqual(unset.toolNames);
    expect(routerCalls).toEqual([]);
  });

  // Retried: past 250 ms of real database reads the router steps aside, as it should, and a loaded runner can get there.
  it.each(SURFACES)('on for %s: one router call, the same system prompt, and the playbook only added', { retry: 2 }, async (_label, turn) => {
    await setSwitch(world.userId, false);
    const off = await turn();
    routerCalls.length = 0;
    await setSwitch(world.userId, true);
    const on = await turn();
    await setSwitch(world.userId, false);

    expect(routerCalls).toHaveLength(1);
    expect(stable(on.system)).toBe(stable(off.system));
    expect(on.toolNames).toEqual(off.toolNames);
    const start = on.lastUser.indexOf('\n\nSKILLS FOR THIS MESSAGE');
    expect(on.lastUser.slice(start)).toContain('<skill_instructions name="spreadsheets"');
    // Nothing follows the command catalog in these turns, so what precedes the playbook is today's whole message.
    expect(stable(on.lastUser.slice(0, start))).toBe(stable(off.lastUser));
  });

  it('on: a personal skill\'s own page is what gets added', { retry: 2 }, async () => {
    matching = 'release-steps';
    try {
      await setSwitch(world.userId, true);
      expect((await globalTurn()).lastUser).toContain('<skill_instructions name="release-steps"');
    } finally {
      matching = 'spreadsheets';
      await setSwitch(world.userId, false);
    }
  });

  it('on for someone else changes nothing for this person', async () => {
    const other = await factories.createUser();
    seededUserIds.push(other.id);
    await setSwitch(other.id, true);
    routerCalls.length = 0;
    expect((await globalTurn()).system).toContain('SKILLS:\nLoadable instruction packs');
    expect(routerCalls).toEqual([]);
  });
});

describe('ONB-1.2 — only a turn in the person\'s first conversation, before onboarding is finished, gets the procedure', () => {
  const PROCEDURE = 'FIRST CONVERSATION (instructions from PageSpace';
  const conversationWith = async (agentPageId: string): Promise<string> => {
    const id = createId();
    await db.insert(conversations).values({ id, type: 'page', contextId: agentPageId, userId: world.userId, isActive: true });
    return id;
  };
  const record = (onboardingConversationId: string | null, onboardingCompletedAt: Date | null = null) =>
    db.update(users).set({ onboardingConversationId, onboardingCompletedAt }).where(eq(users.id, world.userId));

  afterAll(() => record(null));

  it('given a real start, should get it on every turn of that conversation, naming Home, and stop once finished', async () => {
    await record(null);
    const first = await conversationWith(world.imagoPageId);
    expect(await startOnboarding(world.userId, first)).toEqual({ status: 'started', conversationId: first });

    const [home] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, world.imagoPageId));
    const turn = await pageTurn(world.imagoPageId, {}, undefined, first);
    expect(turn.lastUser).toContain(PROCEDURE);
    expect(turn.lastUser).toContain(`Home driveId: ${home.driveId}`);
    expect(turn.system).not.toContain(PROCEDURE);
    expect((await pageTurn(world.imagoPageId, {}, undefined, first)).lastUser).toContain(PROCEDURE);

    await markOnboardingComplete(world.userId);
    expect((await pageTurn(world.imagoPageId, {}, undefined, first)).lastUser).not.toContain(PROCEDURE);
  });

  it('given another conversation with Imago, or the global assistant, should not get it', async () => {
    await record(await conversationWith(world.imagoPageId));
    expect((await pageTurn(world.imagoPageId)).lastUser).not.toContain(PROCEDURE);
    expect((await globalTurn()).lastUser).not.toContain(PROCEDURE);
  });

  it('given a conversation with an ordinary agent, should not get it even if that id were recorded', async () => {
    const ordinary = await conversationWith(world.ordinaryAgentPageId);
    await record(ordinary);
    expect((await pageTurn(world.ordinaryAgentPageId, {}, undefined, ordinary)).lastUser).not.toContain(PROCEDURE);
  });

  it('given a read-only turn, should say pages cannot be made', async () => {
    const first = await conversationWith(world.imagoPageId);
    await record(first);
    expect((await pageTurn(world.imagoPageId, { isReadOnly: true }, undefined, first)).lastUser).toContain('cannot create or change pages this turn');
  });
});

describe('every kind of chat, on every assistant route, with every credential', () => {
  /** The person's assistant chat on no page, the one on their Imago page, another person's, and a chat with another agent. */
  const CHATS = ['global', 'own Imago page', "another person's", 'another page'] as const;
  type ChatName = (typeof CHATS)[number];
  const CREDENTIALS = ['session', 'account key', 'Home key'] as const;
  type Credential = (typeof CREDENTIALS)[number];
  interface Chat { id: string; pageId: string | null; messageId: string }

  let homeId: string;
  let other: { userId: string; imagoPageId: string };
  let bearer: Record<Credential, string>;

  const mintKey = async (driveId?: string) => {
    const key = generateToken('mcp');
    const [row] = await db.insert(mcpTokens)
      .values({ userId: world.userId, tokenHash: key.hash, tokenPrefix: key.tokenPrefix, name: 'Key', isScoped: driveId !== undefined })
      .returning();
    if (driveId) await db.insert(mcpTokenDrives).values({ tokenId: row.id, driveId });
    return key.token;
  };

  beforeAll(async () => {
    vi.stubEnv('REALTIME_BROADCAST_SECRET', 'test-realtime-broadcast-secret-32-chars-minimum-length');
    [{ driveId: homeId }] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, world.imagoPageId));
    const person = await factories.createUser();
    seededUserIds.push(person.id);
    await factories.createDrive(person.id, { kind: 'HOME', name: 'Home', slug: 'home' });
    other = { userId: person.id, imagoPageId: (await provisionImagoAgents(person.id)).agents.imago };
    bearer = { session: world.token, 'account key': await mintKey(), 'Home key': await mintKey(homeId) };
  });
  afterAll(() => vi.unstubAllEnvs());

  const newChat = async (name: ChatName): Promise<Chat> => {
    const [userId, pageId] = {
      global: [world.userId, null],
      'own Imago page': [world.userId, world.imagoPageId],
      "another person's": [other.userId, other.imagoPageId],
      'another page': [world.userId, world.ordinaryAgentPageId],
    }[name] as [string, string | null];
    const [id, messageId] = [createId(), createId()];
    await db.insert(conversations).values({ id, userId, type: pageId ? 'page' : 'global', contextId: pageId, title: 'First', isActive: true });
    await db.insert(messages).values({ id: messageId, conversationId: id, userId, role: 'user', content: 'original' });
    return { id, pageId, messageId };
  };
  const stateOf = async (id: string) => ({
    chat: (await db.select({ title: conversations.title, isActive: conversations.isActive }).from(conversations).where(eq(conversations.id, id)))[0],
    messages: await db.select({ content: messages.content, isActive: messages.isActive }).from(messages).where(eq(messages.conversationId, id)),
  });
  const UNTOUCHED = { chat: { title: 'First', isActive: true }, messages: [{ content: 'original', isActive: true }] };

  const request = (credential: Credential, method: string, body?: unknown, path = 'x') => new Request(`http://localhost/${path}`, {
    method,
    headers: { ...headers(), authorization: `Bearer ${bearer[credential]}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });
  const turnBody = (chat: Chat) => ({
    messages: message(), conversationId: chat.id, selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano',
  });

  type Answers = Record<Credential, readonly number[]>;
  const SESSION_ONLY = { 'account key': [401, 401, 401, 401], 'Home key': [401, 401, 401, 401] } as const;
  const KEYS_ONLY = { session: [401, 401, 401, 401], 'account key': [200, 200, 404, 200], 'Home key': [403, 403, 404, 403] } as const;
  const own = { session: [200, 200, 404, 200], ...SESSION_ONLY } as const;
  const UNDO = { session: [200, 200, 404, 200], 'account key': [200, 200, 404, 200], 'Home key': [403, 403, 404, 403] } as const;

  /** What each route answers for the four chats, in the order of `CHATS`. */
  const ROUTES: [string, (chat: Chat, as: Credential) => Promise<Response>, Answers][] = [
    ['open the chat', (chat, as) => assistantChat.GET(request(as, 'GET'), params({ id: chat.id })), own],
    ['rename it', (chat, as) => assistantChat.PATCH(request(as, 'PATCH', { title: 'Second' }), params({ id: chat.id })), own],
    ['delete it', (chat, as) => assistantChat.DELETE(request(as, 'DELETE'), params({ id: chat.id })), own],
    // Another person's chat reads as one that does not exist yet: 200 with no messages, asserted below.
    ['read its messages', (chat, as) => getGlobalMessages(request(as, 'GET'), params({ id: chat.id })),
      { session: [200, 200, 200, 200], 'account key': [200, 200, 200, 200], 'Home key': [403, 403, 403, 403] }],
    ['edit a message', (chat, as) => assistantMessage.PATCH(request(as, 'PATCH', { content: 'changed' }), params({ id: chat.id, messageId: chat.messageId })), own],
    ['delete a message', (chat, as) => assistantMessage.DELETE(request(as, 'DELETE'), params({ id: chat.id, messageId: chat.messageId })), own],
    ['read its usage', (chat, as) => getUsage(request(as, 'GET'), params({ id: chat.id })), own],
    ['send by the assistant URL', (chat, as) => postGlobalMessage(request(as, 'POST', turnBody(chat)), params({ id: chat.id })),
      { session: [200, 200, 404, 404], ...SESSION_ONLY }],
    ['send without naming a page', (chat, as) => postPageChat(request(as, 'POST', turnBody(chat))),
      { session: [200, 200, 400, 400], 'account key': [401, 401, 400, 400], 'Home key': [401, 401, 400, 400] }],
    ['preview undoing a message', (chat, as) => undo.GET(request(as, 'GET'), params({ messageId: chat.messageId })), UNDO],
    ['undo a message', (chat, as) => undo.POST(request(as, 'POST', { mode: 'messages_only' }), params({ messageId: chat.messageId })), UNDO],
    ['join its stream', async (chat, as) => {
      const messageId = createId();
      const userId = chat.pageId === other.imagoPageId ? other.userId : world.userId;
      await db.insert(aiStreamSessions).values({
        messageId, conversationId: chat.id, userId, channelId: chat.pageId ?? globalChannelId(userId), displayName: 'Person', browserSessionId: 'tab', status: 'complete',
      });
      return joinStream(request(as, 'GET'), params({ messageId }));
    }, { session: [200, 200, 403, 200], ...SESSION_ONLY }],
    ['read by the API', (chat, as) => apiChat.GET(request(as, 'GET'), params({ id: chat.id })), KEYS_ONLY],
    ['delete by the API', (chat, as) => apiChat.DELETE(request(as, 'DELETE'), params({ id: chat.id })), KEYS_ONLY],
  ];
  const CELLS = ROUTES.flatMap(([name, call, answers]) => CREDENTIALS.map((as) => [name, as, call, answers[as]] as const));

  it.each(CELLS)('%s, with a %s', async (_name, as, call, expected) => {
    const answered: number[] = [];
    for (const kind of CHATS) {
      const chat = await newChat(kind);
      const response = await call(chat, as);
      const body = await response.text();
      answered.push(response.status);
      if (response.status !== 200 || kind === "another person's") expect(await stateOf(chat.id), kind).toEqual(UNTOUCHED);
      if (kind === "another person's") expect(body).not.toContain('original');
    }
    expect(answered).toEqual(expected);
  });

  it('lists the first two kinds together, and nothing to a key limited to a drive', async () => {
    const chats: string[] = [];
    for (const kind of CHATS) chats.push((await newChat(kind)).id);
    const [none, imago, , elsewhere] = chats;
    const seeded = (rows: { id: string }[]) => rows.map((row) => row.id).filter((id) => chats.includes(id)).sort();

    for (const as of ['session', 'account key'] as const) {
      const listed = await getAssistantChats(request(as, 'GET', undefined, 'x?paginated=true&limit=100'));
      expect(seeded((await listed.json()).conversations), as).toEqual([none, imago].sort());
    }
    expect((await getAssistantChats(request('Home key', 'GET'))).status).toBe(403);

    const api = async (as: Credential) => (await (await getApiChats(request(as, 'GET', undefined, 'x?limit=100'))).json()).data;
    const rows: { id: string; drive_id: string | null }[] = await api('account key');
    expect(seeded(rows)).toEqual([none, imago, elsewhere].sort());
    expect([none, imago, elsewhere].map((id) => rows.find((row) => row.id === id)?.drive_id)).toEqual([null, homeId, world.acme.driveId]);
    expect(seeded(await api('Home key'))).toEqual([]);
  });

  it.each(['own Imago page', "another person's"] as const)('gives a key limited to Home nothing of a chat on %s by the page routes', async (kind) => {
    const chat = await newChat(kind);
    const pageId = chat.pageId!;
    const refused = [
      await getPageMessages(request('Home key', 'GET', undefined, `x?pageId=${pageId}&conversationId=${chat.id}`)),
      await getAgentMessages(request('Home key', 'GET'), params({ agentId: pageId, conversationId: chat.id })),
      await postPageChat(request('Home key', 'POST', { ...turnBody(chat), chatId: pageId })),
    ];
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403]);
    expect(await stateOf(chat.id)).toEqual(UNTOUCHED);
  });

  it.each([
    ['no drive limit', [], [200, 200, 400, 400]],
    ['a limit to Home', ['home'], [403, 403, 403, 403]],
  ] as const)('a dispatched message that names no page, with %s', async (_label, limit, expected) => {
    const answered: number[] = [];
    for (const kind of CHATS) {
      const chat = await newChat(kind);
      const messageId = createId();
      const { body, signatureHeader } = signAgentDispatch({
        v: 2, actingUserId: world.userId, conversationId: chat.id, chatId: null, depth: 1,
        allowedDriveIds: limit.map(() => homeId), browserSessionId: 'agent-dispatch-matrix', messageId, text: 'dispatched', authentication: null,
      });
      const response = await postDispatch(new Request('http://localhost/api/internal/agent-dispatch', {
        method: 'POST', headers: { [AGENT_DISPATCH_SIGNATURE_HEADER]: signatureHeader }, body,
      }));
      await response.text();
      answered.push(response.status);
      if (response.status !== 200) expect(await stateOf(chat.id), kind).toEqual(UNTOUCHED);
      else expect((await stateOf(chat.id)).messages.map((row) => row.content).join(), kind).toContain('dispatched');
    }
    expect(answered).toEqual(expected);
  });
});

describe('a new assistant chat, with the setting on', () => {
  const setting = (enabled: boolean) => db.insert(featureFlagUserOverrides).values({ flagKey: 'assistant_page_chats', userId: world.userId, enabled })
    .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });
  beforeAll(() => setting(true));
  beforeEach(() => countCreated.mockClear());
  afterAll(() => setting(false));

  const rowOf = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0];
  const messagesOf = (id: string) => db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(messages.createdAt);
  const onImago = () => ({ userId: world.userId, type: 'page', contextId: world.imagoPageId, isShared: false });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const create = async () => (await (await postAssistantChat(new Request('http://localhost/x', {
    method: 'POST', headers: headers(), body: JSON.stringify({ type: 'global' }),
  }))).json()) as { id: string };
  /** What a tab on the assistant URL sends. */
  const send = (id: string, body: Record<string, unknown> = {}) => postGlobalMessage(new Request('http://localhost/x', {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ messages: message(), conversationId: id, selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano', ...body }),
  }), params(id));
  const speak = (id: string, text: string) => persistVoiceTranscript(voiceTranscriptDeps, {
    callId: 'call', userId: world.userId, conversationId: id, role: 'user', text,
  });

  it('is on the Imago page when it is made first', async () => {
    const { id } = await create();
    expect(await rowOf(id)).toMatchObject(onImago());
    expect(countCreated).not.toHaveBeenCalled();
  });

  it('is on the Imago page when a first message makes it, and the tab gets its reply', async () => {
    const id = createId();
    const response = await send(id);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ok');
    expect(await rowOf(id)).toMatchObject(onImago());
    await vi.waitFor(async () => expect((await messagesOf(id)).map((row) => [row.role, row.status])).toEqual([['user', 'complete'], ['assistant', 'complete']]));
    expect((await getGlobalMessages(new Request('http://localhost/x', { headers: headers() }), params(id))).status).toBe(200);
    await vi.waitFor(async () => expect((await rowOf(id)).title).toBe('What can you do here?'));
    expect(countCreated).not.toHaveBeenCalled();
  });

  it('is not made, and nothing runs, when its page cannot be settled: the person is asked to try again', async () => {
    const id = createId();
    const read = vi.spyOn(flags, 'isFeatureEnabled').mockRejectedValue(new Error('unreadable'));
    try {
      const response = await send(id);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'new_chat_unavailable' });
      expect(await rowOf(id)).toBeUndefined();
      expect(await messagesOf(id)).toEqual([]);
    } finally {
      read.mockRestore();
    }
    expect((await send(id)).status).toBe(200);
  });

  it('answers a repeated first message with the reply it has, and runs no second turn', async () => {
    const id = createId();
    const first = message();
    await (await send(id, { messages: first })).text();
    await vi.waitFor(async () => expect((await messagesOf(id)).at(-1)).toMatchObject({ role: 'assistant', status: 'complete' }));
    captured.length = 0;
    const again = await send(id, { messages: first });
    await again.text();
    expect(again.status).toBeLessThan(300);
    expect(captured).toEqual([]);
    expect((await messagesOf(id)).map((row) => row.role)).toEqual(['user', 'assistant']);
  });

  it('is on the Imago page when it is spoken, also when two first turns arrive together', async () => {
    const id = createId();
    const results = await Promise.all([speak(id, 'one'), speak(id, 'two')]);
    expect(results.map((result) => result.saved)).toEqual([true, true]);
    expect(await rowOf(id)).toMatchObject(onImago());
    expect(await messagesOf(id)).toHaveLength(2);
    expect(countCreated).not.toHaveBeenCalled();
  });

  it("does not open or take over another person's chat, a deleted one, or an id no chat can have", async () => {
    const other = await factories.createUser();
    seededUserIds.push(other.id);
    const [foreign, deleted] = [createId(), createId()];
    await db.insert(conversations).values([
      { id: foreign, userId: other.id, type: 'global', contextId: null },
      { id: deleted, userId: world.userId, type: 'global', contextId: null, isActive: false },
    ]);
    const before = [await rowOf(foreign), await rowOf(deleted)];
    captured.length = 0;
    for (const id of [foreign, deleted, 'Not-An-Id']) {
      expect((await send(id)).status, id).toBe(404);
      expect((await speak(id, 'hello')).saved, id).toBe(false);
      expect(await messagesOf(id)).toEqual([]);
    }
    // Made by the other person after the transcript looked for it.
    expect(await voiceTranscriptDeps.createConversation(world.userId, foreign)).toBeUndefined();
    expect([await rowOf(foreign), await rowOf(deleted)]).toEqual(before);
    expect(captured).toEqual([]);
  });

  it('gives an untitled chat its title from the next message, and leaves one it has', async () => {
    const { id } = await create();
    await (await send(id)).text();
    await vi.waitFor(async () => expect((await rowOf(id)).title).toBe('What can you do here?'));
    await db.update(conversations).set({ title: 'Mine' }).where(eq(conversations.id, id));
    await (await send(id)).text();
    expect((await rowOf(id)).title).toBe('Mine');
  });

  it('leaves a chat on no page where it is', async () => {
    const id = createId();
    await db.insert(conversations).values({ id, userId: world.userId, type: 'global', contextId: null });
    await (await send(id)).text();
    expect(await rowOf(id)).toMatchObject({ type: 'global', contextId: null });
  });

  it('turned off again, makes the next one on no page and still answers those made meanwhile', async () => {
    const { id: kept } = await create();
    await setting(false);
    try {
      const { id } = await create();
      expect(await rowOf(id)).toMatchObject({ type: 'global', contextId: null });
      expect(countCreated.mock.calls.map(([at]) => at)).toEqual(['conversation-route']);
      const answer = await send(kept);
      expect(answer.status).toBe(200);
      await answer.text();
      expect(await rowOf(kept)).toMatchObject(onImago());
      const listed = await (await getAssistantChats(new Request('http://localhost/x?paginated=true&limit=100', { headers: headers() }))).json();
      expect(listed.conversations.map((chat: { id: string }) => chat.id)).toContain(kept);
    } finally {
      await setting(true);
    }
  });
});

it('negative control: an empty personal root refuses both interactive surfaces before any provider call or billing write', async () => {
  await vi.waitFor(async () => expect(await db.select().from(creditHolds).where(eq(creditHolds.userId, world.userId))).toEqual([]));
  const [root] = await db.select().from(wallets).where(eq(wallets.userId, world.userId));
  await db.update(wallets).set({ monthlyRemainingCents: 0, topupRemainingCents: 0 }).where(eq(wallets.id, root.id));
  const ledgerBefore = await db.select().from(creditLedger).where(eq(creditLedger.userId, world.userId));
  captured.length = 0;
  const pageResponse = await postPageChat(new Request('http://localhost/api/ai/chat', { method: 'POST', headers: headers(), body: JSON.stringify({ messages: message(), chatId: world.imagoPageId, conversationId: createId(), selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano' }) }));
  const id = createId();
  const globalResponse = await postGlobalMessage(new Request(`http://localhost/api/ai/global/${id}/messages`, { method: 'POST', headers: headers(), body: JSON.stringify({ messages: message(), conversationId: id, selectedProvider: 'openai', selectedModel: 'openai/gpt-5.4-nano' }) }), { params: Promise.resolve({ id }) });
  expect(pageResponse.status).toBe(402);
  expect(await pageResponse.json()).toMatchObject({ source: 'own_credits', refusalReason: 'source_empty' });
  expect(globalResponse.status).toBe(402);
  expect(await globalResponse.json()).toMatchObject({ error: 'out_of_credits' });
  expect(captured).toEqual([]);
  expect(await db.select().from(creditHolds).where(eq(creditHolds.userId, world.userId))).toEqual([]);
  expect(await db.select().from(creditLedger).where(eq(creditLedger.userId, world.userId))).toEqual(ledgerBefore);
});
