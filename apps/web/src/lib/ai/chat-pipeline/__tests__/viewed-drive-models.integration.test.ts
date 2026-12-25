// @vitest-environment node
/**
 * POL-8 for the assistant on the person's own Imago page: the drive on screen, and any other, takes part in a turn only
 * when its organization allows the model the turn RESOLVED (ADR 0009 I6 on the person's own key). The turn itself runs.
 *
 * Driven through the real `POST /api/ai/chat` against Postgres; only the language model is replaced, and it records all
 * it was sent. Everything of the organization's drive carries one mark, so one search finds any of it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { MockLanguageModelV3 } from 'ai/test';

type CallOptions = Parameters<MockLanguageModelV3['doStream']>[0];

const ALLOWED = 'allowed-model';
const OTHER = 'other-model';
const ran = vi.hoisted(() => ({ model: '', keySource: 'managed' as 'managed' | 'user_key', failPolicies: false }));
const captured: CallOptions[] = [];

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...actual,
    createAIProvider: vi.fn(async () => ({
      model: new Mock({
        doStream: async (options: CallOptions) => {
          captured.push(options);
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
      modelName: ran.model,
      keySource: ran.keySource,
    })),
    updateUserProviderSettings: vi.fn(async () => undefined),
  };
});
vi.mock('@pagespace/lib/organizations/policy-reader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pagespace/lib/organizations/policy-reader')>();
  return {
    ...actual,
    getDrivePolicies: (...args: Parameters<typeof actual.getDrivePolicies>) =>
      ran.failPolicies ? Promise.reject(new Error('unreadable')) : actual.getDrivePolicies(...args),
  };
});

import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { commands } from '@pagespace/db/schema/commands';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { globalAssistantConfig, integrationConnections, integrationProviders } from '@pagespace/db/schema/integrations';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import type { IntegrationProviderConfig } from '@pagespace/lib/integrations/types';
import { buildLocationTurnPrompt, type LocationAgentAccess } from '@/lib/ai/core/location-prompt';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST } from '@/app/api/ai/chat/route';

/** On everything that belongs to the organization's drive. */
const MARK = `orgmark${createId().slice(0, 8)}`;
/** On what belongs to the person alone. */
const OWN = `ownmark${createId().slice(0, 8)}`;

let world: { userId: string; orgId: string; token: string; imagoPageId: string; orgDriveId: string; orgPageId: string; ownDriveId: string; ownPageId: string; providerId: string };

vi.setConfig({ testTimeout: 60_000 });

beforeAll(async () => {
  await ensureTestDb();
  const user = await factories.createUser({ subscriptionTier: 'pro' });
  await db.insert(wallets).values({ userId: user.id, monthlyRemainingCents: 100000 });
  await factories.createDrive(user.id, { kind: 'HOME', name: 'Home', slug: 'home' });
  const orgId = createId();
  await db.insert(organizations).values({ id: orgId, name: 'Northwind', slug: `nw-${createId()}`, ownerId: user.id, policies: { modelAllowlist: [ALLOWED] } });
  await db.insert(orgMembers).values({ orgId, userId: user.id, role: 'OWNER' });
  await factories.createOrgSubscription(orgId, { status: 'active' });

  const orgDrive = await factories.createDrive(user.id, { orgId, name: `${MARK} drive`, slug: `${MARK}-drive`, drivePrompt: `${MARK} instructions` });
  const orgPage = await factories.createPage(orgDrive.id, { title: `${MARK} plan`, type: 'DOCUMENT' });
  await factories.createPage(orgDrive.id, { title: `${MARK} agent`, type: 'AI_CHAT', agentDefinition: `${MARK} definition` });
  await db.insert(commands).values({ driveId: orgDrive.id, trigger: `${MARK}-steps`, description: `${MARK} description`, entryPageId: orgPage.id });
  const slug = `${MARK}-tools`;
  const config: IntegrationProviderConfig = {
    id: slug, name: slug, authMethod: { type: 'none' }, baseUrl: 'https://integration.invalid',
    tools: [{
      id: 'lookup', name: 'Lookup', description: 'Look something up.', category: 'read',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      execution: { type: 'http', config: { method: 'GET', pathTemplate: '/lookup' } },
    }],
  };
  const [provider] = await db.insert(integrationProviders).values({ slug, name: slug, providerType: 'custom', config }).returning();
  await db.insert(integrationConnections).values({ providerId: provider.id, name: slug, status: 'active', visibility: 'all_drives', driveId: orgDrive.id });
  await db.insert(globalAssistantConfig).values({ userId: user.id, enabledUserIntegrations: [], driveOverrides: {}, inheritDriveIntegrations: true });
  await db.insert(userPersonalization).values({ userId: user.id, enabled: true, bio: `${MARK} memory`, memoryOrgIds: [orgId] });

  const ownDrive = await factories.createDrive(user.id, { name: `${OWN} drive`, slug: `${OWN}-drive`, drivePrompt: `${OWN} instructions` });
  const ownPage = await factories.createPage(ownDrive.id, { title: `${OWN} plan`, type: 'DOCUMENT' });
  const { agents } = await provisionImagoAgents(user.id);
  world = {
    userId: user.id, orgId, imagoPageId: agents.imago, providerId: provider.id,
    token: await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000, authentication: null }),
    orgDriveId: orgDrive.id, orgPageId: orgPage.id, ownDriveId: ownDrive.id, ownPageId: ownPage.id,
  };
}, 60_000);

beforeEach(() => {
  ran.model = OTHER;
  ran.keySource = 'managed';
  ran.failPolicies = false;
});

afterAll(async () => {
  if (!world) return;
  await db.delete(drives).where(eq(drives.ownerId, world.userId));
  await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, world.orgId));
  await db.delete(organizations).where(eq(organizations.id, world.orgId));
  await db.delete(users).where(eq(users.id, world.userId));
  await db.delete(integrationProviders).where(eq(integrationProviders.id, world.providerId));
});

/** A chat on the Imago page whose plan is the organization's page, with one earlier look at each drive's page. */
async function chatWithHistory(): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, type: 'page', contextId: world.imagoPageId, userId: world.userId, isActive: true, planPageId: world.orgPageId });
  const read = (toolCallId: string, pageId: string, content: string) => ({
    call: { toolCallId, toolName: 'read_page', input: { pageId, title: content }, state: 'output-available' },
    result: { toolCallId, toolName: 'read_page', output: { success: true, content }, state: 'output-available' },
  });
  const reads = [read('call_org', world.orgPageId, `${MARK} contents`), read('call_own', world.ownPageId, `${OWN} contents`)];
  const at = Date.now() - 60_000;
  await db.insert(messages).values([
    { id: createId(), conversationId: id, userId: world.userId, role: 'user', content: 'Read both.', createdAt: new Date(at) },
    {
      id: createId(), conversationId: id, userId: null, role: 'assistant', content: 'Read them.', createdAt: new Date(at + 1000),
      toolCalls: JSON.stringify(reads.map(({ call }) => call)), toolResults: JSON.stringify(reads.map(({ result }) => result)),
    },
  ] as (typeof messages.$inferInsert)[]);
  return id;
}

/** All the model was sent on one real turn: the prompt and the tools. */
async function turn(contextRef: ContextRef | undefined, conversationId: string): Promise<string> {
  captured.length = 0;
  const response = await POST(new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${world.token}`, 'x-browser-session-id': 'browser-viewed-drive' },
    body: JSON.stringify({
      messages: [{ id: createId(), role: 'user', parts: [{ type: 'text', text: 'What is here?' }] }],
      chatId: world.imagoPageId, conversationId, showPageTree: true, ...(contextRef && { contextRef }),
    }),
  }));
  expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
  await response.text();
  await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0), { timeout: 15_000 });
  const { prompt, tools } = captured[0];
  return JSON.stringify([prompt, tools]);
}

const onOrgPage = (): ContextRef => ({ routeType: 'page', pageId: world.orgPageId, driveId: world.orgDriveId });
const onOwnPage = (): ContextRef => ({ routeType: 'page', pageId: world.ownPageId, driveId: world.ownDriveId });
const locationOf = (kind: LocationAgentAccess['kind']): string =>
  JSON.stringify(buildLocationTurnPrompt({ currentDrive: { name: 'Drive' }, agentAccess: { kind } })).slice(1, -1);

/** The places of the organization's content the turn carried. */
const found = (sent: string): string[] =>
  ['instructions', 'plan', 'agent', 'definition', 'memory', 'contents', 'drive', '-steps', '-tools'].filter((what) => sent.includes(what.startsWith('-') ? `${MARK}${what}` : `${MARK} ${what}`));

describe('a turn on the own Imago page and the drive on screen', () => {
  it('carries the drive when its organization allows the model', async () => {
    ran.model = ALLOWED;
    const sent = await turn(onOrgPage(), await chatWithHistory());
    expect(found(sent)).toEqual(['instructions', 'plan', 'agent', 'definition', 'memory', 'contents', 'drive', '-steps', '-tools']);
    expect(sent).toContain(`(pageId: ${world.orgPageId})`);
  });

  it('runs without the drive, and says so, when its organization does not allow the model', async () => {
    const sent = await turn(onOrgPage(), await chatWithHistory());
    expect(found(sent)).toEqual([]);
    expect(sent).not.toContain(MARK);
    for (const id of [world.orgDriveId, world.orgPageId]) expect(sent).not.toContain(id);
    expect(sent).toContain(locationOf('model_not_allowed'));
    // What is the person's own is still there.
    expect(sent).toContain(`${OWN} drive`);
    expect(sent).toContain(`${OWN} contents`);
  });

  it('runs without the drive on the person\'s own key, whatever the model', async () => {
    ran.model = ALLOWED;
    ran.keySource = 'user_key';
    const sent = await turn(onOrgPage(), await chatWithHistory());
    expect(sent).not.toContain(MARK);
    expect(sent).toContain(locationOf('org_on_own_key'));
    expect(sent).toContain(`${OWN} contents`);
  });

  it('runs without the drive when the rules cannot be read', async () => {
    ran.model = ALLOWED;
    const conversationId = await chatWithHistory();
    ran.failPolicies = true;
    const sent = await turn(onOrgPage(), conversationId);
    // Memory answers to the organization itself, which could be read and allows this model.
    expect(found(sent).filter((what) => what !== 'memory')).toEqual([]);
    expect(sent).toContain(locationOf('model_not_allowed'));
  });

  it.each([['another drive', () => onOwnPage()], ['no drive', () => undefined]])('leaves the organization\'s content out with %s on screen too', async (_label, ref) => {
    const sent = await turn(ref(), await chatWithHistory());
    expect(sent).not.toContain(MARK);
    expect(sent).toContain(`${OWN} drive`);
  });
});
