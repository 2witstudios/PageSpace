// @vitest-environment node
/**
 * CHAT-9 — A CONVERSATION THAT IS DEAD IN PRODUCTION TODAY ACCEPTS A FOLLOW-UP AFTER DEPLOY.
 *
 * The outage: the client re-sent every settled message on every POST. Once a tool-heavy
 * conversation's history passed 10MB, Next's middleware body clone cut the request, the route
 * parsed a truncated stream ("Unterminated string in JSON"), and the turn ended with no model
 * output — on every later follow-up too, because the history only ever grew. Nothing about the
 * stored conversation was wrong; it was simply too long to re-send.
 *
 * Recovery needs no data migration because the history already lives in the database and the
 * server always read it from there. The new client sends only the turn intent, so the request is
 * a few KB however long the conversation is — and the server rebuilds the model's context from
 * the stored rows exactly as before.
 *
 * Real: the session, the database, the page-chat route and both strategies' shared entry, the
 * history load, the AI SDK's `streamText`, and the request body built by the real client
 * builder (`chat-turn-request.ts`). Replaced: only the language model (`MockLanguageModelV3`),
 * which records the prompt it was sent.
 *
 * Requires DATABASE_URL → a migrated Postgres. Fails loudly without one.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import type { MockLanguageModelV3 } from 'ai/test';

type CallOptions = Parameters<MockLanguageModelV3['doStream']>[0];

const capturedPrompts: string[] = [];
/** Set to make the next provider resolution refuse, as a missing key or a policy would. */
const providerRefusal = vi.hoisted(() => ({ next: false }));

// `after()` is Next's post-response hook; it exists only inside a real request scope. A history
// this long schedules compaction through it, and outside Next the call throws inside `onFinish`.
// The deferred work is not what this file proves, so the hook records its task and runs nothing —
// in production it would run once the response is sent.
const deferredTasks = vi.hoisted(() => ({ count: 0 }));
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return { ...actual, after: () => { deferredTasks.count += 1; } };
});

vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/core/provider-factory')>();
  const { MockLanguageModelV3: Mock } = await import('ai/test');
  return {
    ...actual,
    createAIProvider: vi.fn(async () => providerRefusal.next
      ? ((providerRefusal.next = false), { error: 'Provider unavailable', status: 503 })
      : ({
      model: new Mock({
        doStream: async (options: CallOptions) => {
          capturedPrompts.push(JSON.stringify(options.prompt));
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 't1' });
                controller.enqueue({ type: 'text-delta', id: 't1', delta: 'Back in business.' });
                controller.enqueue({ type: 'text-end', id: 't1' });
                controller.enqueue({
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 3, text: 3, reasoning: 0 },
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

import type { UIMessage } from 'ai';
import { db } from '@pagespace/db/db';
import { and, asc, eq } from '@pagespace/db/operators';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { ensureTestDb } from '@/test/ensure-test-db';
import { userMessageTurnRequest, regenerateTurnRequest } from '@/imago/retained/lib/ai/shared/chat-turn-request';
import { CHAT_MAX_BODY_BYTES } from '@/lib/ai/chat-pipeline/chat-body-limit';
import { POST } from '@/app/api/ai/chat/route';

const TEN_MB = 10 * 1024 * 1024;
const MESSAGE_COUNT = 360;
const BIG = 'x'.repeat(32 * 1024);

interface World {
  token: string;
  pageId: string;
  conversationId: string;
  storedBytes: number;
  history: UIMessage[];
}

let world: World;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

beforeAll(async () => {
  await ensureTestDb();
  const user = await factories.createUser();
  const drive = await factories.createDrive(user.id);
  const page = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Long agent' });
  const conversationId = createId();
  const base = Date.now() - MESSAGE_COUNT * 1000;

  await db.insert(conversations).values({
    id: conversationId,
    userId: user.id,
    type: 'page',
    contextId: page.id,
    isActive: true,
    lastMessageAt: new Date(base + MESSAGE_COUNT * 1000),
    updatedAt: new Date(),
  });

  // A long, tool-heavy page-agent conversation: >10MB stored, so its legacy full-history body
  // could never pass the 10MB middleware cut again.
  const rows = Array.from({ length: MESSAGE_COUNT }, (_, i) => ({
    id: createId(),
    conversationId,
    userId: i % 2 === 0 ? user.id : null,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${i} ${BIG}`,
    isActive: true,
    status: 'complete' as const,
    createdAt: new Date(base + i * 1000),
  }));
  for (let i = 0; i < rows.length; i += 60) await db.insert(messages).values(rows.slice(i, i + 60));

  const history: UIMessage[] = rows.map((row) => ({
    id: row.id,
    role: row.role as 'user' | 'assistant',
    parts: [{ type: 'text', text: row.content }],
  }));

  world = {
    token: await sessionService.createSession({
      userId: user.id,
      type: 'user',
      scopes: ['*'],
      expiresInMs: 60 * 60 * 1000,
      authentication: null,
    }),
    pageId: page.id,
    conversationId,
    storedBytes: rows.reduce((sum, row) => sum + row.content.length, 0),
    history,
  };
});

function post(body: Record<string, unknown>): Promise<Response> {
  return POST(
    new Request('http://localhost/api/ai/chat', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${world.token}`,
        'x-browser-session-id': 'browser-chat-9',
      },
      body: JSON.stringify(body),
    }),
  );
}

const settings = () => ({
  chatId: world.pageId,
  conversationId: world.conversationId,
  selectedProvider: 'openai',
  selectedModel: 'openai/gpt-5.4-nano',
});

const activeRows = () =>
  db
    .select({ id: messages.id, role: messages.role, content: messages.content, status: messages.status })
    .from(messages)
    .where(and(eq(messages.conversationId, world.conversationId), eq(messages.isActive, true)))
    .orderBy(asc(messages.createdAt), asc(messages.id));

describe('CHAT-9 — a conversation dead in production accepts a follow-up', () => {
  it('is dead today: its stored history is over 10MB, so the legacy full-history body is too', () => {
    expect(world.storedBytes).toBeGreaterThan(TEN_MB);
    // What the old client sent: every settled message plus the new one.
    const legacyBody = JSON.stringify({ ...settings(), messages: [...world.history, { id: 'n', role: 'user', parts: [] }] });
    expect(legacyBody.length).toBeGreaterThan(TEN_MB);
  });

  it('given the new client\'s turn body, should accept the follow-up and answer it from the full stored history', async () => {
    const followUp: UIMessage = { id: createId(), role: 'user', parts: [{ type: 'text', text: 'Still there?' }] };
    const body = { ...settings(), ...userMessageTurnRequest(followUp) };
    // A few KB, however long the conversation is.
    expect(JSON.stringify(body).length).toBeLessThan(4 * 1024);
    capturedPrompts.length = 0;

    const response = await post(body);

    expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
    await response.text();
    await vi.waitFor(() => expect(capturedPrompts.length).toBeGreaterThan(0), { timeout: 30_000 });

    // The follow-up was persisted, and the model saw it AND the stored history before it — the
    // server rebuilt the context from the database, not from the request.
    const rows = await activeRows();
    expect(rows.some((row) => row.id === followUp.id && row.role === 'user')).toBe(true);
    expect(capturedPrompts[0]).toContain('Still there?');
    expect(capturedPrompts[0]).toContain(`turn ${MESSAGE_COUNT - 1} `);

    await vi.waitFor(async () => {
      const last = (await activeRows()).at(-1);
      // Stored as the structured parts envelope; the reply text is what matters.
      expect(last).toMatchObject({ role: 'assistant', status: 'complete', content: expect.stringContaining('Back in business.') });
    }, { timeout: 30_000 });
  });

  it('given a regenerate of that follow-up, should supersede the reply server-side and answer it again', async () => {
    const before = await activeRows();
    const previousReply = before.at(-1)!;
    const followUpId = before.at(-2)!.id;
    const request = regenerateTurnRequest(followUpId);
    const body = { ...settings(), ...request };
    expect(JSON.stringify(body).length).toBeLessThan(CHAT_MAX_BODY_BYTES);
    expect(body.turn).toEqual({ kind: 'regenerate', userMessageId: followUpId });
    capturedPrompts.length = 0;

    const response = await post(body);

    expect(response.status, await response.clone().text().catch(() => '')).toBe(200);
    await response.text();
    await vi.waitFor(() => expect(capturedPrompts.length).toBeGreaterThan(0), { timeout: 30_000 });

    // The model was handed the follow-up as the newest turn — not its own previous answer.
    expect(capturedPrompts[0]).toContain('Still there?');
    const [superseded] = await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, previousReply.id));
    expect(superseded.isActive).toBe(false);

    await vi.waitFor(async () => {
      const after = await activeRows();
      // The user message was not re-saved: still exactly one copy, followed by one new reply.
      expect(after.filter((row) => row.id === followUpId)).toHaveLength(1);
      expect(after.at(-2)!.id).toBe(followUpId);
      expect(after.at(-1)).toMatchObject({ role: 'assistant', status: 'complete' });
      expect(after.at(-1)!.id).not.toBe(previousReply.id);
    }, { timeout: 30_000 });
  });

  // Review (/code-review on #3070): the supersede must come after EVERY refusal. A Retry that the
  // provider (or admission) then refuses would otherwise have deleted the answer and put nothing
  // in its place — the exact failure the CHANGELOG says is gone.
  it('given a regenerate the provider refuses, should leave the previous reply in place', async () => {
    const before = await activeRows();
    const reply = before.at(-1)!;
    const answered = before.at(-2)!;
    expect(reply.role).toBe('assistant');
    providerRefusal.next = true;

    const response = await post({ ...settings(), ...regenerateTurnRequest(answered.id) });

    expect(response.status).toBeGreaterThanOrEqual(400);
    const [row] = await db.select({ isActive: messages.isActive }).from(messages).where(eq(messages.id, reply.id));
    expect(row.isActive).toBe(true);
    expect((await activeRows()).map((r) => r.id)).toEqual(before.map((r) => r.id));
  });
});
