import { test, expect } from '@playwright/test';
import { createId } from '@paralleldrive/cuid2';
import { DEFAULT_AI_MODEL, DEFAULT_AI_PROVIDER } from '@pagespace/lib/ai/model-defaults';
import { BUILTIN_AGENTS } from '@pagespace/lib/agents/builtin-agents';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages } from '@pagespace/db/schema/core';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { agentMessageDeliveries, userAgentMessagePreferences } from '@pagespace/db/schema/agent-messages';
import { cronHeaders } from '../support/sign';
import { seedUser } from '../support/db';
import { sessionPost } from '../support/http';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { imagoUser } from '../fixtures/imago.fixture';

/**
 * SLP-3.6 on the production build. The production smoke's refusal came from `pagespace agents ask` on Imago: the
 * consult route (POST /api/ai/page-agents/consult) runs an agent with only the tools its stored `enabledTools`
 * allowlist names. The first test drives exactly that route on an Imago with the pre-SLP allowlist, before and after
 * the sign-in reconcile, reading what the route offered the model from the OpenRouter stand-in.
 *
 * The second test:  an Imago provisioned before SLP-1/SLP-2 keeps an explicit
 * `enabledTools` allowlist without the wakeup and agent-message tools. After the sign-in reconcile
 * (`provisionImagoAgents`, what every sign-in runs) its dream check-in can call notify_user and the
 * owner is notified: the real signed wakeups cron → dispatch route → the turn on that Imago page →
 * the OpenRouter stand-in calling notify_user.
 */

test.use({ storageState: { cookies: [], origins: [] } });
test.setTimeout(150_000);

const mockOrigin = `http://127.0.0.1:${process.env.E2E_MOCK_OPENROUTER_PORT ?? 4998}`;
const ADDED = ['schedule_wakeup', 'watch', 'list_wakeups', 'cancel_wakeup', 'notify_user'];

type Call = { stream: boolean; tools: string[] };
async function lastOfferedTools(request: import('@playwright/test').APIRequestContext): Promise<string[]> {
  const calls = (await (await request.get(`${mockOrigin}/__calls`)).json()) as { requests: Call[] };
  const withTools = calls.requests.filter((call) => call.tools.length > 0);
  return withTools[withTools.length - 1]?.tools ?? [];
}

test('agents ask (the consult route) on an Imago with the pre-SLP allowlist: no wakeup or notify tools before the sign-in reconcile, all five after', async ({ request }) => {
  await request.post(`${mockOrigin}/__reset`);
  const user = await seedUser({ name: 'Agents-ask owner' });
  await provisionHomeDriveIfNeeded(user.userId);
  const [pointer] = await db.select().from(userBuiltinAgents).where(eq(userBuiltinAgents.userId, user.userId));
  const registry = BUILTIN_AGENTS.find((agent) => agent.key === 'imago')!.enabledTools;
  await db.update(pages).set({ enabledTools: registry.filter((tool) => !ADDED.includes(tool)) }).where(eq(pages.id, pointer.pageId));
  await db.update(userBuiltinAgents).set({ toolsVersion: 0 }).where(eq(userBuiltinAgents.userId, user.userId));

  // Before: what production saw. The run is not offered any of the five.
  const before = await sessionPost(request, '/api/ai/page-agents/consult', user, { agentId: pointer.pageId, question: 'Check back on this in an hour.' });
  expect(before.status()).toBe(200);
  const offeredBefore = await lastOfferedTools(request);
  expect(offeredBefore.length).toBeGreaterThan(0);
  for (const tool of ADDED) expect(offeredBefore).not.toContain(tool);

  // The next sign-in reconciles the stored allowlist.
  await provisionImagoAgents(user.userId);

  // After: the same route offers the model all five.
  await request.post(`${mockOrigin}/__reset`);
  const after = await sessionPost(request, '/api/ai/page-agents/consult', user, { agentId: pointer.pageId, question: 'Check back on this in an hour.' });
  expect(after.status()).toBe(200);
  const offeredAfter = await lastOfferedTools(request);
  for (const tool of ADDED) expect(offeredAfter).toContain(tool);
});

test('an existing Imago with the pre-SLP allowlist gains the tools at sign-in, and its dream check-in notifies the owner', async ({ request }) => {
  await request.post(`${mockOrigin}/__reset`);
  const user = await imagoUser('Existing Imago owner', { currentAiProvider: DEFAULT_AI_PROVIDER, currentAiModel: DEFAULT_AI_MODEL });
  await db.update(users).set({ timezone: 'UTC' }).where(eq(users.id, user.id));
  await db.insert(userAgentMessagePreferences).values({ userId: user.id, quietHoursEnabled: false });

  // The Imago as production has it: the allowlist copied from the registry before SLP-1/SLP-2.
  const [pointer] = await db.select().from(userBuiltinAgents).where(eq(userBuiltinAgents.userId, user.id));
  const registry = BUILTIN_AGENTS.find((agent) => agent.key === 'imago')!.enabledTools;
  const oldAllowlist = registry.filter((tool) => !ADDED.includes(tool));
  await db.update(pages).set({ enabledTools: oldAllowlist }).where(eq(pages.id, pointer.pageId));
  await db.update(userBuiltinAgents).set({ toolsVersion: 0 }).where(eq(userBuiltinAgents.userId, user.id));

  // The next sign-in reconciles the tools.
  const reconciled = await provisionImagoAgents(user.id);
  expect(reconciled.toolsReconciledPageIds).toEqual([pointer.pageId]);
  const [page] = await db.select({ enabledTools: pages.enabledTools }).from(pages).where(eq(pages.id, pointer.pageId));
  expect(page.enabledTools).toEqual([...oldAllowlist, ...ADDED]);

  // A dream's check-in on that Imago comes due.
  const conversationId = createId();
  await db.insert(conversations).values({
    id: conversationId, userId: user.id, type: 'page', contextId: pointer.pageId, title: 'Dream check-ins', updatedAt: new Date(),
  });
  await db.insert(agentWakeups).values({
    userId: user.id,
    agentPageId: pointer.pageId,
    conversationId,
    driveId: user.homeDriveId,
    kind: 'at',
    prompt: 'Morning check-in from last night\'s dream.\nFollow-up: Check whether the launch review agenda was written\nWhy: The launch review moved to Friday\n\nIf it is worthwhile, write the message here and call notify_user.',
    fireAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    createdBy: 'dream',
  });

  await request.post(`${mockOrigin}/__next-tool`, {
    data: { name: 'notify_user', arguments: { title: 'Launch review agenda', message: 'The launch review is Friday and its agenda is still not written.' } },
  });
  const path = '/api/cron/agent-wakeups';
  expect((await request.post(path, { headers: cronHeaders({ path }) })).status()).toBe(200);

  const deliveriesOf = () => db.select().from(agentMessageDeliveries).where(eq(agentMessageDeliveries.userId, user.id));
  await expect.poll(async () => (await deliveriesOf()).length, { timeout: 90_000 }).toBe(1);
  expect((await deliveriesOf())[0]).toMatchObject({ outcome: 'delivered', agentPageId: pointer.pageId, conversationId });

  // Let the turn finish (its reply settles) before the user and their pages are deleted.
  await expect.poll(async () => {
    const replies = await db.select({ status: messages.status }).from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'assistant')));
    return replies.length > 0 && replies.every((reply) => reply.status !== 'streaming');
  }, { timeout: 60_000 }).toBe(true);
});
