// @vitest-environment node
/**
 * POL-8 for the assistant on the person's own Imago page: the drive on screen, and any other, takes part in a turn only
 * when its organization allows the model the turn RESOLVED (ADR 0009 I6 on the person's own key). The turn itself runs.
 *
 * Driven through the real `POST /api/ai/chat` against Postgres; only the language model is replaced, and it records all
 * it was sent. Everything of the organization's drive carries one mark, so one search finds any of it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import type { MockLanguageModelV3 } from 'ai/test';

type CallOptions = Parameters<MockLanguageModelV3['doStream']>[0];

const ALLOWED = 'allowed-model';
const OTHER = 'other-model';
const ran = vi.hoisted(() => ({ model: '', keySource: 'managed' as 'managed' | 'user_key', failPolicies: false, overflows: 0 }));
const captured: CallOptions[] = [];

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...actual,
    createAIProvider: vi.fn(async () => ({
      model: new Mock({
        doGenerate: async (options: CallOptions) => {
          captured.push(options);
          return {
            content: [{ type: 'text', text: 'ok' }], warnings: [], finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          };
        },
        doStream: async (options: CallOptions) => {
          captured.push(options);
          if (ran.overflows > 0) {
            ran.overflows--;
            throw new Error("This model's maximum context length is 8192 tokens.");
          }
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
    getPoliciesOfDrives: (...args: Parameters<typeof actual.getPoliciesOfDrives>) =>
      ran.failPolicies ? Promise.reject(new Error('unreadable')) : actual.getPoliciesOfDrives(...args),
  };
});
const compactions = vi.hoisted(() => ({ run: vi.fn(async (_params: { turnModelOnly?: boolean }) => undefined) }));
vi.mock('@/lib/ai/core/compaction/compaction-service', () => ({ runCompaction: compactions.run }));
const integrations = vi.hoisted(() => ({ asked: vi.fn((_input: { contextDriveId?: string | null }) => undefined) }));
vi.mock('@/lib/ai/core/integration-tool-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/integration-tool-resolver')>();
  return {
    ...actual,
    resolvePageAgentIntegrationTools: (...args: Parameters<typeof actual.resolvePageAgentIntegrationTools>) => {
      integrations.asked(...args);
      return actual.resolvePageAgentIntegrationTools(...args);
    },
  };
});
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (work: () => unknown) => { void work(); },
}));

import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { commands } from '@pagespace/db/schema/commands';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives } from '@pagespace/db/schema/core';
import { globalAssistantConfig, integrationConnections, integrationProviders } from '@pagespace/db/schema/integrations';
import { driveAgentMembers, pagePermissions } from '@pagespace/db/schema/members';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { hashToken } from '@pagespace/lib/auth/token-utils';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import type { IntegrationProviderConfig } from '@pagespace/lib/integrations/types';
import { buildLocationTurnPrompt, type LocationAgentAccess } from '@/lib/ai/core/location-prompt';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST } from '@/app/api/ai/chat/route';
import { POST as postSideQuestion } from '@/app/api/ai/btw/route';
import { POST as postCompletion } from '@/app/api/v1/chat/completions/route';
import { sessionRepository } from '@/lib/repositories/session-repository';
import { closedDriveInView, DRIVE_RULES_NOT_CHECKED, drivesForModel, historyForModel, ORG_DRIVES_NOT_ON_OWN_KEY, RESULT_NOT_SHOWN, SOME_DRIVES_NOT_AVAILABLE } from '@/lib/ai/core/drive-model-reach';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import type { LocationContext } from '@/lib/ai/shared/chat-types';
import { agentCommunicationTools, executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { driveTools } from '@/lib/ai/tools/drive-tools';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { SUMMARY_NOT_SHOWN } from '@/lib/ai/core/compaction/prepare-context';
import type { UIMessage } from 'ai';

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
  ran.overflows = 0;
});

afterAll(async () => {
  if (!world) return;
  await deleteDrives(eq(drives.ownerId, world.userId));
  await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, world.orgId));
  await db.delete(organizations).where(eq(organizations.id, world.orgId));
  await db.delete(users).where(eq(users.id, world.userId));
  await db.delete(integrationProviders).where(eq(integrationProviders.id, world.providerId));
});

/** A chat on the Imago page (or `agentId`) whose plan is the organization's page, with an earlier look at each drive's page. */
async function chatWithHistory(agentId = world.imagoPageId, readPages = [world.orgPageId, world.ownPageId]): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({ id, type: 'page', contextId: agentId, userId: world.userId, isActive: true, planPageId: world.orgPageId });
  const read = (toolCallId: string, pageId: string, content: string) => ({
    call: { toolCallId, toolName: 'read_page', input: { pageId, title: content }, state: 'output-available' },
    result: { toolCallId, toolName: 'read_page', output: { success: true, content }, state: 'output-available' },
  });
  const reads = readPages.map((pageId) => read(pageId === world.orgPageId ? 'call_org' : 'call_own', pageId, `${pageId === world.orgPageId ? MARK : OWN} contents`));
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

/** Whose assistant is asked. */
type Asker = { token: string; imagoPageId: string };

/** All the model was sent on one real turn: the prompt and the tools. */
async function turn(contextRef: ContextRef | undefined, conversationId: string, as: Asker = world): Promise<string> {
  captured.length = 0;
  const response = await POST(new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${as.token}`, 'x-browser-session-id': 'browser-viewed-drive' },
    body: JSON.stringify({
      messages: [{ id: createId(), role: 'user', parts: [{ type: 'text', text: 'What is here?' }] }],
      chatId: as.imagoPageId, conversationId, showPageTree: true, ...(contextRef && { contextRef }),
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
    // Both lists say it: the drives and the agents.
    expect(sent.split(SOME_DRIVES_NOT_AVAILABLE)).toHaveLength(3);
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
    // Both lists name the reason: another model would not help.
    expect(sent.split(ORG_DRIVES_NOT_ON_OWN_KEY)).toHaveLength(3);
    expect(sent).not.toContain(SOME_DRIVES_NOT_AVAILABLE);
  });

  it('runs without the drive when the rules cannot be read', async () => {
    ran.model = ALLOWED;
    const conversationId = await chatWithHistory();
    ran.failPolicies = true;
    const sent = await turn(onOrgPage(), conversationId);
    // Memory answers to the organization itself, which could be read and allows this model.
    expect(found(sent).filter((what) => what !== 'memory')).toEqual([]);
    expect(sent).toContain(locationOf('rules_not_checked'));
    expect(sent.split(DRIVE_RULES_NOT_CHECKED)).toHaveLength(3);
    expect(sent).not.toContain(SOME_DRIVES_NOT_AVAILABLE);
    // A drive without an organization has no rules to read.
    expect(sent).toContain(`${OWN} drive`);
  });

  it.each([['another drive', () => onOwnPage()], ['no drive', () => undefined]])('leaves the organization\'s content out with %s on screen too', async (_label, ref) => {
    const sent = await turn(ref(), await chatWithHistory());
    expect(sent).not.toContain(MARK);
    expect(sent).toContain(`${OWN} drive`);
  });
});

describe('the earlier calls of a chat, as the model of a turn is shown them', () => {
  const run = (aiModel: string) => ({ aiProvider: 'ollama', aiModel, runsModel: true as const, modelKeySource: 'managed' as const });
  const calls = (...parts: object[]) => [{ id: 'm1', role: 'assistant', parts: [{ type: 'text', text: 'Looked.' }, ...parts] }] as unknown as UIMessage[];
  const call = (toolName: string, input: unknown, output: unknown) => ({ type: `tool-${toolName}`, toolCallId: createId(), state: 'output-available', input, output });

  it('should say of a closed call that it ran, not that it failed', async () => {
    const history = calls(call('read_page', { pageId: world.orgPageId }, { success: true, content: 'text' }));
    const shown = await historyForModel(history, run(OTHER));
    expect(shown.withheld).toBe(true);
    expect(shown.history[0].parts[0]).toEqual({ type: 'text', text: 'Looked.' });
    expect(shown.history[0].parts[1]).toMatchObject({ type: 'tool-read_page', state: 'output-available', input: {}, output: { note: RESULT_NOT_SHOWN } });
    expect(JSON.stringify(shown.history)).not.toContain('success');
    // As for a call trimmed for its size: the model neither repeats it nor builds on what it no longer sees.
    expect(RESULT_NOT_SHOWN).toContain('do not repeat a change it made; read the current state again if you need it');
  });

  it('should leave the history as it is for a model that may be shown all of it', async () => {
    const history = calls(call('read_page', { pageId: world.orgPageId }, { success: true }));
    const shown = await historyForModel(history, run(ALLOWED));
    expect(shown).toEqual({ history, withheld: false });
    expect(shown.history).toBe(history);
  });

  it.each([
    ['at the start of a line', (id: string): unknown => `Pages:\n${id}\tPlan`],
    ['in a text that is JSON itself', (id: string): unknown => ({ stdout: JSON.stringify({ text: `Pages:\n${id}\n` }) })],
    ['as a key', (id: string): unknown => ({ pages: { [id]: 'Plan' } })],
    ['in a link', (id: string): unknown => [`See /dashboard/x/${id}.`]],
    ['after a terminal colour code', (id: string): unknown => ({ stdout: `\u001b[1;32m${id}\u001b[0m` })],
    ['after a colour code kept as text', (id: string): unknown => ({ stdout: JSON.stringify(`\u001b[32m${id}`) })],
    ['after a percent code', (id: string): unknown => `https://example.com/?next=%2fdashboard%2f${id}`],
  ])('should find a page named %s of a listing', async (_label, output) => {
    expect((await historyForModel(calls(call('bash', {}, output(world.orgPageId))), run(OTHER))).withheld).toBe(true);
    expect((await historyForModel(calls(call('bash', {}, output(world.ownPageId))), run(OTHER))).withheld).toBe(false);
  });

  it('should find a page named only in the text of an error', async () => {
    const failed = { type: 'tool-read_page', toolCallId: 'c', state: 'output-error', input: {}, errorText: `No access to\n${world.orgPageId}` };
    const shown = await historyForModel(calls(failed), run(OTHER));
    expect(shown.history[0].parts[1]).toMatchObject({ state: 'output-error', errorText: RESULT_NOT_SHOWN });
  });

  it('should keep a question to the person and their answer', async () => {
    const asked = [`Which page, ${world.orgPageId}?`, { answers: [`The one in ${world.orgDriveId}`] }] as const;
    const history = calls(call('ask_user', { question: asked[0] }, asked[1]), { ...call('x', { question: asked[0] }, asked[1]), type: 'dynamic-tool', toolName: 'ask_user' });
    expect(await historyForModel(history, run(OTHER))).toEqual({ history, withheld: false });
  });

  it('should leave out every call that names an id when the rules cannot be read', async () => {
    ran.failPolicies = true;
    const shown = await historyForModel(calls(call('read_page', { pageId: world.orgPageId }, 'text'), call('add', { a: 1 }, 2)), run(ALLOWED));
    expect(shown.history[0].parts.slice(1)).toMatchObject([{ output: { note: RESULT_NOT_SHOWN } }, { input: { a: 1 }, output: 2 }]);
  });
});

/** Long enough ago for a new summary to be written. */
const at0 = Date.now() - 3_600_000;
/** The chat with a stored summary of its first message. */
const summarized = async (conversationId: string, agentId = world.imagoPageId): Promise<string> => {
  const [first] = await db.select({ id: messages.id, createdAt: messages.createdAt }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(messages.createdAt).limit(1);
  await db.insert(conversationCompactions).values({
    conversationId, source: 'page', pageId: agentId, summary: `${MARK} summary`, summaryTokens: 10,
    compactedUpToMessageId: first.id, compactedUpToCreatedAt: first.createdAt, summaryVersion: 1, lastCompactedAt: new Date(at0),
  });
  return conversationId;
};

describe('the stored summary of a chat on the own Imago page', () => {
  it('should be shown to a model that every organization of the person allows', async () => {
    ran.model = ALLOWED;
    const sent = await turn(undefined, await summarized(await chatWithHistory()));
    expect(sent).toContain(`${MARK} summary`);
    expect(sent).not.toContain(SUMMARY_NOT_SHOWN);
  });

  it.each([
    ['one of them does not allow the model', () => { ran.model = OTHER; }],
    ['the turn runs on their own key', () => { ran.model = ALLOWED; ran.keySource = 'user_key'; }],
    ['the rules cannot be read', () => { ran.model = ALLOWED; ran.failPolicies = true; }],
  ])('should be left out, and the model told so, when %s', async (_label, given) => {
    const conversationId = await summarized(await chatWithHistory());
    given();
    const sent = await turn(undefined, conversationId);
    expect(sent).not.toContain(`${MARK} summary`);
    expect(sent).toContain(SUMMARY_NOT_SHOWN);
    const [kept] = await db.select({ summary: conversationCompactions.summary }).from(conversationCompactions).where(eq(conversationCompactions.conversationId, conversationId));
    expect(kept.summary).toBe(`${MARK} summary`);
  });
});

describe('a page chat opened with an ordinary agent', () => {
  const agentOf = async (userScopedAccess: boolean) => (await factories.createPage(world.ownDriveId, { title: 'Ordinary', type: 'AI_CHAT', content: '', userScopedAccess })).id;
  const ask = async (agentId: string, model: string, readPages: string[], withSummary = true) => {
    ran.model = model;
    const id = await chatWithHistory(agentId, readPages);
    return turn(undefined, withSummary ? await summarized(id, agentId) : id, { token: world.token, imagoPageId: agentId });
  };
  const both = () => [world.orgPageId, world.ownPageId];

  it.each([['with drives of its own', false], ['with the reach of the person', true]])('should show the results and the summary to a model they are for, %s', async (_label, wide) => {
    const agentId = await agentOf(wide);
    const sent = await ask(agentId, ALLOWED, both(), false);
    for (const what of [`${MARK} contents`, `${OWN} contents`]) expect(sent).toContain(what);
    expect(await ask(agentId, ALLOWED, both())).toContain(`${MARK} summary`);
  });

  it.each([['with drives of its own', false], ['with the reach of the person', true]])('should leave out what another model may not be shown, %s', async (_label, wide) => {
    const agentId = await agentOf(wide);
    const sent = await ask(agentId, OTHER, both(), false);
    expect(sent).not.toContain(`${MARK} contents`);
    for (const what of [`${OWN} contents`, RESULT_NOT_SHOWN]) expect(sent).toContain(what);
    const kept = await ask(agentId, OTHER, both());
    expect(kept).not.toContain(`${MARK} summary`);
    expect(kept).toContain(SUMMARY_NOT_SHOWN);
  });

  it('should judge a summary by all of the person\'s drives only when the agent reads them all', async () => {
    expect(await ask(await agentOf(false), OTHER, [world.ownPageId])).toContain(`${MARK} summary`);
    const kept = await ask(await agentOf(true), OTHER, [world.ownPageId]);
    expect(kept).not.toContain(`${MARK} summary`);
    expect(kept).toContain(SUMMARY_NOT_SHOWN);
  });
});

describe('the summary of a chat that read a page shared with the person', () => {
  it('should be left out when the drive of that page does not allow the model, though the person is no member of it', async () => {
    const [lead, person] = await Promise.all([factories.createUser(), factories.createUser({ subscriptionTier: 'pro' })]);
    const orgId = createId();
    try {
      await db.insert(wallets).values({ userId: person.id, monthlyRemainingCents: 100000 });
      await factories.createDrive(person.id, { kind: 'HOME', name: 'Home', slug: 'home' });
      await db.insert(organizations).values({ id: orgId, name: 'Southwind', slug: `sw-${createId()}`, ownerId: lead.id, policies: { modelAllowlist: [ALLOWED] } });
      await db.insert(orgMembers).values({ orgId, userId: lead.id, role: 'OWNER' });
      await factories.createOrgSubscription(orgId, { status: 'active' });
      const drive = await factories.createDrive(lead.id, { orgId, name: 'Shared from', slug: `sf-${createId()}` });
      const page = await factories.createPage(drive.id, { title: 'Shared', type: 'DOCUMENT' });
      await db.insert(pagePermissions).values({ pageId: page.id, userId: person.id, canView: true, canEdit: false, canShare: false, canDelete: false, grantedBy: lead.id });
      const { agents } = await provisionImagoAgents(person.id);
      const as: Asker = {
        imagoPageId: agents.imago,
        token: await sessionService.createSession({ userId: person.id, type: 'user', scopes: ['*'], expiresInMs: 60 * 60 * 1000, authentication: null }),
      };
      const chat = async () => {
        const id = createId();
        await db.insert(conversations).values({ id, type: 'page', contextId: agents.imago, userId: person.id, isActive: true });
        const at = Date.now() - 60_000;
        const [asked, read] = [createId(), createId()];
        await db.insert(messages).values([
          { id: asked, conversationId: id, userId: person.id, role: 'user', content: 'Read it.', createdAt: new Date(at) },
          {
            id: read, conversationId: id, userId: null, role: 'assistant', content: 'Read it.', createdAt: new Date(at + 1000),
            toolCalls: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', input: { pageId: page.id }, state: 'output-available' }]),
            toolResults: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', output: { content: 'text' }, state: 'output-available' }]),
          },
        ] as (typeof messages.$inferInsert)[]);
        // The call itself is in the condensed part.
        await db.insert(conversationCompactions).values({
          conversationId: id, source: 'page', pageId: agents.imago, summary: `${MARK} summary`, summaryTokens: 10,
          compactedUpToMessageId: read, compactedUpToCreatedAt: new Date(at + 1000), summaryVersion: 1, lastCompactedAt: new Date(at0),
        });
        return id;
      };
      ran.model = ALLOWED;
      expect(await turn(undefined, await chat(), as)).toContain(`${MARK} summary`);
      ran.model = OTHER;
      const sent = await turn(undefined, await chat(), as);
      expect(sent).not.toContain(MARK);
      expect(sent).toContain(SUMMARY_NOT_SHOWN);
    } finally {
      await deleteDrives(inArray(drives.ownerId, [lead.id, person.id]));
      await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
      await db.delete(users).where(inArray(users.id, [lead.id, person.id]));
    }
  });
});

describe('a turn that no longer fits its model', () => {
  it('should store a summary at once, but none when the one there was left out: the turn is answered and the row stays', async () => {
    const chat = async () => {
      const id = await summarized(await chatWithHistory());
      // Nothing in the messages after the summary is left out: only the summary itself is.
      await db.update(messages).set({ toolCalls: null, toolResults: null }).where(eq(messages.conversationId, id));
      const at = Date.now() - 40_000;
      await db.insert(messages).values([0, 1, 2, 3].map((i) => ({
        id: createId(), conversationId: id, userId: i % 2 ? null : world.userId, role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(500), createdAt: new Date(at + i * 1000),
      })) as (typeof messages.$inferInsert)[]);
      return id;
    };
    const stored = async (id: string) => (await db.select().from(conversationCompactions).where(eq(conversationCompactions.conversationId, id)))[0];

    compactions.run.mockClear();
    ran.model = ALLOWED;
    ran.overflows = 1;
    await turn(undefined, await chat());
    expect(captured.length).toBe(2);
    expect(compactions.run).toHaveBeenCalledTimes(1);

    compactions.run.mockClear();
    ran.model = OTHER;
    ran.overflows = 1;
    const id = await chat();
    const before = await stored(id);
    await turn(undefined, id);
    expect(captured.length).toBe(2);
    await vi.waitFor(async () => {
      const rows = await db.select({ content: messages.content }).from(messages).where(eq(messages.conversationId, id));
      expect(rows.some((row) => row.content.includes('ok'))).toBe(true);
    }, { timeout: 10_000 });
    expect(compactions.run).not.toHaveBeenCalled();
    expect(await stored(id)).toEqual(before);
  });
});

describe('the summary a long chat is given after a turn', () => {
  const longChat = async (): Promise<string> => {
    const id = await chatWithHistory();
    const at = Date.now() - 50_000;
    await db.insert(messages).values(Array.from({ length: 12 }, (_, i) => ({
      id: createId(), conversationId: id, userId: i % 2 ? null : world.userId, role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(16_000), createdAt: new Date(at + i * 1000),
    })) as (typeof messages.$inferInsert)[]);
    return id;
  };

  it('should be written when the model was shown the whole history, and not when a part was left out', async () => {
    compactions.run.mockClear();
    ran.model = ALLOWED;
    await turn(undefined, await longChat());
    await vi.waitFor(() => expect(compactions.run).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    // The history was chosen for the turn's model, so that model writes the summary.
    expect(compactions.run.mock.calls[0][0]).toMatchObject({ turnModelOnly: true });

    compactions.run.mockClear();
    ran.model = OTHER;
    const conversationId = await longChat();
    await turn(undefined, conversationId);
    // The turn is over once its reply is stored; the summary would have been asked for by then.
    await vi.waitFor(async () => expect((await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversationId))).length).toBe(16), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(compactions.run).not.toHaveBeenCalled();
  });
});

describe('a stored thread of the completions API', () => {
  let key: string;
  beforeAll(async () => {
    key = `mcp_${randomBytes(24).toString('hex')}`;
    await sessionRepository.createMcpTokenWithDriveScopes({
      userId: world.userId, tokenHash: hashToken(key), tokenPrefix: key.slice(0, 12), name: 'threads', isScoped: false, drives: [],
    });
  });

  const agentPage = async (userScopedAccess = false): Promise<string> =>
    (await factories.createPage(world.ownDriveId, { title: 'Asked by API', type: 'AI_CHAT', content: '', userScopedAccess })).id;

  /** A thread with one earlier look at a page; a long one has that look condensed into its summary. */
  const thread = async (agentId: string, read: { pageId: string; content: string }, long = false): Promise<string> => {
    const [id, looked] = [createId(), createId()];
    const at = Date.now() - 60_000;
    await db.insert(conversations).values({ id, type: 'client', contextId: world.ownDriveId, agentPageId: agentId, userId: world.userId, isActive: true });
    await db.insert(messages).values([
      { id: createId(), conversationId: id, userId: world.userId, role: 'user', content: 'Read it.', createdAt: new Date(at) },
      {
        id: looked, conversationId: id, userId: null, role: 'assistant', content: 'Looked at it.', createdAt: new Date(at + 1000),
        toolCalls: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', input: { pageId: read.pageId }, state: 'output-available' }]),
        toolResults: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', output: { content: read.content }, state: 'output-available' }]),
      },
      ...Array.from({ length: long ? 12 : 0 }, (_, i) => ({
        id: createId(), conversationId: id, userId: i % 2 ? null : world.userId, role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(16_000), createdAt: new Date(at + 2000 + i * 1000),
      })),
    ] as (typeof messages.$inferInsert)[]);
    if (long) {
      await db.insert(conversationCompactions).values({
        conversationId: id, source: 'page', pageId: agentId, summary: `${MARK} summary`, summaryTokens: 10,
        compactedUpToMessageId: looked, compactedUpToCreatedAt: new Date(at + 1000), summaryVersion: 1, lastCompactedAt: new Date(at0),
      });
    }
    return id;
  };

  /** The prompt of one real call that goes on with the thread, once its answer has ended. */
  const complete = async (agentId: string, conversationId: string): Promise<string> => {
    captured.length = 0;
    compactions.run.mockClear();
    const response = await postCompletion(new Request('http://localhost/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: `ps-agent://${agentId}`, messages: [{ role: 'user', content: 'Go on.' }], stream: true, conversation_id: conversationId }),
    }));
    expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
    expect(await response.text()).toContain('[DONE]');
    return JSON.stringify(captured[0].prompt);
  };

  it('should show the model of a call the earlier results that are for it', async () => {
    const agentId = await agentPage();
    const org = { pageId: world.orgPageId, content: `${MARK} contents` };
    const own = { pageId: world.ownPageId, content: `${OWN} contents` };
    ran.model = ALLOWED;
    expect(await complete(agentId, await thread(agentId, org))).toContain(org.content);

    ran.model = OTHER;
    const sent = await complete(agentId, await thread(agentId, org));
    expect(sent).not.toContain(MARK);
    expect(sent).not.toContain(world.orgPageId);
    expect(sent).toContain(RESULT_NOT_SHOWN);
    expect(sent).toContain('Looked at it.');
    expect(await complete(agentId, await thread(agentId, own))).toContain(own.content);
  });

  it('should show and store the summary by what the agent reads', async () => {
    const [agent, wide] = await Promise.all([agentPage(), agentPage(true)]);
    const [org, own] = [world.orgPageId, world.ownPageId].map((pageId) => ({ pageId, content: 'text' }));
    for (const [agentId, model, read] of [[agent, ALLOWED, org], [agent, OTHER, own], [wide, ALLOWED, own]] as const) {
      ran.model = model;
      expect(await complete(agentId, await thread(agentId, read, true))).toContain(`${MARK} summary`);
      expect(compactions.run).toHaveBeenCalledTimes(1);
      // The history was chosen for the call's model, so that model writes the summary.
      expect(compactions.run.mock.calls[0][0]).toMatchObject({ turnModelOnly: true });
    }

    ran.model = OTHER;
    for (const [agentId, read] of [[agent, org], [wide, own]] as const) {
      const id = await thread(agentId, read, true);
      const sent = await complete(agentId, id);
      expect(sent).not.toContain(MARK);
      expect(sent).toContain(SUMMARY_NOT_SHOWN);
      expect(compactions.run).not.toHaveBeenCalled();
      const [kept] = await db.select({ summary: conversationCompactions.summary }).from(conversationCompactions).where(eq(conversationCompactions.conversationId, id));
      expect(kept.summary).toBe(`${MARK} summary`);
    }
  });

  it('should count every drive the person is a member of, also one the key does not open', async () => {
    const wide = await agentPage(true);
    const own = { pageId: world.ownPageId, content: 'text' };
    const policies = { modelAllowlist: [ALLOWED] };
    ran.model = OTHER;
    try {
      await db.update(organizations).set({ policies: { ...policies, requireStrongSignIn: true } }).where(eq(organizations.id, world.orgId));
      for (const model of [OTHER, ALLOWED]) {
        ran.model = model;
        const id = await thread(wide, own, true);
        const sent = await complete(wide, id);
        expect(sent).not.toContain(`${MARK} summary`);
        expect(sent).toContain(SUMMARY_NOT_SHOWN);
        expect(compactions.run).not.toHaveBeenCalled();
      }
    } finally {
      await db.update(organizations).set({ policies }).where(eq(organizations.id, world.orgId));
    }
    expect(await complete(wide, await thread(wide, own, true))).toContain(`${MARK} summary`);
  });
});

describe('a side question about a chat', () => {
  const ask = async (conversationId: string): Promise<string> => {
    captured.length = 0;
    const response = await postSideQuestion(new Request('http://localhost/api/ai/btw', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${world.token}` },
      body: JSON.stringify({ conversationId, question: 'And this?' }),
    }));
    expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
    await response.text();
    return JSON.stringify(captured[0].prompt);
  };

  it('should carry the results and the plan to a model that may be shown them', async () => {
    ran.model = ALLOWED;
    const sent = await ask(await chatWithHistory());
    for (const what of [`${MARK} contents`, `${OWN} contents`, `PLAN: ${MARK} plan`]) expect(sent).toContain(what);
  });

  it('should carry neither to another model, and keep what is the person\'s own', async () => {
    const sent = await ask(await chatWithHistory());
    expect(sent).not.toContain(MARK);
    expect(sent).toContain(RESULT_NOT_SHOWN);
    expect(sent).toContain(`${OWN} contents`);
    expect(sent).toContain('PLAN: none');
  });

  it('should judge a result whole, not the part of it that is sent', async () => {
    const id = await chatWithHistory();
    const output = { listing: `${MARK} listing ${'x'.repeat(5000)}\n${world.orgPageId}` };
    await db.insert(messages).values({
      id: createId(), conversationId: id, userId: null, role: 'assistant', content: 'Listed.', createdAt: new Date(),
      toolCalls: JSON.stringify([{ toolCallId: 'long', toolName: 'bash', input: {}, state: 'output-available' }]),
      toolResults: JSON.stringify([{ toolCallId: 'long', toolName: 'bash', output, state: 'output-available' }]),
    } as typeof messages.$inferInsert);
    expect(await ask(id)).not.toContain(MARK);
  });
});

describe('the drive in view, as the model of a turn is told of it', () => {
  const run = (aiModel: string, modelKeySource: 'managed' | 'user_key' = 'managed') => ({ aiProvider: 'ollama', aiModel, runsModel: true as const, modelKeySource });
  const at = (driveId: string | null, pageId?: string) => ({
    ...(driveId && { currentDrive: { id: driveId, name: 'Drive', slug: 'drive' } }), ...(pageId && { currentPage: { id: pageId, title: 'Page', type: 'DOCUMENT', path: '/page' } }),
  }) as unknown as LocationContext;
  const none: ReadonlySet<string> = new Set();

  it('should be open when the model may be shown it, and without a drive in view', async () => {
    expect(await closedDriveInView(at(world.orgDriveId, world.orgPageId), none, run(ALLOWED))).toBeUndefined();
    expect(await closedDriveInView(at(world.ownDriveId, world.ownPageId), none, run(OTHER, 'user_key'))).toBeUndefined();
    expect(await closedDriveInView(null, new Set([world.orgDriveId]), run(OTHER))).toBeUndefined();
  });

  it('should be closed as excluded before its model rules are asked', async () => {
    ran.failPolicies = true;
    for (const model of [run(ALLOWED), run(OTHER, 'user_key'), undefined]) {
      expect(await closedDriveInView(at(world.orgDriveId), new Set([world.orgDriveId]), model)).toEqual({ kind: 'excluded' });
    }
  });

  it('should be closed for the reason that applies', async () => {
    expect(await closedDriveInView(at(world.orgDriveId), none, run(OTHER))).toEqual({ kind: 'model_not_allowed' });
    expect(await closedDriveInView(at(world.orgDriveId), none, run(ALLOWED, 'user_key'))).toEqual({ kind: 'org_on_own_key' });
    // The drive the page is in counts, whatever drive the client names with it.
    expect(await closedDriveInView(at(world.ownDriveId, world.orgPageId), none, run(OTHER))).toEqual({ kind: 'model_not_allowed' });
    expect(await closedDriveInView(at(null, world.orgPageId), none, run(OTHER))).toEqual({ kind: 'model_not_allowed' });
    ran.failPolicies = true;
    expect(await closedDriveInView(at(world.orgDriveId), none, run(ALLOWED))).toEqual({ kind: 'rules_not_checked' });
  });
});

/** An agent of the person's own drive that is a member of the organization's drive and carries its instructions. */
const agentWithContext = async (): Promise<string> => {
  const agent = await factories.createPage(world.ownDriveId, { title: 'Member', type: 'AI_CHAT', content: '', systemPrompt: 'Member prompt' });
  await db.insert(driveAgentMembers).values([
    { driveId: world.ownDriveId, agentPageId: agent.id, role: 'MEMBER', addedBy: world.userId },
    { driveId: world.orgDriveId, agentPageId: agent.id, role: 'MEMBER', includeContext: true, addedBy: world.userId },
  ]);
  return agent.id;
};

describe('tools of a run and its model', () => {
  const contextOf = (aiModel: string, modelKeySource: 'managed' | 'user_key' = 'managed') => ({
    userId: world.userId, accessActor: credentialActor(world.userId, null), timezone: 'UTC', aiProvider: 'ollama', aiModel, runsModel: true, modelKeySource,
    locationContext: {
      currentDrive: { id: world.orgDriveId, name: `${MARK} drive`, slug: `${MARK}-drive` },
      currentPage: { id: world.orgPageId, title: `${MARK} plan`, type: 'DOCUMENT', path: `/${MARK}-plan` }, breadcrumbs: [`${MARK} drive`],
    },
  }) as unknown as ToolExecutionContext;

  it('should list the drives the model may be shown, and say when some are left out', async () => {
    const list = async (...of: Parameters<typeof contextOf>) => JSON.stringify(await driveTools.list_drives.execute!({}, { toolCallId: 'c', messages: [], experimental_context: contextOf(...of) }));
    const all = await list(ALLOWED);
    expect(all).toContain(`${MARK} drive`);
    expect(all).not.toContain(SOME_DRIVES_NOT_AVAILABLE);

    const some = await list(OTHER);
    expect(some).not.toContain(MARK);
    expect(some).toContain(`${OWN} drive`);
    expect(some).toContain(SOME_DRIVES_NOT_AVAILABLE);

    const onOwnKey = await list(ALLOWED, 'user_key');
    expect(onOwnKey).not.toContain(MARK);
    expect(onOwnKey).toContain(`${OWN} drive`);
    expect(onOwnKey).toContain(ORG_DRIVES_NOT_ON_OWN_KEY);
    expect(onOwnKey).not.toContain(SOME_DRIVES_NOT_AVAILABLE);

    ran.failPolicies = true;
    const unchecked = await list(ALLOWED);
    expect(unchecked).not.toContain(MARK);
    expect(unchecked).toContain(`${OWN} drive`);
    expect(unchecked).toContain(DRIVE_RULES_NOT_CHECKED);
  });

  it('should list an agent\'s own drives by the same rules', async () => {
    const agent = await agentWithContext();
    const list = async (aiModel: string) => JSON.stringify(await driveTools.list_drives.execute!({}, {
      toolCallId: 'c', messages: [], experimental_context: { ...contextOf(aiModel), chatSource: { type: 'page', agentPageId: agent } } as unknown as ToolExecutionContext,
    }));
    expect(await list(ALLOWED)).toContain(`${MARK} drive`);
    const some = await list(OTHER);
    expect(some).not.toContain(MARK);
    expect(some).toContain(SOME_DRIVES_NOT_AVAILABLE);
    ran.failPolicies = true;
    const unchecked = await list(ALLOWED);
    expect(unchecked).not.toContain(MARK);
    expect(unchecked).toContain(`${OWN} drive`);
    expect(unchecked).toContain(DRIVE_RULES_NOT_CHECKED);
  });

  it.each([['of the person', false], ['of an agent', true]])('should list the agents in the drives %s the model may be shown, and say when some are left out', async (_label, asAgent) => {
    const agentPageId = asAgent ? await agentWithContext() : null;
    await factories.createPage(world.ownDriveId, { title: `${OWN} agent`, type: 'AI_CHAT', content: '' });
    const list = async (groupByDrive: boolean, ...of: Parameters<typeof contextOf>) => JSON.stringify(await agentCommunicationTools.multi_drive_list_agents.execute!(
      { includeSystemPrompt: false, includeTools: false, groupByDrive },
      { toolCallId: 'c', messages: [], experimental_context: { ...contextOf(...of), ...(agentPageId && { chatSource: { type: 'page', agentPageId } }) } as unknown as ToolExecutionContext },
    ));
    for (const groupByDrive of [true, false]) {
      ran.failPolicies = false;
      const all = await list(groupByDrive, ALLOWED);
      for (const what of [`${MARK} agent`, `${OWN} agent`]) expect(all).toContain(what);
      expect(all).not.toContain('"note"');
      for (const [note, of, fail] of [
        [SOME_DRIVES_NOT_AVAILABLE, [OTHER], false], [ORG_DRIVES_NOT_ON_OWN_KEY, [ALLOWED, 'user_key'], false], [DRIVE_RULES_NOT_CHECKED, [ALLOWED], true],
      ] as [string, Parameters<typeof contextOf>, boolean][]) {
        ran.failPolicies = fail;
        const some = await list(groupByDrive, ...of);
        expect(some).not.toContain(MARK);
        expect(some).toContain(`${OWN} agent`);
        expect(some).toContain(note);
      }
    }
  });

  it('should keep a drive without an organization when the rules cannot be read, also one whose organization the caller does not name', async () => {
    ran.failPolicies = true;
    const both = [{ id: world.ownDriveId }, { id: world.orgDriveId }];
    expect(await drivesForModel(both, contextOf(ALLOWED))).toEqual({ drives: [both[0]], note: DRIVE_RULES_NOT_CHECKED });
    expect(await drivesForModel([both[0]], contextOf(ALLOWED))).toEqual({ drives: [both[0]], note: null });
  });

  it('should give an agent the instructions of its other drives only for a model they are for', async () => {
    const agent = await agentWithContext();
    const consult = async (agentsModel: string) => {
      captured.length = 0;
      ran.model = agentsModel;
      await executeAskAgent({ agentPath: '/Member', agentId: agent, question: 'Hello?' }, { experimental_context: { ...contextOf(ALLOWED), locationContext: undefined } });
      expect(captured).toHaveLength(1);
      return JSON.stringify(captured[0].prompt);
    };
    const chatWith = async (agentsModel: string) => {
      ran.model = agentsModel;
      return turn(undefined, createId(), { token: world.token, imagoPageId: agent });
    };
    for (const sentTo of [consult, chatWith]) {
      const told = await sentTo(ALLOWED);
      expect(told).toContain(`DRIVE CONTEXT: ${MARK} drive`);
      expect(told).toContain(`${MARK} instructions`);
      const kept = await sentTo(OTHER);
      expect(kept).not.toContain(MARK);
      expect(kept).toContain('Member prompt');
    }
  });

  it('should not speak of a drive the person keeps their Imago agent out of', async () => {
    await db.insert(imagoDriveAccess).values({ userId: world.userId, driveId: world.orgDriveId, enabled: false });
    try {
      const context = { ...contextOf(OTHER), conversationId: await chatWithHistory(), chatSource: { type: 'page', agentPageId: world.imagoPageId } } as unknown as ToolExecutionContext;
      const sent = JSON.stringify(await driveTools.list_drives.execute!({}, { toolCallId: 'c', messages: [], experimental_context: context }));
      expect(sent).not.toContain(MARK);
      expect(sent).toContain(`${OWN} drive`);
      expect(sent).not.toContain(SOME_DRIVES_NOT_AVAILABLE);
    } finally {
      await db.delete(imagoDriveAccess).where(eq(imagoDriveAccess.userId, world.userId));
    }
  });

  it('should tell a consulted agent where the person stands when the model of that agent may be shown it', async () => {
    const agent = await factories.createPage(world.ownDriveId, { title: 'Consulted', type: 'AI_CHAT', content: '' });
    const consult = async (callersModel: string, agentsModel: string) => {
      captured.length = 0;
      integrations.asked.mockClear();
      ran.model = agentsModel;
      await executeAskAgent({ agentPath: '/Consulted', agentId: agent.id, question: 'Hello?' }, { experimental_context: contextOf(callersModel) });
      expect(captured).toHaveLength(1);
      return JSON.stringify(captured[0].prompt);
    };
    const told = await consult(OTHER, ALLOWED);
    for (const what of [`${MARK} drive`, `Current Page: ${MARK} plan`, `/${MARK}-plan`, `(${MARK} plan)`]) expect(told).toContain(what);
    expect(integrations.asked).toHaveBeenCalledWith(expect.objectContaining({ contextDriveId: world.orgDriveId }));

    const kept = await consult(ALLOWED, OTHER);
    expect(kept).toContain('You are being consulted');
    expect(kept).not.toContain(MARK);
    expect(kept).not.toContain(world.orgDriveId);
    expect(integrations.asked).toHaveBeenCalledWith(expect.objectContaining({ contextDriveId: null }));
  });

  it('should show and store the summary of a consulted agent\'s chat by what that agent reads', async () => {
    const [agent, wide] = await Promise.all([false, true].map((userScopedAccess) =>
      factories.createPage(world.ownDriveId, { title: 'Consulted before', type: 'AI_CHAT', content: '', userScopedAccess })));
    const consult = async (agentId: string, agentsModel: string, readPageId: string) => {
      const id = createId();
      await db.insert(conversations).values({ id, type: 'page', contextId: agentId, userId: world.userId, isActive: true });
      const at = Date.now() - 60_000;
      const read = createId();
      await db.insert(messages).values([
        { id: createId(), conversationId: id, userId: world.userId, role: 'user', content: 'Read it.', createdAt: new Date(at) },
        {
          id: read, conversationId: id, userId: null, role: 'assistant', content: 'Read it.', createdAt: new Date(at + 1000),
          toolCalls: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', input: { pageId: readPageId }, state: 'output-available' }]),
          toolResults: JSON.stringify([{ toolCallId: 'c', toolName: 'read_page', output: { content: 'text' }, state: 'output-available' }]),
        },
        ...Array.from({ length: 12 }, (_, i) => ({
          id: createId(), conversationId: id, userId: i % 2 ? null : world.userId, role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(16_000), createdAt: new Date(at + 2000 + i * 1000),
        })),
      ] as (typeof messages.$inferInsert)[]);
      await db.insert(conversationCompactions).values({
        conversationId: id, source: 'page', pageId: agentId, summary: `${MARK} summary`, summaryTokens: 10,
        compactedUpToMessageId: read, compactedUpToCreatedAt: new Date(at + 1000), summaryVersion: 1, lastCompactedAt: new Date(at0),
      });
      captured.length = 0;
      compactions.run.mockClear();
      ran.model = agentsModel;
      const answer = await executeAskAgent({ agentPath: '/Consulted', agentId, question: 'Hello?', conversationId: id }, { experimental_context: contextOf(ALLOWED) });
      expect(answer.success, JSON.stringify(answer)).toBe(true);
      return JSON.stringify(captured[0].prompt);
    };

    // An organization that has nothing to do with this chat has no say in it, whatever its list.
    for (const [agentId, model, readPageId] of [[agent.id, ALLOWED, world.orgPageId], [agent.id, OTHER, world.ownPageId], [wide.id, ALLOWED, world.ownPageId]]) {
      expect(await consult(agentId, model, readPageId)).toContain(`${MARK} summary`);
      expect(compactions.run).toHaveBeenCalledTimes(1);
      expect(compactions.run.mock.calls[0][0]).toMatchObject({ turnModelOnly: true });
    }

    // A page of the organization in the condensed part; an agent, or the person's Imago, that reads all their drives.
    for (const [agentId, readPageId] of [[agent.id, world.orgPageId], [wide.id, world.ownPageId], [world.imagoPageId, world.ownPageId]]) {
      const kept = await consult(agentId, OTHER, readPageId);
      expect(kept).not.toContain(MARK);
      expect(kept).toContain(SUMMARY_NOT_SHOWN);
      expect(compactions.run).not.toHaveBeenCalled();
    }
  });
});
