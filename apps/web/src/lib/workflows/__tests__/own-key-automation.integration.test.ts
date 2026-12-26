/**
 * A workflow whose creator uses their own OpenRouter key (ADR 0009), with the real credit gate and the real executor
 * together against Postgres. Such a run reserves no wallet, and must neither be refused for that nor ever charge its
 * creator's own credits (SPEND-6). Every way a run starts is driven through its real executor. Faked: the model, the
 * provider client (whose key it uses is the real decision) and the credential plane's configuration.
 *
 * Requires DATABASE_URL → a migrated Postgres. Deletes every row it creates.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { generateTextMock, keyRemoved } = vi.hoisted(() => ({ generateTextMock: vi.fn(), keyRemoved: { value: false } }));

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: generateTextMock,
}));
vi.mock('@/lib/agent-accounts/agent-accounts-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-accounts/agent-accounts-config')>()),
  isAgentAccountsConfigured: () => true,
}));
vi.mock('@/lib/ai/core/provider-factory', () => ({
  createAIProvider: vi.fn(async (userId: string, request: { selectedProvider: string; selectedModel: string }, options: { driveId: string; keySource?: { source: string } }) => {
    const { resolveModelKeySource } = await import('@/lib/ai/core/model-key-source');
    const decided = options.keySource ?? (await resolveModelKeySource({ userId, provider: request.selectedProvider, driveId: options.driveId }));
    return { model: {}, provider: request.selectedProvider, modelName: request.selectedModel, keySource: keyRemoved.value ? 'managed' : decided.source };
  }),
  isProviderError: (r: unknown) => typeof r === 'object' && r !== null && 'error' in r,
}));

import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { pageWebhooks } from '@pagespace/db/schema/page-webhooks';
import { wallets } from '@pagespace/db/schema/wallets';
import { PAGE_WEBHOOK_EVENT_TYPE, webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { zoomConnections } from '@pagespace/db/schema/zoom';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import type { CanonicalOrigin } from '@pagespace/lib/agent-accounts/canonical-request';
import { MODEL_KEY_PROVIDER_SLUG } from '@pagespace/lib/agent-accounts/inference/model-key';
import { startOfUtcDay } from '@pagespace/lib/billing/credit-gate';
import { CREDIT_HOLD_ESTIMATE_CENTS, WEBHOOK_DAILY_EXPOSURE_CAP_CENTS } from '@pagespace/lib/billing/credit-pricing';
import { dollarsFromCents } from '@pagespace/lib/billing/money-model';
import { AUTOMATION_UNRESERVED_ERROR } from '@pagespace/lib/permissions/automation-ownership';
import '@/lib/ai/core/ai-tools';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { executeAskAgent } from '@/lib/ai/tools/agent-communication-tools';
import { executeWebhookTrigger } from '@/lib/integrations/zoom/webhook-trigger-executor';
import { executePageWebhookTrigger } from '@/lib/webhooks/page-webhook-trigger-executor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { executeCalendarTrigger } from '../calendar-trigger-executor';
import { STUCK_RUN_ERROR } from '../core/stuck-run';
import { creditAdmission } from '../workflow-credit-gate';
import { executeWorkflow, type WorkflowExecutionInput, type WorkflowExecutionResult } from '../workflow-executor';

const PERSONAL_CENTS = 5_000;
const originalMode = process.env.DEPLOYMENT_MODE;
let userId: string;
let driveId: string;
let agentId: string;
let walletId: string;

async function workflow(): Promise<typeof workflows.$inferSelect> {
  const [row] = await db.insert(workflows).values({ driveId, createdBy: userId, agentPageId: agentId, name: `Digest ${createId()}`, prompt: 'summarize', triggerType: 'event' }).returning();
  return row;
}

async function run(source: 'cron' | 'manual'): Promise<WorkflowExecutionResult> {
  const row = await workflow();
  const input: WorkflowExecutionInput = {
    workflowId: row.id, workflowName: row.name, driveId, createdBy: userId, agentPageId: agentId, prompt: row.prompt,
    contextPageIds: [], instructionPageId: null, timezone: 'UTC', source: { table: source, id: null, triggerAt: null },
  };
  return executeWorkflow(input, { admit: creditAdmission(input, source === 'manual' ? 'interactive' : 'scheduled', undefined, source === 'manual' ? userId : undefined) });
}

const starts: Record<string, () => Promise<WorkflowExecutionResult>> = {
  'a schedule': () => run('cron'),
  'its creator pressing Run': () => run('manual'),
  'a calendar event': async () => {
    const row = await workflow();
    const at = new Date(Date.now() - 60_000);
    const [event] = await db.insert(calendarEvents).values({ driveId, createdById: userId, title: 'Standup', startAt: at, endAt: new Date(at.getTime() + 3_600_000) }).returning();
    const [trigger] = await db.insert(calendarTriggers).values({ workflowId: row.id, calendarEventId: event.id, driveId, scheduledById: userId, triggerAt: at }).returning();
    return executeCalendarTrigger(trigger, event);
  },
  'a Zoom event': async () => {
    const row = await workflow();
    const [connection] = await db.insert(zoomConnections).values({ userId, accessToken: 'enc', zoomUserId: createId(), zoomAccountId: createId(), zoomEmail: 'zoom@example.test' }).returning();
    const [trigger] = await db.insert(webhookTriggers).values({ workflowId: row.id, connectionId: connection.id, provider: 'zoom', eventType: 'recording.transcript_completed' }).returning();
    const event = { event: 'recording.transcript_completed', payload: {} } as unknown as Parameters<typeof executeWebhookTrigger>[1];
    return executeWebhookTrigger(trigger, event, connection);
  },
  'a page webhook': async () => {
    const row = await workflow();
    const channel = await factories.createPage(driveId, { title: 'ops', type: 'CHANNEL' });
    const [webhook] = await db.insert(pageWebhooks).values({ pageId: channel.id, name: 'CI', webhookSecretEncrypted: 'enc', createdBy: userId }).returning();
    const [trigger] = await db.insert(webhookTriggers).values({ workflowId: row.id, pageWebhookId: webhook.id, provider: 'page-webhook', eventType: PAGE_WEBHOOK_EVENT_TYPE }).returning();
    return executePageWebhookTrigger(trigger, { build: 'red' });
  },
};

async function expectNothingCharged(): Promise<void> {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.id, walletId));
  expect(wallet.monthlyRemainingCents).toBe(PERSONAL_CENTS);
  expect(await db.select().from(creditLedger).where(eq(creditLedger.userId, userId))).toEqual([]);
  expect(await db.select().from(creditHolds).where(eq(creditHolds.userId, userId))).toEqual([]);
}

beforeAll(ensureTestDb);

beforeEach(async () => {
  vi.clearAllMocks();
  keyRemoved.value = false;
  process.env.DEPLOYMENT_MODE = 'cloud';
  const usage = { inputTokens: 20_000, outputTokens: 2_000 };
  generateTextMock.mockResolvedValue({ text: 'done', steps: [{ text: 'done', toolCalls: [] }], usage, totalUsage: usage, response: { messages: [] }, finishReason: 'stop' });

  userId = (await factories.createUser({ subscriptionTier: 'pro' })).id;
  driveId = (await factories.createDrive(userId)).id;
  agentId = (await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT', aiProvider: 'anthropic', aiModel: 'anthropic/claude-haiku-5.5' })).id;
  const now = Date.now();
  [{ id: walletId }] = await db.insert(wallets).values({
    userId, monthlyRemainingCents: PERSONAL_CENTS, monthlyPeriodStart: new Date(now - 86_400_000), monthlyPeriodEnd: new Date(now + 20 * 86_400_000),
  }).returning({ id: wallets.id });

  await db.insert(featureFlagUserOverrides).values({ flagKey: 'byok_model_key', userId, enabled: true });
  const accounts = createAgentAccountRepository({ db });
  const key = await accounts.insert({
    draft: { kind: 'api_key', name: 'OpenRouter', allowedOrigins: ['https://openrouter.ai:443' as CanonicalOrigin], acknowledgment: 'dedicated_agent_account', providerSlug: MODEL_KEY_PROVIDER_SLUG },
    owner: { kind: 'user', userId },
    tenantId: `user:${userId}` as TenantId,
    approvalPolicy: null,
  });
  await accounts.setCredentialVersion({ id: key.id, version: 1 });
});

afterEach(async () => {
  await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
  await db.delete(creditHolds).where(eq(creditHolds.userId, userId));
  await db.delete(creditLedger).where(eq(creditLedger.userId, userId));
  await db.delete(workflows).where(eq(workflows.driveId, driveId));
  await db.delete(calendarEvents).where(eq(calendarEvents.driveId, driveId));
  await db.delete(wallets).where(eq(wallets.userId, userId));
  await deleteDrives(eq(drives.id, driveId));
  await db.delete(users).where(eq(users.id, userId));
});

afterAll(() => {
  if (originalMode === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = originalMode;
});

describe('a workflow whose creator uses their own model key', () => {
  it.each(Object.keys(starts))('should run when started by %s, and charge no credits', async (start) => {
    expect(await starts[start]()).toMatchObject({ success: true });

    expect(generateTextMock).toHaveBeenCalledTimes(1);
    expect(await db.select().from(aiUsageLogs).where(eq(aiUsageLogs.userId, userId))).toMatchObject([{ keySource: 'user_key' }]);
    await expectNothingCharged();
  });

  it.each(Object.keys(starts))('should be refused before the model when started by %s, if the key went away after the gate', async (start) => {
    keyRemoved.value = true;

    expect(await starts[start]()).toMatchObject({ success: false, error: AUTOMATION_UNRESERVED_ERROR });

    expect(generateTextMock).not.toHaveBeenCalled();
    await expectNothingCharged();
  });

  it('should go through the credit gate when its agent uses a model the key does not serve', async () => {
    await db.update(pages).set({ aiProvider: 'glm', aiModel: 'glm-5.4' }).where(eq(pages.id, agentId));

    const result = await run('cron');

    // This drive has no wallet of its own, so the gate refuses: the reason is the wallet, not a run left unreserved
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('AI credit gate denied') });
    expect(result.error).not.toBe(AUTOMATION_UNRESERVED_ERROR);
    expect(generateTextMock).not.toHaveBeenCalled();
    await expectNothingCharged();
  });
});

describe('the daily limit on page webhook runs that use the owner\'s own key', () => {
  const webhook = () => starts['a page webhook']();
  /** The day's recorded cost that leaves room for exactly `runs` more. */
  const roomFor = (runs: number) => WEBHOOK_DAILY_EXPOSURE_CAP_CENTS - runs * CREDIT_HOLD_ESTIMATE_CENTS;
  const spent = (cents: number | null, overrides: Partial<typeof aiUsageLogs.$inferInsert> = {}) =>
    db.insert(aiUsageLogs).values({
      userId, provider: 'openrouter', model: 'anthropic/claude-haiku-5.5', source: 'chat', keySource: 'user_key', totalTokens: 1_000,
      cost: cents === null ? null : dollarsFromCents(cents), timestamp: new Date(), ...overrides,
    });
  const refused = { success: false, error: expect.stringContaining('daily_cap_exceeded') };

  it('should run while the day has room for the estimate', async () => {
    await spent(roomFor(1));
    expect(await webhook()).toMatchObject({ success: true });
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  it('should refuse before the model once the estimate no longer fits', async () => {
    await spent(roomFor(1) + 1);
    expect(await webhook()).toMatchObject(refused);
    expect(generateTextMock).not.toHaveBeenCalled();
    await expectNothingCharged();
  });

  it('should stop a burst at the limit while none of its runs has a recorded cost', async () => {
    await spent(roomFor(2));
    let finish = (): void => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const answer = await generateTextMock();
    generateTextMock.mockClear();
    generateTextMock.mockImplementation(() => finished.then(() => answer));

    const results: WorkflowExecutionResult[] = [];
    const burst = Array.from({ length: 5 }, () => webhook().then((result) => { results.push(result); }));
    try {
      await vi.waitFor(() => {
        expect(results).toHaveLength(3);
        expect(generateTextMock).toHaveBeenCalledTimes(2);
      }, { timeout: 15_000 });
      for (const result of results) expect(result).toMatchObject(refused);
    } finally {
      finish();
      await Promise.all(burst);
    }
    expect(results.filter((result) => result.success)).toHaveLength(2);
    expect(generateTextMock).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('should not count yesterday, nor what PageSpace\'s own key cost', async () => {
    await spent(WEBHOOK_DAILY_EXPOSURE_CAP_CENTS, { timestamp: new Date(startOfUtcDay(new Date()).getTime() - 1_000) });
    await spent(WEBHOOK_DAILY_EXPOSURE_CAP_CENTS, { keySource: 'managed' });
    expect(await webhook()).toMatchObject({ success: true });
  });

  it('should count the estimate for a call recorded without a cost', async () => {
    await spent(roomFor(1));
    await spent(null, { model: 'unpriced/model' });
    expect(await webhook()).toMatchObject(refused);
  });

  it('should share one limit between two webhooks of the same owner', async () => {
    await spent(roomFor(1));
    const usage = { inputTokens: 5_000_000, outputTokens: 500_000 };
    generateTextMock.mockResolvedValue({ ...(await generateTextMock()), totalUsage: usage });
    generateTextMock.mockClear();
    expect(await webhook()).toMatchObject({ success: true });
    expect(await webhook()).toMatchObject(refused);
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  describe('a run that crosses midnight', () => {
    const midnight = () => startOfUtcDay(new Date()).getTime();
    const crossing = async (run: Partial<typeof workflowRuns.$inferInsert>) => {
      const row = await workflow();
      await db.insert(workflowRuns).values({ workflowId: row.id, sourceTable: 'webhookTriggers', startedAt: new Date(midnight() - 60_000), ...run });
      return { source: 'workflow', automationRef: `workflow:${row.id}` } as const;
    };

    it('should count its estimate today while it goes on', async () => {
      await crossing({ status: 'running' });
      await spent(roomFor(1));
      expect(await webhook()).toMatchObject(refused);
    });

    it('should count today what it recorded today', async () => {
      const call = await crossing({ status: 'success', endedAt: new Date(midnight() + 2) });
      await spent(1, { ...call, timestamp: new Date(midnight() + 1) });
      await spent(roomFor(1));
      expect(await webhook()).toMatchObject(refused);
    });

    it('should leave with yesterday what it recorded yesterday', async () => {
      const call = await crossing({ status: 'success', endedAt: new Date(midnight() + 2) });
      await spent(WEBHOOK_DAILY_EXPOSURE_CAP_CENTS, { ...call, timestamp: new Date(midnight() - 1_000) });
      await spent(roomFor(1));
      expect(await webhook()).toMatchObject({ success: true });
    });

    it('should count its estimate today when it was cut off', async () => {
      await crossing({ status: 'error', error: STUCK_RUN_ERROR, endedAt: new Date(midnight() + 2) });
      await spent(roomFor(1));
      expect(await webhook()).toMatchObject(refused);
    });
  });

  const answered = (statusCode: number) => Object.assign(new Error('refused'), { statusCode, responseBody: '{"error":{"message":"refused"}}' });
  const usageRows = () => db.select().from(aiUsageLogs).where(and(eq(aiUsageLogs.userId, userId), eq(aiUsageLogs.source, 'workflow')));

  it('should not count runs refused before the model, so a fixed key works at once', async () => {
    await spent(roomFor(1));
    const works = await generateTextMock();
    generateTextMock.mockRejectedValue(answered(401));
    for (let i = 0; i < 3; i += 1) expect(await webhook()).toMatchObject({ success: false, error: expect.not.stringContaining('daily_cap_exceeded') });
    expect(await usageRows()).toEqual([]);

    generateTextMock.mockResolvedValue(works);
    expect(await webhook()).toMatchObject({ success: true });
  });

  it('should count the estimate for a call that failed but may have been billed', async () => {
    await spent(roomFor(1));
    generateTextMock.mockRejectedValue(answered(502));
    expect(await webhook()).toMatchObject({ success: false });
    expect(await usageRows()).toMatchObject([{ keySource: 'user_key', success: false, totalTokens: 0 }]);
    expect(await webhook()).toMatchObject(refused);
    await expectNothingCharged();
  });

  const round = { usage: { inputTokens: 10_000, outputTokens: 1_000 } };
  const failsAfterTwoRounds = (error: Error) => async ({ onStepFinish }: { onStepFinish: (step: typeof round) => void }) => {
    onStepFinish(round);
    onStepFinish(round);
    throw error;
  };
  const twoRounds = { keySource: 'user_key', success: false, inputTokens: 20_000, outputTokens: 2_000 };
  const callWithoutTokens = { keySource: 'user_key', success: false, totalTokens: 0 };
  const byTokens = <T extends { totalTokens: number | null }>(rows: T[]) => [...rows].sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0));

  it('should count the rounds a run finished before it was refused, by their cost', async () => {
    generateTextMock.mockImplementation(failsAfterTwoRounds(answered(401)));
    expect(await webhook()).toMatchObject({ success: false });
    const rows = await usageRows();
    expect(rows).toMatchObject([twoRounds]);
    expect(rows[0].cost).toBeGreaterThan(0);
    await expectNothingCharged();
  });

  it.each([['a 502', answered(502)], ['a 408', answered(408)], ['a lost answer', new Error('socket closed')]])('should count the estimate for the last call as well when it ended in %s', async (_name, error) => {
    await spent(roomFor(1));
    generateTextMock.mockImplementation(failsAfterTwoRounds(error));
    expect(await webhook()).toMatchObject({ success: false });
    expect(byTokens(await usageRows())).toMatchObject([twoRounds, callWithoutTokens]);
    expect(await webhook()).toMatchObject(refused);
    await expectNothingCharged();
  });

  it('should count what a consulted agent spent before it failed, while the run goes on and succeeds', async () => {
    await spent(roomFor(1));
    const helper = await factories.createPage(driveId, { title: 'Helper', type: 'AI_CHAT', aiProvider: 'anthropic', aiModel: 'anthropic/claude-haiku-5.5', enabledTools: ['read_page'] });
    // The run's agent reaches the helper as a member of their drive
    await db.insert(driveAgentMembers).values({ driveId, agentPageId: agentId, role: 'MEMBER', addedBy: userId });
    const answer = await generateTextMock();
    generateTextMock.mockClear();
    let consulted: unknown;
    generateTextMock
      .mockImplementationOnce(async ({ experimental_context }: { experimental_context: ToolExecutionContext }) => {
        consulted = await executeAskAgent({ agentPath: '/Helper', agentId: helper.id, question: 'What failed?' }, { toolCallId: 'ask', messages: [], experimental_context });
        return answer;
      })
      .mockImplementationOnce(failsAfterTwoRounds(answered(502)));

    expect(await webhook()).toMatchObject({ success: true });
    expect(consulted).toMatchObject({ success: false, error: expect.stringContaining('refused') });
    expect(generateTextMock).toHaveBeenCalledTimes(2);
    const rows = await db.select().from(aiUsageLogs).where(and(eq(aiUsageLogs.userId, userId), eq(aiUsageLogs.source, 'page_agent')));
    const automationRef = expect.stringMatching(/^workflow:/);
    expect(byTokens(rows)).toMatchObject([{ ...twoRounds, automationRef }, { ...callWithoutTokens, automationRef }]);
    expect(await webhook()).toMatchObject(refused);
    await expectNothingCharged();
  });

  it('should count the estimate for a run that was cut off, and only for page webhooks', async () => {
    await spent(roomFor(1));
    const row = await workflow();
    const [ended] = await db.insert(workflowRuns).values({ workflowId: row.id, sourceTable: 'cron', status: 'error', error: STUCK_RUN_ERROR, startedAt: new Date(), endedAt: new Date() }).returning();
    expect(await webhook()).toMatchObject({ success: true });

    await db.delete(aiUsageLogs).where(eq(aiUsageLogs.userId, userId));
    await db.delete(workflows).where(eq(workflows.id, row.id));
    const again = await workflow();
    await db.insert(workflowRuns).values({ ...ended, workflowId: again.id, sourceTable: 'webhookTriggers' });
    await spent(roomFor(1));
    expect(await webhook()).toMatchObject(refused);
  });

  it('should refuse when the day\'s cost cannot be read', async () => {
    const poolClass = Object.getPrototypeOf(pool) as { query: (...args: unknown[]) => unknown };
    const query = poolClass.query;
    const spy = vi.spyOn(poolClass, 'query').mockImplementation(function (this: unknown, ...args: unknown[]) {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
      return text.startsWith('select') && text.includes('"ai_usage_logs"') ? Promise.reject(new Error('database down')) : query.apply(this, args);
    });
    try {
      expect(await webhook()).toMatchObject({ success: false });
    } finally {
      spy.mockRestore();
    }
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it.each(Object.keys(starts).filter((start) => start !== 'a page webhook'))('should not apply to %s', async (start) => {
    await spent(WEBHOOK_DAILY_EXPOSURE_CAP_CENTS);
    expect(await starts[start]()).toMatchObject({ success: true });
  });
});
