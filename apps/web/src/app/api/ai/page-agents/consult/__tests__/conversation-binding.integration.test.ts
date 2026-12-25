/**
 * SLP-1.5: a turn through the consult route (what `pagespace agents ask` calls) binds the
 * conversation-bound tools to the conversation it persists — against a REAL Postgres.
 *
 * The route runs as shipped: a real session cookie and CSRF token, the real credit gate,
 * the real tool set filtered by the agent's allowlist, the real wakeup and notify_user tools,
 * the real repositories. Two seams are stubbed, and neither is the thing under test:
 *   - the language model (`createAIProvider` returns a scripted mock model), because the
 *     model is what DECIDES to call the tools; the tools, their binding and their rows are
 *     the shipped code;
 *   - outbound `fetch` (the realtime broadcast, and the cron's hop to the internal
 *     agent-dispatch route, which is recorded so the delivery can be asserted).
 *
 * The production bug this pins: the route built its tool context with a synthetic
 * `agent-consult-<agentId>-<now>` id while persisting under the real one, so schedule_wakeup
 * refused with "this conversation no longer exists". Each test here fails if it comes back.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { messages } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { notifications } from '@pagespace/db/schema/notifications';
import { rateLimitBuckets } from '@pagespace/db/schema/rate-limit-buckets';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { imagoDriveAccess } from '@pagespace/db/schema/imago-drive-access';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { parseSignedAgentDispatch } from '@pagespace/lib/auth/agent-dispatch-payload';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { computeCronSignature, _resetNonceStore } from '@/lib/auth/cron-auth';
import { ensureTestDb } from '@/test/ensure-test-db';

/** The tool calls the scripted model makes on its first step; its second step answers in text. */
const script = vi.hoisted(() => ({
  calls: [] as { toolName: string; input: Record<string, unknown> }[],
  /** What the tools handed back, as the model saw it on its next step (the tool messages, serialised). */
  toolResults: '',
  /** When set, the model's step after the tool calls throws, as a provider failure mid-turn would. */
  failAfterTools: false,
}));

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  return {
    ...actual,
    createAIProvider: vi.fn(async () => {
      const { MockLanguageModelV3: Model } = await import('ai/test');
      let step = 0;
      const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
      const model: InstanceType<typeof MockLanguageModelV3> = new Model({
        doGenerate: async (options) => {
          step += 1;
          if (step > 1) script.toolResults += JSON.stringify(options.prompt.filter((message) => message.role === 'tool'));
          if (step > 1 && script.failAfterTools) throw new Error('provider failed mid-turn');
          if (step === 1 && script.calls.length > 0) {
            return {
              content: script.calls.map((call, i) => ({ type: 'tool-call' as const, toolCallId: `call-${i}`, toolName: call.toolName, input: JSON.stringify(call.input) })),
              finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
              usage,
              warnings: [],
            };
          }
          return { content: [{ type: 'text' as const, text: 'Done — I will check back.' }], finishReason: { unified: 'stop' as const, raw: 'stop' }, usage, warnings: [] };
        },
      });
      return { model, provider: 'openrouter', modelName: 'mock/consult-model', keySource: 'managed' as const };
    }),
  };
});

// Isolation, not a mock of behaviour (as in the cron route's own integration test): the cron's deliver
// step only claims rows in this file's conversations, so it cannot claim another test file's rows.
const scope = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@/lib/wakeups/wakeup-engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('@/lib/wakeups/wakeup-engine')>();
  return {
    ...engine,
    buildWakeupCronSteps: () => engine.buildWakeupCronSteps({ ...engine.defaultWakeupDeliveryDeps, scopeIds: scope.ids }),
  };
});

import { POST as consult } from '../route';
import { POST as cronWakeups } from '@/app/api/cron/agent-wakeups/route';

const APP_ORIGIN = 'http://localhost:3000';
const CRON_SECRET = 'test-cron-secret-consult-binding';
const CRON_PATH = '/api/cron/agent-wakeups';

const seeded: string[] = [];
let ownerId = '';
let driveId = '';
let agentPageId = '';
let docPageId = '';
let session = { token: '', csrf: '' };
const dispatches: { conversationId: string; text: string }[] = [];
const savedEnv = { ...process.env };

async function browserSession(userId: string) {
  const token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('session did not validate');
  return { token, csrf: generateCSRFToken(claims.sessionId) };
}

function ask(body: Record<string, unknown>, as: { token: string; csrf: string } = session) {
  return consult(
    new Request(`${APP_ORIGIN}/api/ai/page-agents/consult`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${COOKIE_CONFIG.session.name}=${as.token}`,
        origin: APP_ORIGIN,
        'x-csrf-token': as.csrf,
      },
      body: JSON.stringify({ agentId: agentPageId, ...body }),
    }),
  );
}

function signedCron(): Request {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = createId();
  return new Request(`${APP_ORIGIN}${CRON_PATH}`, {
    method: 'POST',
    headers: {
      'x-cron-timestamp': timestamp,
      'x-cron-nonce': nonce,
      'x-cron-signature': computeCronSignature(CRON_SECRET, timestamp, nonce, 'POST', CRON_PATH),
    },
  });
}

async function assistantMessageIdsIn(conversationId: string): Promise<string[]> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'assistant')));
  return rows.map((row) => row.id);
}

beforeAll(async () => {
  await ensureTestDb();
  const owner = await factories.createUser({ timezone: 'UTC' });
  ownerId = owner.id;
  seeded.push(owner.id);
  const drive = await factories.createDrive(owner.id);
  driveId = drive.id;
  agentPageId = (
    await factories.createPage(drive.id, {
      type: 'AI_CHAT',
      title: 'Imago',
      enabledTools: ['schedule_wakeup', 'watch', 'list_wakeups', 'notify_user'],
    })
  ).id;
  docPageId = (await factories.createPage(drive.id, { type: 'DOCUMENT', title: 'Launch plan' })).id;
  // Quiet hours off so the clock of the run cannot turn the notification into a hold.
  await db.insert(userAgentMessagePreferences).values({ userId: owner.id, quietHoursEnabled: false });
  session = await browserSession(owner.id);
});

afterAll(async () => {
  if (seeded.length === 0) return;
  const idList = sql.join(seeded.map((id) => sql`${id}`), sql`, `);
  await db.delete(rateLimitBuckets).where(sql`split_part(${rateLimitBuckets.key}, ':', 2) IN (${idList}) AND ${rateLimitBuckets.key} LIKE 'agent-message:%'`);
  await db.delete(agentMessageDeliveries).where(inArray(agentMessageDeliveries.userId, seeded));
  await db.delete(notifications).where(inArray(notifications.userId, seeded));
  await db.delete(userAgentMessagePreferences).where(inArray(userAgentMessagePreferences.userId, seeded));
  await db.delete(pages).where(sql`${pages.driveId} IN (SELECT id FROM drives WHERE "ownerId" IN (${idList}))`);
  await deleteDrives(inArray(drives.ownerId, seeded));
  await db.delete(users).where(inArray(users.id, seeded));
});

beforeEach(() => {
  process.env.WEB_APP_URL = APP_ORIGIN;
  process.env.CRON_SECRET = CRON_SECRET;
  process.env.REALTIME_BROADCAST_SECRET = 'test-broadcast-secret-consult-binding-0123456789';
  _resetNonceStore();
  dispatches.length = 0;
  script.calls = [];
  script.toolResults = '';
  script.failAfterTools = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/internal/agent-dispatch')) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsed = parseSignedAgentDispatch(headers['x-broadcast-signature'], String(init?.body));
      if (!parsed.ok) return new Response(JSON.stringify({ error: 'Authentication failed' }), { status: 401 });
      dispatches.push({ conversationId: parsed.payload.conversationId, text: parsed.payload.text });
      return new Response('stream', { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...savedEnv };
});

describe('POST /api/ai/page-agents/consult — conversation-bound tools (SLP-1.5)', () => {
  it('given a new conversation, schedule_wakeup, watch and notify_user should bind to the conversation the turn persists, and the wakeup should be delivered into it', async () => {
    const conversationId = createId();
    scope.ids = [conversationId];
    script.calls = [
      { toolName: 'schedule_wakeup', input: { delaySeconds: 120, prompt: 'See if the deploy finished.' } },
      { toolName: 'watch', input: { pageIds: [docPageId], prompt: 'Summarise what changed.' } },
      { toolName: 'notify_user', input: { title: 'Check-in set', message: 'I will look again in two minutes.' } },
    ];

    const response = await ask({ question: 'Check back on the deploy in two minutes.', newConversationId: conversationId });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.conversationId).toBe(conversationId);

    // Both wakeup tools wrote rows bound to THIS conversation, as this agent and owner.
    const wakeups = await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId));
    expect(wakeups.map((w) => w.kind).sort()).toEqual(['at', 'watch']);
    for (const wakeup of wakeups) {
      expect(wakeup).toMatchObject({ userId: ownerId, agentPageId, driveId, conversationId, status: 'pending', createdBy: 'agent' });
    }
    expect(await db.select().from(agentWakeups).where(sql`${agentWakeups.conversationId} LIKE 'agent-consult-%'`)).toHaveLength(0);

    // notify_user linked the assistant message the route persisted in this conversation.
    const [assistantMessageId, ...others] = await assistantMessageIdsIn(conversationId);
    expect(others).toHaveLength(0);
    const notes = await db.select().from(notifications).where(and(eq(notifications.userId, ownerId), eq(notifications.type, 'AGENT_MESSAGE')));
    const note = notes.find((n) => (n.metadata as { conversationId?: string } | null)?.conversationId === conversationId);
    expect(note).toMatchObject({
      pageId: agentPageId,
      driveId,
      metadata: { agentPageId, conversationId, messageId: assistantMessageId, agentName: 'Imago' },
    });

    // The wakeup, once due, is delivered into the same conversation.
    const at = wakeups.find((w) => w.kind === 'at')!;
    await db.update(agentWakeups).set({ fireAt: new Date(Date.now() - 1000) }).where(eq(agentWakeups.id, at.id));
    const cron = await cronWakeups(signedCron());
    expect(cron.status).toBe(200);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0].conversationId).toBe(conversationId);
    expect(dispatches[0].text).toContain('See if the deploy finished.');
  });

  it('given generation fails after notify_user ran, the reply the notification links should still exist in the conversation, as interrupted', async () => {
    const conversationId = createId();
    script.calls = [{ toolName: 'notify_user', input: { title: 'Heads up', message: 'Something to look at.' } }];
    script.failAfterTools = true;

    const response = await ask({ question: 'Tell me when it is done.', newConversationId: conversationId });
    expect(response.status).toBe(500);

    const notes = await db.select().from(notifications).where(and(eq(notifications.userId, ownerId), eq(notifications.type, 'AGENT_MESSAGE')));
    const note = notes.find((n) => (n.metadata as { conversationId?: string } | null)?.conversationId === conversationId);
    const linked = (note?.metadata as { messageId?: string } | undefined)?.messageId;
    expect(linked).toEqual(expect.any(String));
    const [reply] = await db.select().from(messages).where(eq(messages.id, linked!));
    expect(reply).toMatchObject({ conversationId, role: 'assistant', status: 'interrupted' });
  });

  it('given a continued conversation, schedule_wakeup should bind to that same conversation', async () => {
    const conversationId = createId();
    scope.ids = [conversationId];
    const first = await ask({ question: 'Hello.', newConversationId: conversationId });
    expect(first.status).toBe(200);

    script.calls = [{ toolName: 'schedule_wakeup', input: { delaySeconds: 300, prompt: 'Follow up on the launch.' } }];
    const response = await ask({ question: 'Follow up in five minutes.', conversationId });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.conversationId).toBe(conversationId);

    const wakeups = await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId));
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({ userId: ownerId, agentPageId, conversationId, kind: 'at', prompt: 'Follow up on the launch.' });
  });
});

/**
 * Who a consult turn's tools act as (review of #3074). Binding the conversation-bound tools needs the agent in the
 * turn's context, and the agent in the context is also who the actor gates judge. So the route carries the agent
 * only for a caller who may EDIT the agent page, which is the gate page chat applies before it runs an agent. A
 * view-only caller keeps running the tools as themself, exactly as consult did before.
 *
 * Each case reads a page through the real `read_page` tool and checks what the tool handed back to the model.
 */
describe('POST /api/ai/page-agents/consult — the tool actor (SLP-1.5 review)', () => {
  const SECRET = 'SECRET-ONLY-THE-AGENT-REACHES';
  let membershipAgentId = '';
  let agentOnlyDocId = '';
  let editor = { token: '', csrf: '' };
  let viewer = { token: '', csrf: '' };
  let editorId = '';
  let viewerId = '';

  beforeAll(async () => {
    // A membership-scoped agent (userScopedAccess off) in the owner's drive, which is also a member of a drive
    // that belongs to someone else and that neither caller can open.
    membershipAgentId = (
      await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Researcher', enabledTools: ['read_page', 'schedule_wakeup', 'notify_user'] })
    ).id;
    const outsider = await factories.createUser();
    seeded.push(outsider.id);
    const agentDrive = await factories.createDrive(outsider.id);
    await db.insert(driveAgentMembers).values({ driveId: agentDrive.id, agentPageId: membershipAgentId, role: 'MEMBER' });
    agentOnlyDocId = (await factories.createPage(agentDrive.id, { type: 'DOCUMENT', title: 'Agent-only', content: `<p>${SECRET}</p>` })).id;

    const e = await factories.createUser();
    const v = await factories.createUser();
    seeded.push(e.id, v.id);
    editorId = e.id;
    viewerId = v.id;
    await factories.createPagePermission(membershipAgentId, e.id, { canView: true, canEdit: true });
    await factories.createPagePermission(membershipAgentId, v.id, { canView: true, canEdit: false });
    editor = await browserSession(e.id);
    viewer = await browserSession(v.id);
  });

  it('given a view-only caller, the tools should act as the caller: the agent-only drive stays out of reach and schedule_wakeup refuses', async () => {
    const conversationId = createId();
    script.calls = [
      { toolName: 'read_page', input: { title: 'Doc', pageId: agentOnlyDocId } },
      { toolName: 'schedule_wakeup', input: { delaySeconds: 120, prompt: 'Look again.' } },
      { toolName: 'notify_user', input: { title: 'Read it', message: 'Done reading.' } },
    ];
    const response = await ask({ agentId: membershipAgentId, question: 'Read it.', newConversationId: conversationId }, viewer);
    expect(response.status, await response.clone().text()).toBe(200);

    expect(script.toolResults).toContain('read_page');
    expect(script.toolResults).not.toContain(SECRET);
    expect(script.toolResults).toContain('Insufficient permissions');
    expect(script.toolResults).toContain('Cannot schedule a wakeup');
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId))).toHaveLength(0);
    expect(await db.select().from(agentWakeups).where(eq(agentWakeups.userId, viewerId))).toHaveLength(0);
    // notify_user refuses too: without the agent there is no agent message to announce, so nothing may be sent
    // (it would otherwise go out mislabelled as the Global Assistant, linking a page-agent conversation).
    expect(script.toolResults).toContain('no_conversation');
    expect(await db.select().from(notifications).where(eq(notifications.userId, viewerId))).toHaveLength(0);
  });

  it('given a caller who may edit the agent, the tools should act as the agent, as page chat runs it: its drive is reachable and the wakeup binds', async () => {
    const conversationId = createId();
    script.calls = [
      { toolName: 'read_page', input: { title: 'Doc', pageId: agentOnlyDocId } },
      { toolName: 'schedule_wakeup', input: { delaySeconds: 120, prompt: 'Look again.' } },
    ];
    const response = await ask({ agentId: membershipAgentId, question: 'Read it.', newConversationId: conversationId }, editor);
    expect(response.status, await response.clone().text()).toBe(200);

    expect(script.toolResults).toContain(SECRET);
    const wakeups = await db.select().from(agentWakeups).where(eq(agentWakeups.conversationId, conversationId));
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({ userId: editorId, agentPageId: membershipAgentId, conversationId });
  });

  it("given the owner's own Imago, the tools should act as Imago: a drive the owner keeps Imago out of is denied, their other drives are not", async () => {
    const imagoId = (await factories.createPage(driveId, { type: 'AI_CHAT', title: 'Imago', enabledTools: ['read_page'] })).id;
    await db.insert(userBuiltinAgents).values({ userId: ownerId, key: 'imago', pageId: imagoId });
    const excludedDrive = await factories.createDrive(ownerId);
    await db.insert(imagoDriveAccess).values({ userId: ownerId, driveId: excludedDrive.id, enabled: false });
    const excludedDocId = (await factories.createPage(excludedDrive.id, { type: 'DOCUMENT', title: 'Private', content: '<p>EXCLUDED-FROM-IMAGO</p>' })).id;
    const openDocId = (await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Open', content: '<p>VISIBLE-TO-IMAGO</p>' })).id;

    script.calls = [{ toolName: 'read_page', input: { title: 'Doc', pageId: excludedDocId } }];
    expect((await ask({ agentId: imagoId, question: 'Read it.' })).status).toBe(200);
    expect(script.toolResults).not.toContain('EXCLUDED-FROM-IMAGO');
    expect(script.toolResults).toContain('Insufficient permissions');

    script.toolResults = '';
    script.calls = [{ toolName: 'read_page', input: { title: 'Doc', pageId: openDocId } }];
    expect((await ask({ agentId: imagoId, question: 'Read it.' })).status).toBe(200);
    expect(script.toolResults).toContain('VISIBLE-TO-IMAGO');
  });

  it("given someone else's Imago, even with edit access to it, the tools should reach nothing — not even the caller's own pages", async () => {
    const other = await factories.createUser();
    seeded.push(other.id);
    const otherDrive = await factories.createDrive(other.id);
    const theirImagoId = (await factories.createPage(otherDrive.id, { type: 'AI_CHAT', title: 'Imago', enabledTools: ['read_page'] })).id;
    await db.insert(userBuiltinAgents).values({ userId: other.id, key: 'imago', pageId: theirImagoId });
    await factories.createPagePermission(theirImagoId, editorId, { canView: true, canEdit: true });
    const editorDrive = await factories.createDrive(editorId);
    const editorDocId = (await factories.createPage(editorDrive.id, { type: 'DOCUMENT', title: 'Mine', content: '<p>THE-CALLERS-OWN-PAGE</p>' })).id;

    script.calls = [{ toolName: 'read_page', input: { title: 'Doc', pageId: editorDocId } }];
    expect((await ask({ agentId: theirImagoId, question: 'Read it.' }, editor)).status).toBe(200);
    expect(script.toolResults).not.toContain('THE-CALLERS-OWN-PAGE');
    expect(script.toolResults).toContain('Insufficient permissions');
  });
});
