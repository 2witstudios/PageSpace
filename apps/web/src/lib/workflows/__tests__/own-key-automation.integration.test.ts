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
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { users } from '@pagespace/db/schema/auth';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { calendarTriggers } from '@pagespace/db/schema/calendar-triggers';
import { drives, pages } from '@pagespace/db/schema/core';
import { creditHolds, creditLedger } from '@pagespace/db/schema/credits';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { pageWebhooks } from '@pagespace/db/schema/page-webhooks';
import { wallets } from '@pagespace/db/schema/wallets';
import { PAGE_WEBHOOK_EVENT_TYPE, webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflows } from '@pagespace/db/schema/workflows';
import { zoomConnections } from '@pagespace/db/schema/zoom';
import { factories } from '@pagespace/db/test/factories';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import type { CanonicalOrigin } from '@pagespace/lib/agent-accounts/canonical-request';
import { MODEL_KEY_PROVIDER_SLUG } from '@pagespace/lib/agent-accounts/inference/model-key';
import { AUTOMATION_UNRESERVED_ERROR } from '@pagespace/lib/permissions/automation-ownership';
import { executeWebhookTrigger } from '@/lib/integrations/zoom/webhook-trigger-executor';
import { executePageWebhookTrigger } from '@/lib/webhooks/page-webhook-trigger-executor';
import { ensureTestDb } from '@/test/ensure-test-db';
import { executeCalendarTrigger } from '../calendar-trigger-executor';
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
  await db.delete(drives).where(eq(drives.id, driveId));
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
