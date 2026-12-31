// @vitest-environment node
/**
 * A CALL IN A CHAT WITH AN AGENT RUNS AS THAT AGENT AND LEAVES ITS WORDS IN THE CHAT (IMX-3.71), whether it was
 * opened in the app or created through the API; and only someone who may write there can start one.
 *
 * Real: the session, Postgres, the call route, the handshake and its signed handoff, the realtime server's attach
 * handler, meter and call runtime, the signed bridge back, and the message list a reload reads. Replaced: OpenAI, and
 * the socket to it.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { createId } from '@paralleldrive/cuid2';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { driveAgentMembers, driveMembers, pagePermissions } from '@pagespace/db/schema/members';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { storeImagoDriveChoice } from '@pagespace/lib/agents/imago-reach';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { FULL_SKILL_ACCESS } from '@pagespace/lib/commands/skill-access';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { VOICE_BRIDGE_ROUTES, VOICE_CALLBACK_ROUTES, type RealtimeAttachPayload } from '@pagespace/lib/realtime/voice-bridge-contract';
import { ensureTestDb } from '@/test/ensure-test-db';
import { buildPageSpaceTools } from '@/lib/ai/core/ai-tools';
import { selectAssistantTools } from '@/lib/ai/chat-pipeline/assistant-surface';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import { voiceToolDispatchDeps } from '@/lib/ai/realtime/voice-runtime-deps';
import { pageReadTools } from '@/lib/ai/tools/page-read-tools';
import { filterToolsForSandboxEnablement } from '@/lib/ai/core/tool-filtering';
import { CLIENT_SECRETS_URL, REALTIME_CALLS_URL } from '@/lib/ai/realtime/session';
// The realtime server's own side of a call: the app has no other tie to it.
import { handleRealtimeAttachRequest } from '../../../../../../realtime/src/voice/attach-handler';
import { startCallMeter } from '../../../../../../realtime/src/voice/call-metering';
import { RealtimeCallRegistry } from '../../../../../../realtime/src/voice/realtime-call-registry';
import { createVoiceBridgeClient } from '../../../../../../realtime/src/voice/voice-bridge-client';
import { startVoiceCallRuntime, type VoiceCallRuntime } from '../../../../../../realtime/src/voice/voice-call-runtime';
import { GET as getMessages } from '../../ai/page-agents/[agentId]/conversations/[conversationId]/messages/route';
import { POST as postBridge } from '../../internal/voice/bridge/route';
import { POST as postCall } from '../realtime/call/route';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REALTIME_URL = 'http://realtime.test';
const WEB_URL = 'http://web.test';
/** The agent's own list: one tool that reads, one that writes, the two the composer decides, and one of the sandbox. */
const SAVED_TOOLS = ['read_page', 'create_page', 'web_search', 'generate_image', 'bash'];

type Person = { id: string; token: string; sessionId: string };
let owner: Person;
let reader: Person;
let editor: Person;
let driveId: string;
let agentId: string;
let homeId: string;
let imagoId: string;

const person = async (name: string): Promise<Person> => {
  const { id } = await factories.createUser({ name, subscriptionTier: 'pro' });
  await db.insert(wallets).values({ userId: id, monthlyRemainingCents: 100_000, monthlyAllowanceCents: 100_000, monthlyPeriodStart: new Date(), monthlyPeriodEnd: new Date(Date.now() + 86_400_000) });
  const token = await sessionService.createSession({ userId: id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  return { id, token, sessionId: (await sessionService.validateSession(token))!.sessionId };
};

beforeAll(async () => {
  await ensureTestDb();
  vi.stubEnv('OPENAI_DEFAULT_API_KEY', 'sk-test');
  vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME_URL);
  owner = await person('Owner');
  reader = await person('Reader');
  editor = await person('Editor');
  driveId = (await factories.createDrive(owner.id)).id;
  agentId = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Release bot', enabledTools: SAVED_TOOLS, sandboxEnabled: false })).id;
  homeId = (await factories.createDrive(owner.id, { kind: 'HOME', name: 'Home', slug: 'home' })).id;
  imagoId = (await provisionImagoAgents(owner.id)).agents.imago;
  await db.insert(driveMembers).values({ driveId, userId: reader.id, role: 'MEMBER', source: 'invite', acceptedAt: new Date() });
  await db.insert(pagePermissions).values({ pageId: agentId, userId: reader.id, canView: true, canEdit: false, canShare: false, canDelete: false });
});

type Call = { emit: (event: object) => void; answers: Record<string, unknown>[]; hangUp: () => Promise<void>; attached: RealtimeAttachPayload };
let calls: Call[] = [];
let asked: string[] = [];

beforeEach(() => {
  calls = [];
  asked = [];
  const actual = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${WEB_URL}${VOICE_CALLBACK_ROUTES.bridge}`) return postBridge(new Request(url, init));
    if (url === `${REALTIME_URL}${VOICE_BRIDGE_ROUTES.attach}`) {
      const attached = JSON.parse(String(init?.body)) as RealtimeAttachPayload;
      const answer = await handleRealtimeAttachRequest({
        registry: new RealtimeCallRegistry(),
        startMeter: startCallMeter,
        attach: async ({ callId, userId, conversationId }) => {
          const heard = new Set<(event: unknown) => void>();
          const answers: Record<string, unknown>[] = [];
          const session = {
            callId, userId, conversationId, ended: false, send: (event: Record<string, unknown>) => { answers.push(event); }, end: () => {},
            subscribe: (listener: (event: unknown) => void) => { heard.add(listener); return () => heard.delete(listener); },
          };
          calls.push({ emit: (event) => heard.forEach((listener) => listener(event)), hangUp: async () => {}, attached, answers });
          return session;
        },
        startRuntime: (options) => {
          const runtime: VoiceCallRuntime = startVoiceCallRuntime({ ...options, hangUp: async () => true });
          calls[calls.length - 1].hangUp = () => runtime.stop('call_ended');
          return runtime;
        },
        bridge: createVoiceBridgeClient({ webUrl: WEB_URL }),
      }, String(init?.body));
      return Response.json(answer.body, { status: answer.status });
    }
    if (!url.startsWith('https://api.openai.com/')) return actual(input, init);
    asked.push(url);
    if (url === CLIENT_SECRETS_URL) return Response.json({ value: 'ek_test' });
    if (url === REALTIME_CALLS_URL) return new Response('v=0 answer', { status: 201, headers: { Location: '/v1/realtime/calls/rtc_call' } });
    throw new Error(`unexpected provider call: ${url}`);
  });
});

afterEach(async () => {
  await Promise.all(calls.map((call) => call.hangUp()));
  vi.unstubAllGlobals();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  const everyone = [owner.id, reader.id, editor.id];
  await db.delete(conversations).where(inArray(conversations.userId, everyone));
  await db.delete(creditHolds).where(inArray(creditHolds.userId, everyone));
  await db.delete(creditLedger).where(inArray(creditLedger.userId, everyone));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, everyone));
  await db.delete(wallets).where(inArray(wallets.userId, everyone));
  await deleteDrives(inArray(drives.id, [driveId, homeId]));
  await db.delete(users).where(inArray(users.id, everyone));
});

type Kind = 'client' | 'page';
const KINDS: Kind[] = ['client', 'page'];
const chat = async (kind: Kind, who: Person = owner, over: Partial<typeof conversations.$inferInsert> = {}): Promise<string> =>
  (await db.insert(conversations).values({
    userId: who.id, type: kind, contextId: kind === 'client' ? driveId : agentId, agentPageId: kind === 'client' ? agentId : null, updatedAt: new Date(), ...over,
  }).returning())[0].id;

const headers = (who: Person) => ({
  'content-type': 'application/json', cookie: `session=${who.token}`, origin: 'http://localhost', 'x-csrf-token': generateCSRFToken(who.sessionId),
});
const start = (who: Person, conversationId: string, more: object = {}) => postCall(new Request('http://localhost/api/voice/realtime/call', {
  method: 'POST', headers: headers(who), body: JSON.stringify({ sdp: 'v=0 offer', conversationId, ...more }),
}));

/** What the chat shows after a reload: who said it, and the words. */
async function reloaded(conversationId: string): Promise<{ role: string; text: string; status?: string }[]> {
  const response = await getMessages(new Request(`http://localhost/api/ai/page-agents/${agentId}/conversations/${conversationId}/messages`, { headers: headers(owner) }), {
    params: Promise.resolve({ agentId, conversationId }),
  });
  expect(response.status).toBe(200);
  const { messages: shown } = await response.json() as { messages: { role: string; status?: string; parts: { type: string; text?: string }[] }[] };
  return shown.map(({ role, status, parts }) => ({ role, status, text: parts.map((part) => part.text ?? '').join('') }));
}

const heard = (transcript: string, item_id = 'item-1') => ({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript, usage: { type: 'duration', seconds: 60 } });
const spoke = (transcript: string) => ({ type: 'response.output_audio_transcript.done', item_id: 'item-2', transcript });
const speaking = (delta: string) => ({ type: 'response.output_audio_transcript.delta', item_id: 'item-3', delta });
const holdsAndCharges = async (who: Person) => [
  ...(await db.select({ id: creditHolds.id }).from(creditHolds).where(eq(creditHolds.userId, who.id))),
  ...(await db.select({ id: creditLedger.id }).from(creditLedger).where(and(eq(creditLedger.userId, who.id), eq(creditLedger.entryType, 'usage')))),
];

describe.each(KINDS)('a call in a %s chat', (kind) => {
  it('should leave what each side said in that chat, as its agent’s words, and in no other', async () => {
    const conversationId = await chat(kind);
    const other = await chat(kind);
    expect((await start(owner, conversationId)).status).toBe(200);
    calls[0].emit(heard('Where are my notes?'));
    await vi.waitFor(async () => expect(await reloaded(conversationId)).toHaveLength(1), { timeout: 10_000 });
    calls[0].emit(spoke('In your Inbox.'));
    await vi.waitFor(async () => expect(await reloaded(conversationId)).toHaveLength(2), { timeout: 10_000 });
    await calls[0].hangUp();

    expect(await reloaded(conversationId)).toEqual([{ role: 'user', status: 'complete', text: 'Where are my notes?' }, { role: 'assistant', status: 'complete', text: 'In your Inbox.' }]);
    expect(await reloaded(other)).toEqual([]);
    const authors = await db.select({ role: messages.role, userId: messages.userId, agent: messages.sourceAgentId }).from(messages).where(eq(messages.conversationId, conversationId));
    expect(authors).toEqual(expect.arrayContaining([{ role: 'user', userId: owner.id, agent: null }, { role: 'assistant', userId: null, agent: agentId }]));
  });

  it('should keep what was said so far, once and marked as a stopped reply is, when it ends in the middle of a sentence', async () => {
    const conversationId = await chat(kind);
    await start(owner, conversationId);
    calls[0].emit(heard('Read me the plan.'));
    await vi.waitFor(async () => expect(await reloaded(conversationId)).toHaveLength(1), { timeout: 10_000 });
    calls[0].emit(speaking('First we '));
    calls[0].emit(speaking('ship the'));
    await calls[0].hangUp();
    calls[0].emit({ ...spoke('First we ship the fix.'), item_id: 'item-3' });
    await calls[0].hangUp();
    expect(await reloaded(conversationId)).toEqual([
      { role: 'user', status: 'complete', text: 'Read me the plan.' }, { role: 'assistant', status: 'interrupted', text: 'First we ship the' },
    ]);
  });

  it('should save a sentence once when it finishes as the call ends', async () => {
    const conversationId = await chat(kind);
    await start(owner, conversationId);
    calls[0].emit(speaking('All '));
    calls[0].emit({ ...spoke('All done.'), item_id: 'item-3' });
    await calls[0].hangUp();
    await vi.waitFor(async () => expect(await reloaded(conversationId)).toEqual([{ role: 'assistant', status: 'complete', text: 'All done.' }]), { timeout: 10_000 });
  });

  it('should need the permission a typed message needs, and otherwise ask nothing of the provider and charge nothing', async () => {
    const conversationId = await chat(kind, reader);
    const response = await start(reader, conversationId);
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403, body: { code: 'no_edit_permission', message: 'You do not have permission to send messages in this AI chat' } });
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(await holdsAndCharges(reader)).toEqual([]);
  });

  it.each([
    ['its agent was deleted', async (agent: string) => { await db.delete(pages).where(eq(pages.id, agent)); }],
    ['their access was removed', async () => { await db.delete(driveMembers).where(and(eq(driveMembers.driveId, driveId), eq(driveMembers.userId, editor.id))); }],
  ])('should not start when, after the chat was opened, %s', async (label, change) => {
    await db.insert(driveMembers).values({ driveId, userId: editor.id, role: 'ADMIN', source: 'invite', acceptedAt: new Date() }).onConflictDoNothing();
    const agent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Short-lived' })).id;
    const conversationId = await chat(kind, editor, kind === 'client' ? { agentPageId: agent } : { contextId: agent });
    await change(agent);
    // Deleting an agent also takes it off its API chats, so there is no page left to be refused.
    const code = kind === 'client' && label === 'its agent was deleted' ? 'voice_agent_unavailable' : 'no_view_permission';
    const response = await start(editor, conversationId);
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403, body: { code } });
    expect(asked).toEqual([]);
    expect(await holdsAndCharges(editor)).toEqual([]);
  });

  it('should give an editor with the default switches the tools it always had, apart from those a switch now decides', async () => {
    const all = Object.keys(filterToolsForSandboxEnablement(buildPageSpaceTools(), false));
    const agent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'No list', enabledTools: null, sandboxEnabled: false })).id;
    await start(owner, await chat(kind, owner, kind === 'client' ? { agentPageId: agent } : { contextId: agent }));
    const now = new Set(calls[0].attached.assistant!.enabledTools);
    expect(all.filter((name) => !now.has(name)).sort()).toEqual([
      'generate_image',
      // These answered every call that they were unavailable: they need the screen a message was sent from.
      ...['open_page_in_tab', 'open_page_pane', 'show_page', 'list_panes', 'arrange_panes', 'move_pane', 'resize_pane', 'close_pane'],
      // And these, that no account is set up on this deployment.
      ...['http_request', 'list_accounts', 'ssh_exec'],
    ].sort());
    expect([...now].filter((name) => !all.includes(name))).toEqual([]);
  });

  it.each([['on', true, false], ['off', false, true]] as const)('should run only the tools it was given, asked for by name or through execute_tool, with read-only %s', async (_label, isReadOnly, isReached) => {
    // An agent acts with its own access to the drive, in typing too.
    const agent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Editor bot', enabledTools: null, sandboxEnabled: false })).id;
    await db.insert(driveAgentMembers).values({ driveId, agentPageId: agent, role: 'ADMIN', addedBy: owner.id });
    await start(owner, await chat(kind, owner, kind === 'client' ? { agentPageId: agent } : { contextId: agent }), { isReadOnly });
    await db.update(drives).set({ name: 'Before' }).where(eq(drives.id, driveId));
    // A tool that is not one of the core ones is only ever reached through execute_tool.
    const ask = (name: string, args: object) => ({ type: 'function_call', call_id: name, name, arguments: JSON.stringify(args) });
    calls[0].emit({ type: 'response.done', response: { output: [
      ask('rename_drive', { driveId, currentName: 'x', name: 'By name' }), ask('execute_tool', { tool_name: 'rename_drive', parameters: { driveId, currentName: 'x', name: 'Through' } }),
    ] } });
    await vi.waitFor(() => expect(calls[0].answers.filter(({ item }) => (item as { type?: string } | undefined)?.type === 'function_call_output')).toHaveLength(2), { timeout: 10_000 });
    const [drive] = await db.select({ name: drives.name }).from(drives).where(eq(drives.id, driveId));
    expect(drive.name === 'Through', JSON.stringify(calls[0].answers).slice(0, 900)).toBe(isReached);
    expect(drive.name).not.toBe('By name');
  });

  it('should not start once the chat was deleted', async () => {
    const response = await start(owner, await chat(kind, owner, { isActive: false }));
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 404, body: { code: 'voice_conversation_deleted' } });
    expect(asked).toEqual([]);
  });

  it.each([
    ['no switch on', {}, ['read_page', 'create_page', 'web_search']],
    ['read-only on', { isReadOnly: true }, ['read_page', 'web_search']],
    ['Imago’s web search off', { webSearchEnabled: false }, ['read_page', 'create_page', 'web_search']],
    ['image generation on, for someone who is not an administrator', { imageGenEnabled: true }, ['read_page', 'create_page', 'web_search']],
  ])('should run as the agent, with the tools a message typed there has, with %s', async (_label, switches, tools) => {
    await start(owner, await chat(kind), switches);
    const { assistant } = calls[0].attached;
    expect(assistant).toMatchObject({ agentPageId: agentId, agentTitle: 'Release bot' });
    expect([...assistant!.enabledTools!].sort()).toEqual([...tools].sort());
  });
});

describe('writing down what the person says', () => {
  const asksFor = (call: Call) => call.answers.find((sent) => sent.type === 'session.update') as { event_id: string };
  const refuse = (call: Call) => call.emit({ type: 'error', error: { event_id: asksFor(call).event_id, code: 'invalid_model' } });
  const spokeLast = (item_id: string) => ({ type: 'input_audio_buffer.committed', item_id });
  const sources = (conversationId: string) => db.select({ source: messages.source, content: messages.content }).from(messages).where(eq(messages.conversationId, conversationId)).orderBy(messages.createdAt);

  it('should show both sides as they were spoken after a reload, and charge the audio to the call’s wallet beside the replies', async () => {
    const conversationId = await chat('page');
    await start(owner, conversationId);
    calls[0].emit({ type: 'session.updated' });
    calls[0].emit(spokeLast('item-1'));
    calls[0].emit(spoke('In your Inbox.'));
    calls[0].emit({ type: 'response.done', response: { output: [], usage: { input_tokens: 100, output_tokens: 100, output_token_details: { audio_tokens: 100 }, input_token_details: { audio_tokens: 100 } } } });
    calls[0].emit(heard('Where are my notes?'));
    calls[0].emit(heard('Where are my notes?'));
    await calls[0].hangUp();

    expect((await reloaded(conversationId)).map(({ role, text }) => [role, text])).toEqual([['user', 'Where are my notes?'], ['assistant', 'In your Inbox.']]);
    const charged = await db.select({ id: aiUsageLogs.id, model: aiUsageLogs.model, cost: aiUsageLogs.cost, walletId: aiUsageLogs.walletId, source: aiUsageLogs.source })
      .from(aiUsageLogs).where(eq(aiUsageLogs.conversationId, conversationId));
    const [wallet] = await db.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, owner.id));
    expect(charged.map(({ model, source, walletId }) => ({ model, source, walletId })).sort((a, b) => a.model.localeCompare(b.model))).toEqual([
      { model: 'gpt-realtime-2.1', source: 'voice', walletId: wallet.id }, { model: 'gpt-transcribe', source: 'voice', walletId: wallet.id },
    ]);
    expect(charged.find(({ model }) => model === 'gpt-transcribe')!.cost).toBeCloseTo(0.0045, 6);
    const paid = await db.select({ id: creditLedger.id }).from(creditLedger).where(and(inArray(creditLedger.aiUsageLogId, charged.map(({ id }) => id)), eq(creditLedger.entryType, 'usage')));
    expect(paid).toHaveLength(2);
  });

  it('given it is refused, should leave the call as it is and say so once in the chat, not for every call', async () => {
    const conversationId = await chat('page');
    for (const reply of ['Hello.', 'Hello again.']) {
      await start(owner, conversationId);
      const call = calls[calls.length - 1];
      refuse(call);
      call.emit(spokeLast('item-1'));
      call.emit(spoke(reply));
      await call.hangUp();
    }
    expect(await sources(conversationId)).toEqual([
      { source: 'voice_unheard', content: '' }, { source: 'voice', content: 'Hello.' }, { source: 'voice', content: 'Hello again.' },
    ]);
  });

  it('given a failure in two calls, should say so once in each, and never give the line to the next call’s model', async () => {
    const conversationId = await chat('page');
    for (let round = 0; round < 2; round += 1) {
      await start(owner, conversationId);
      const call = calls[calls.length - 1];
      call.emit({ type: 'session.updated' });
      for (const item_id of ['item-1', 'item-4']) {
        call.emit(spokeLast(item_id));
        call.emit({ type: 'conversation.item.input_audio_transcription.failed', item_id, error: { code: 'x' } });
      }
      await call.hangUp();
    }
    expect((await sources(conversationId)).map(({ source }) => source)).toEqual(['voice_unheard', 'voice_unheard']);
    // Nor does a model that reads the chat with a tool get an empty reply in its place.
    const read = await pageReadTools.read_conversation.execute!(
      { title: 'Chat', pageId: agentId, conversationId }, { toolCallId: 'read', messages: [], experimental_context: { userId: owner.id, accessActor: credentialActor(owner.id, null) } });
    expect(read).toMatchObject({ success: false, error: expect.stringContaining('no messages') });
    expect(calls[1].attached.seed).toEqual([]);
  });
});

describe('a call with the person’s own Imago', () => {
  it.each([
    ['no switch on', {}, {}],
    ['read-only on and web search off', { isReadOnly: true, webSearchEnabled: false }, { readOnly: true, webSearch: false }],
  ])('should have the PageSpace tools a message typed to it has, whatever its page lists, with %s', async (_label, sent, switches) => {
    const actor = credentialActor(owner.id, null);
    const conversationId = await chat('page', owner, { contextId: imagoId });
    const typed = await selectAssistantTools({
      actor, readOnly: false, webSearch: true, imageGen: false, ...switches, isAdmin: false, driveScoped: false, imagoPageId: imagoId, commandDriveId: null, presentationHost: null,
      sandboxTierEligible: await resolveSandboxToolEligibilityForConversation(conversationId, { imagoHomeDriveId: homeId }, actor),
    });
    expect((await start(owner, conversationId, sent)).status).toBe(200);
    const names = Object.keys(typed.allTools).sort();
    expect([...calls[0].attached.assistant!.enabledTools!].sort()).toEqual(names);
    expect(names).toContain('list_agents');

    // The same person's tools during the call, and nobody else's.
    const { assistant } = calls[0].attached;
    expect(await voiceToolDispatchDeps(assistant, owner.id)).toMatchObject({ isOwnerImago: true, skillAccess: { settings: FULL_SKILL_ACCESS } });
    expect(await voiceToolDispatchDeps(assistant, editor.id)).not.toHaveProperty('isOwnerImago');
    await storeImagoDriveChoice(db, owner.id, driveId, false);
    expect((await voiceToolDispatchDeps(assistant, owner.id)).excludedDriveIds).toEqual(new Set([driveId]));
    await storeImagoDriveChoice(db, owner.id, driveId, true);
  });
});

describe('a call in a new chat with an agent, before the chat has a row', () => {
  it('should run as the agent, under the switches, and keep its words in that chat', async () => {
    const conversationId = createId();
    expect((await start(owner, conversationId, { agentPageId: agentId, isReadOnly: true })).status).toBe(200);
    expect(calls[0].attached.assistant).toMatchObject({ agentPageId: agentId, enabledTools: ['read_page', 'web_search'] });
    calls[0].emit(spoke('Hello.'));
    await vi.waitFor(async () => expect(await reloaded(conversationId)).toEqual([{ role: 'assistant', status: 'complete', text: 'Hello.' }]), { timeout: 10_000 });
    expect(await db.select({ type: conversations.type, contextId: conversations.contextId, userId: conversations.userId }).from(conversations).where(eq(conversations.id, conversationId)))
      .toEqual([{ type: 'page', contextId: agentId, userId: owner.id }]);
  });

  it('should be refused, and leave no chat, for someone who may only read the agent', async () => {
    const conversationId = createId();
    expect((await start(reader, conversationId, { agentPageId: agentId })).status).toBe(403);
    expect(await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId))).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe('a call in a chat created through the API', () => {
  it.each([
    ['someone else’s', async () => chat('client', owner), () => reader, 'voice_conversation_forbidden'],
  ] as const)('should be refused in %s', async (_label, make, who, code) => {
    const response = await start(who(), await make());
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 403, body: { code } });
    expect(asked).toEqual([]);
  });
});
