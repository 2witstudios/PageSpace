// @vitest-environment node
/**
 * A VOICE CALL AND READ-ALOUD SPEND WHAT THE COMPOSER SHOWS in a chat created through the API, as a message typed on
 * its agent's page does, and an ordinary page chat is charged as before (IMX-3.71).
 *
 * Each case reads the source the composer shows, then compares the wallet the real gate reserves and every wallet
 * finally charged. No provider is called: `fetch` answers for OpenAI.
 *
 * Real: the session, Postgres, both routes, the handshake and its signed handoff, the realtime server's attach handler
 * and call meter, the gate, settlement. Replaced: OpenAI, and the socket to it.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { driveMembers } from '@pagespace/db/schema/members';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { organizations, orgMembers, orgSubscriptions } from '@pagespace/db/schema/organizations';
import { wallets } from '@pagespace/db/schema/wallets';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { VOICE_BRIDGE_ROUTES } from '@pagespace/lib/realtime/voice-bridge-contract';
import { getConversationSpend } from '@pagespace/lib/services/drive-wallet-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { CLIENT_SECRETS_URL, REALTIME_CALLS_URL } from '@/lib/ai/realtime/session';
// The realtime server's own admission and meter: the app has no other tie to it.
import { handleRealtimeAttachRequest } from '../../../../../../realtime/src/voice/attach-handler';
import type { CallMeter } from '../../../../../../realtime/src/voice/call-metering';
import { startCallMeter } from '../../../../../../realtime/src/voice/call-metering';
import { RealtimeCallRegistry } from '../../../../../../realtime/src/voice/realtime-call-registry';
import { POST as postCall } from '../realtime/call/route';
import { POST as postReadAloud } from '../synthesize/route';
import { readSpendFallbackHeaders } from '@pagespace/lib/billing/spend-fallback';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ALLOWANCE = 100_000;
const REALTIME_URL = 'http://realtime.test';

let owner: { id: string; token: string; sessionId: string; walletId: string };
let lead: string;
let orgId: string;
let poolId: string;
/** The organization's drive: the owner can pay there from its wallet, their seat or their own credits. */
let driveId: string;
let agentId: string;
let driveWalletId: string;
/** A drive of someone else's the owner joined. */
let friendDriveId: string;
let friendAgentId: string;
let friendWalletId: string;
let leadWalletId: string;

beforeAll(async () => {
  await ensureTestDb();
  vi.stubEnv('OPENAI_DEFAULT_API_KEY', 'sk-test');
  vi.stubEnv('INTERNAL_REALTIME_URL', REALTIME_URL);
  const user = await factories.createUser({ name: 'Owner', subscriptionTier: 'pro' });
  const [wallet] = await db.insert(wallets).values({
    userId: user.id, monthlyRemainingCents: ALLOWANCE, monthlyAllowanceCents: ALLOWANCE,
    monthlyPeriodStart: new Date(), monthlyPeriodEnd: new Date(Date.now() + 86_400_000),
  }).returning();
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  owner = { id: user.id, token, sessionId: (await sessionService.validateSession(token))!.sessionId, walletId: wallet.id };
  lead = (await factories.createUser({ name: 'Lead', subscriptionTier: 'pro' })).id;
  orgId = (await db.insert(organizations).values({ name: 'Northwind', slug: `northwind-${createId()}`, ownerId: lead }).returning())[0].id;
  await factories.createOrgSubscription(orgId);
  await db.insert(orgMembers).values([{ orgId, userId: lead, role: 'OWNER' }, { orgId, userId: owner.id, role: 'MEMBER' }]);
  driveId = (await factories.createDrive(lead, { orgId, orgVisibility: 'OPEN' })).id;
  await factories.createDriveMember(driveId, owner.id, { source: 'org', role: 'ADMIN' });
  agentId = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Agent' })).id;
  poolId = (await db.insert(wallets).values({ ownerType: 'org', orgId, monthlyRemainingCents: 900_000 }).returning())[0].id;
  driveWalletId = (await db.insert(wallets).values({
    ownerType: 'org', orgId, subjectType: 'drive', subjectId: driveId, parentWalletId: poolId,
    monthlyAllowanceCents: ALLOWANCE, monthlyPeriodStart: new Date(Date.now() - 86_400_000),
  }).returning())[0].id;
  friendDriveId = (await factories.createDrive(lead)).id;
  friendAgentId = (await factories.createPage(friendDriveId, { type: 'AI_CHAT', title: 'Agent' })).id;
  leadWalletId = (await db.insert(wallets).values({ userId: lead, monthlyRemainingCents: ALLOWANCE }).returning())[0].id;
  friendWalletId = (await db.insert(wallets).values({
    userId: lead, subjectType: 'drive', subjectId: friendDriveId, parentWalletId: leadWalletId, monthlyAllowanceCents: ALLOWANCE,
  }).returning())[0].id;
});

let meters: CallMeter[] = [];
let asked: string[] = [];
/** Why the meter itself ended a call. */
let limits: string[] = [];

beforeEach(async () => {
  meters = [];
  asked = [];
  limits = [];
  // A seat is small: what one case spent from it must not refuse the next.
  await db.delete(creditLedger).where(eq(creditLedger.userId, owner.id));
  await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, owner.id));
  await db.update(wallets).set({ spentCents: 0, status: 'active' }).where(eq(wallets.id, driveWalletId));
  await db.update(wallets).set({ spentCents: 0, status: 'active', fallbackRule: null }).where(eq(wallets.id, friendWalletId));
  await db.insert(driveMembers).values({ driveId: friendDriveId, userId: owner.id, role: 'ADMIN', source: 'invite', acceptedAt: new Date() }).onConflictDoNothing();
  const actual = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${REALTIME_URL}${VOICE_BRIDGE_ROUTES.attach}`) {
      const answer = await handleRealtimeAttachRequest({
        registry: new RealtimeCallRegistry(),
        startMeter: (options) => startCallMeter({ ...options, onLimit: (reason, message) => { limits.push(reason); options.onLimit(reason, message); } }),
        attach: async ({ callId, userId, conversationId }) => ({ callId, userId, conversationId, subscribe: () => () => {}, send: () => {}, end: () => {}, ended: false }),
        startRuntime: ({ meter }) => { meters.push(meter); return { stop: async (reason) => meter.stop(reason) }; },
        bridge: { send: async () => ({ ok: false, error: 'not used' }) },
      }, String(init?.body));
      return Response.json(answer.body, { status: answer.status });
    }
    if (!url.startsWith('https://api.openai.com/')) return actual(input, init);
    asked.push(url);
    if (url === CLIENT_SECRETS_URL) return Response.json({ value: 'ek_test' });
    if (url === REALTIME_CALLS_URL) return new Response('v=0 answer', { status: 201, headers: { Location: '/v1/realtime/calls/rtc_call' } });
    return new Response(new Uint8Array([1, 2, 3]));
  });
});

afterEach(async () => {
  await Promise.all(meters.map((meter) => meter.stop('call_ended')));
  vi.unstubAllGlobals();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  const everyone = [owner.id, lead];
  await db.delete(conversations).where(inArray(conversations.userId, everyone));
  await db.delete(creditHolds).where(inArray(creditHolds.userId, everyone));
  await db.delete(creditLedger).where(inArray(creditLedger.userId, everyone));
  await db.delete(aiUsageLogs).where(inArray(aiUsageLogs.userId, everyone));
  await db.delete(wallets).where(inArray(wallets.id, [driveWalletId, friendWalletId]));
  await db.delete(wallets).where(inArray(wallets.id, [poolId, leadWalletId]));
  await db.delete(wallets).where(inArray(wallets.userId, everyone));
  await deleteDrives(inArray(drives.id, [driveId, friendDriveId]));
  await db.delete(orgSubscriptions).where(eq(orgSubscriptions.orgId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(inArray(users.id, everyone));
});

type Kind = 'client' | 'page';
async function chat(chosenWalletId: string | null = null, { kind = 'client', agent = agentId, createdFor = ownPlace(agent) }: { kind?: Kind; agent?: string | null; createdFor?: string | null } = {}): Promise<string> {
  const [row] = await db.insert(conversations).values({
    userId: owner.id, type: kind, contextId: kind === 'client' ? createdFor : agent, agentPageId: kind === 'client' ? agent : null, chosenWalletId, updatedAt: new Date(),
  }).returning();
  return row.id;
}
const ownPlace = (agent: string | null) => (agent === friendAgentId ? friendDriveId : driveId);

const request = (path: string, body: object) => new Request(`http://localhost${path}`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json', cookie: `session=${owner.token}`, origin: 'http://localhost',
    'x-csrf-token': generateCSRFToken(owner.sessionId),
  },
  body: JSON.stringify(body),
});

const holds = async () => (await db.select({ walletId: creditHolds.walletId }).from(creditHolds).where(eq(creditHolds.userId, owner.id))).map((row) => row.walletId);
const usage = () => db.select({ id: creditLedger.id, walletId: creditLedger.walletId }).from(creditLedger)
  .where(and(eq(creditLedger.userId, owner.id), eq(creditLedger.entryType, 'usage')));

/** What the composer shows this chat would spend. */
async function shown(conversationId: string): Promise<string | null> {
  const read = await getConversationSpend(credentialActor(owner.id, null), conversationId);
  return 'resolved' in read && read.resolved.kind === 'spend' ? read.resolved.walletId : null;
}

type Voice = 'a call' | 'read-aloud';
const VOICE: Voice[] = ['a call', 'read-aloud'];
/** A little speech each way: enough to cost something in every window of a call, and within a seat for all of them. */
const SPOKEN = { input_tokens: 2_000, output_tokens: 2_000, input_token_details: { audio_tokens: 2_000 }, output_token_details: { audio_tokens: 2_000 } };

/** Start it, let it run and end it; `during` happens in the middle of a call. `claims` is whatever else a client says. */
async function speak(voice: Voice, conversationId: string, { claims = {}, during, windows = 3 }: { claims?: object; during?: () => Promise<unknown>; windows?: number } = {}) {
  const before = new Set((await usage()).map((row) => row.id));
  const response = voice === 'a call'
    ? await postCall(request('/api/voice/realtime/call', { sdp: 'v=0 offer', conversationId, ...claims }))
    : await postReadAloud(request('/api/voice/synthesize', { text: 'Read this. '.repeat(200), model: 'tts-1-hd', conversationId, ...claims }));
  const body = response.ok && voice === 'read-aloud' ? null : await response.json();
  const reserved = voice === 'a call' ? await holds() : null;
  if (response.ok && voice === 'a call') {
    const [meter] = meters;
    meter.record(SPOKEN);
    await meter.settle();
    await during?.();
    meter.record(SPOKEN);
    await meter.settle();
    meter.record(SPOKEN);
    await meter.stop('call_ended');
  }
  const charged = async () => (await usage()).filter((row) => !before.has(row.id)).map((row) => row.walletId);
  await vi.waitFor(async () => {
    expect(await holds()).toEqual([]);
    if (response.ok) expect((await charged()).length).toBe(voice === 'a call' ? windows : 1);
  }, { timeout: 20_000 });
  return { status: response.status, body, told: readSpendFallbackHeaders(response.headers), reserved, charged: await charged() };
}

const paidBy = (voice: Voice, walletId: string) => voice === 'a call'
  ? { status: 200, reserved: [walletId], charged: [walletId, walletId, walletId] }
  : { status: 200, charged: [walletId] };
const nothing = (voice: Voice) => ({ reserved: voice === 'a call' ? [] : null, charged: [] });

describe.each(VOICE)('%s in a chat created through the API', (voice) => {
  it.each([
    ['the drive wallet', () => driveWalletId, () => driveWalletId],
    ['their seat', () => poolId, () => poolId],
    ['their own credits', () => owner.walletId, () => owner.walletId],
    ['nothing, so the agent’s drive decides', (): null => null, () => driveWalletId],
  ] as const)('should charge what the composer shows when its owner picked %s', async (_label, picked, pays) => {
    const conversationId = await chat(picked());
    expect(await shown(conversationId)).toBe(pays());
    expect(await speak(voice, conversationId)).toMatchObject(paidBy(voice, pays()));
  });

  it.each([
    ['another drive', () => friendDriveId],
    ['no drive', (): null => null],
  ] as const)('should charge in the agent’s drive when the chat was created for %s, whatever the client claims', async (_label, createdFor) => {
    const claims = {
      agentPageId: friendAgentId,
      contextRef: { routeType: 'drive', driveId: friendDriveId },
      locationContext: { currentDrive: { id: friendDriveId, name: 'Friend', slug: 'friend' } },
      spendDriveId: friendDriveId, chosenWalletId: friendWalletId, walletId: friendWalletId,
    };
    const conversationId = await chat(null, { createdFor: createdFor() });
    expect(await speak(voice, conversationId, { claims })).toMatchObject(paidBy(voice, driveWalletId));
  });

  it.each([
    ['empty', { spentCents: ALLOWANCE }, 'source_empty', /^The drive wallet is empty/],
    ['paused', { status: 'paused' as const }, 'source_paused', /^The drive wallet is paused/],
  ])('should be refused by name, and charge nothing, when the picked drive wallet is %s', async (_label, state, reason, message) => {
    await db.update(wallets).set(state).where(eq(wallets.id, driveWalletId));
    const conversationId = await chat(driveWalletId);
    expect(await shown(conversationId)).toBeNull();
    expect(await speak(voice, conversationId)).toMatchObject({
      status: 402, body: { source: 'drive_wallet', refusalReason: reason, message: expect.stringMatching(message) }, ...nothing(voice),
    });
  });

  it('should be refused by name when the picked wallet is no longer one they may spend from', async () => {
    expect(await speak(voice, await chat(friendWalletId))).toMatchObject({
      status: 402, body: { refusalReason: 'chosen_wallet_unavailable', message: expect.stringContaining('no longer available') }, ...nothing(voice),
    });
  });

  it.each([
    ['their own credits', () => owner.walletId],
    ['the drive wallet', () => friendWalletId],
    ['nothing', (): null => null],
  ] as const)('should be refused once they can no longer open the agent, having picked %s', async (_label, picked) => {
    const conversationId = await chat(picked(), { agent: friendAgentId });
    await db.delete(driveMembers).where(and(eq(driveMembers.driveId, friendDriveId), eq(driveMembers.userId, owner.id)));
    expect(await speak(voice, conversationId)).toMatchObject({ status: 403, body: { code: voice === 'a call' ? 'no_view_permission' : 'voice_agent_unavailable' }, ...nothing(voice) });
    expect(asked).toEqual([]);
  });

  it('should be refused when the chat’s agent is gone', async () => {
    const agent = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Short-lived' })).id;
    const conversationId = await chat(owner.walletId, { agent });
    await db.delete(pages).where(eq(pages.id, agent));
    expect(await speak(voice, conversationId)).toMatchObject({ status: 403, body: { code: 'voice_agent_unavailable' }, ...nothing(voice) });
    expect(asked).toEqual([]);
  });
});

describe.each(VOICE)('%s in an ordinary page chat', (voice) => {
  it.each([
    ['the drive wallet', () => driveWalletId, () => driveWalletId],
    ['their seat', () => poolId, () => poolId],
    ['their own credits', () => owner.walletId, () => owner.walletId],
    ['nothing', (): null => null, () => driveWalletId],
  ] as const)('should be charged as before when they picked %s', async (_label, picked, pays) => {
    expect(await speak(voice, await chat(picked(), { kind: 'page' }))).toMatchObject(paidBy(voice, pays()));
  });
});

describe.each(['client', 'page'] as const)('the source of a call in a %s chat', (kind) => {
  it('should stay the one it started on when another is picked during the call', async () => {
    const conversationId = await chat(poolId, { kind });
    const during = () => db.update(conversations).set({ chosenWalletId: owner.walletId }).where(eq(conversations.id, conversationId));
    expect(await speak('a call', conversationId, { during })).toMatchObject(paidBy('a call', poolId));
  });

  it('should be refused, and never moved, when the picked one is empty and the drive’s owner set no rule', async () => {
    await db.update(wallets).set({ spentCents: ALLOWANCE }).where(eq(wallets.id, friendWalletId));
    expect(await speak('a call', await chat(friendWalletId, { kind, agent: friendAgentId }))).toMatchObject({
      status: 402, body: { refusalReason: 'source_empty' }, ...nothing('a call'),
    });
  });

  it('should end the call, and never move it, when the source runs dry during it, whatever rule the drive has', async () => {
    await db.update(wallets).set({ fallbackRule: 'own_credits' }).where(eq(wallets.id, friendWalletId));
    const during = () => db.update(wallets).set({ spentCents: ALLOWANCE }).where(eq(wallets.id, friendWalletId));
    const call = await speak('a call', await chat(friendWalletId, { kind, agent: friendAgentId }), { during, windows: 2 });
    expect(call).toMatchObject({ status: 200, reserved: [friendWalletId], charged: [friendWalletId, friendWalletId], body: { spendFallback: null } });
    expect(limits).toEqual(['credit_exhausted']);
  });

  it.each(VOICE)('should start %s on the source the drive’s own rule names when the picked one is empty, and say so', async (voice) => {
    await db.update(wallets).set({ spentCents: ALLOWANCE, fallbackRule: 'own_credits' }).where(eq(wallets.id, friendWalletId));
    const spoken = await speak(voice, await chat(friendWalletId, { kind, agent: friendAgentId }));
    expect(spoken).toMatchObject({ ...paidBy(voice, owner.walletId), told: { from: 'drive_wallet', to: 'own_credits' } });
  });

  it.each(VOICE)('should say nothing of a rule when %s was paid by the picked source', async (voice) => {
    expect(await speak(voice, await chat(friendWalletId, { kind, agent: friendAgentId }))).toMatchObject({ ...paidBy(voice, friendWalletId), told: null });
  });
});
