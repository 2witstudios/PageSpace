// @vitest-environment node
/**
 * Pulse draws on agent chats through the shared conversation access function: the viewer's own and shared
 * conversations. Against PostgreSQL, for the on-demand route and the scheduled one; the model is a stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { factories } from '@pagespace/db/test/factories';
import { users } from '@pagespace/db/schema/auth';
import { sessions } from '@pagespace/db/schema/sessions';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { pulseSummaries } from '@pagespace/db/schema/dashboard';
import { creditHolds } from '@pagespace/db/schema/credits';
import { wallets } from '@pagespace/db/schema/wallets';
import { sessionService } from '@pagespace/lib/auth/session-service';

const state = vi.hoisted(() => ({ userId: '', prompt: '', reply: 'Summary' }));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(async () => ({ userId: state.userId, authentication: null, tokenType: 'session' })),
  isAuthError: () => false,
}));
vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: () => null }));
// The schedule covers every active user in the database; here, only this test's viewer.
vi.mock('@pagespace/lib/billing/automation-preferences', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  filterPulseEligible: (ids: string[]) => ids.filter((id) => id === state.userId),
}));
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(async (input: { messages: readonly { content: string }[] }) => {
    state.prompt = input.messages.map((message) => message.content).join('\n');
    return { text: state.reply, usage: { inputTokens: 1, outputTokens: 1 }, steps: [] };
  }),
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', () => ({
  AIMonitoring: { trackUsage: async () => ({}) }, discardUsageOutcome: () => {},
  extractOpenRouterCostDollars: () => undefined, extractOpenRouterGenerationIds: () => undefined,
}));

import { POST as generate } from '../generate/route';
import { POST as scheduled } from '../cron/route';

const people: string[] = [];

async function chat(agentId: string, ownerId: string, authorId: string, content: string, isShared: boolean, minutesAgo: number, isActive = true) {
  const id = createId();
  await db.insert(conversations).values({ id, userId: ownerId, type: 'page', contextId: agentId, isShared, isActive, updatedAt: new Date() });
  await db.insert(messages).values({ id: createId(), conversationId: id, userId: authorId, role: 'user', content, createdAt: new Date(Date.now() - minutesAgo * 60_000) });
}

beforeEach(async () => {
  state.prompt = '';
  state.reply = 'Summary';
  vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'fake-isolated-test-key');
  vi.stubEnv('OPENROUTER_BASE_URL', 'http://127.0.0.1:1');
  const [ana, ben] = [await factories.createUser(), await factories.createUser()];
  people.push(ana.id, ben.id);
  state.userId = ben.id;
  const now = new Date();
  await db.insert(wallets).values({ userId: ben.id, monthlyRemainingCents: 5000, monthlyAllowanceCents: 5000, monthlyPeriodStart: now, monthlyPeriodEnd: new Date(+now + 20 * 86400_000) });
  await sessionService.createSession({ userId: ben.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: { authenticatedAtMs: Date.now(), assurance: 'single_factor' } });
  await db.update(sessions).set({ lastUsedAt: now }).where(eq(sessions.userId, ben.id)); // the schedule covers recently active people
  const drive = await factories.createDrive(ana.id);
  await factories.createDriveMember(drive.id, ben.id);
  const agent = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Helper', content: '' });
  await chat(agent.id, ana.id, ana.id, 'ANA-SHARED', true, 60);
  await chat(agent.id, ben.id, ana.id, 'IN-BENS-CHAT', false, 50);
  // Deleted, though its message is still there.
  await chat(agent.id, ana.id, ana.id, 'ANA-DELETED', true, 45, false);
  // More of these than the query's limit, and newer: the limit covers only what the viewer may open.
  for (let i = 0; i < 16; i += 1) await chat(agent.id, ana.id, ana.id, 'ANA-PRIVATE', false, i + 1);
});

afterEach(async () => {
  const ids = people.splice(0);
  await db.delete(creditHolds).where(inArray(creditHolds.userId, ids));
  await db.delete(users).where(inArray(users.id, ids));
  vi.unstubAllEnvs();
});

const post = () => new Request('http://unit.test/api/pulse', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

describe('Pulse chat sources', () => {
  it.each([['on demand', generate], ['on schedule', scheduled]])('%s, summarizes the viewer\'s own and shared conversations', async (_name, run) => {
    const response = await run(post());
    expect(response.status).toBe(200);
    expect(state.prompt).toContain('ANA-SHARED');
    expect(state.prompt).toContain('IN-BENS-CHAT');
    expect(state.prompt).not.toContain('ANA-PRIVATE');
    expect(state.prompt).not.toContain('ANA-DELETED');
  });

  it.each([['on demand', generate], ['on schedule', scheduled]])('%s, offers the next summary only those marked reusable', async (_name, run) => {
    const now = Date.now();
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
    // More unmarked rows than the query's limit, and newer than the marked one.
    const stored = [
      { summary: 'MARKED-SUMMARY', contextData: { reusable: true }, minutesAgo: 700 },
      ...Array.from({ length: 6 }, (_, i) => ({ summary: 'UNMARKED-SUMMARY', contextData: i % 2 ? null : {}, minutesAgo: 600 - i })),
    ];
    await db.insert(pulseSummaries).values(stored.map(({ minutesAgo, contextData, ...row }) => ({
      ...row, contextData: contextData as typeof pulseSummaries.$inferInsert['contextData'], userId: state.userId, type: 'scheduled' as const,
      generatedAt: at(minutesAgo), periodStart: at(minutesAgo), periodEnd: at(minutesAgo), expiresAt: new Date(now + 86_400_000),
    })));
    const before = await db.select().from(pulseSummaries).where(eq(pulseSummaries.userId, state.userId)).orderBy(pulseSummaries.id);

    expect((await run(post())).status).toBe(200);
    expect(state.prompt).toContain('MARKED-SUMMARY');
    expect(state.prompt).not.toContain('UNMARKED-SUMMARY');

    const after = await db.select().from(pulseSummaries).where(eq(pulseSummaries.userId, state.userId)).orderBy(pulseSummaries.id);
    const written = after.filter((row) => !before.some(({ id }) => id === row.id));
    expect(after.filter((row) => !written.includes(row))).toEqual(before);
    expect(written.map((row) => row.contextData?.reusable)).toEqual([true]);
  });

  it('a summary written now is offered to the next one', async () => {
    state.reply = 'FIRST-SUMMARY';
    expect((await generate(post())).status).toBe(200);
    expect(state.prompt).not.toContain('FIRST-SUMMARY');
    expect((await generate(post())).status).toBe(200);
    expect(state.prompt).toContain('FIRST-SUMMARY');
  });
});
