/**
 * ADR 0009 I10 against the real database: the managed mark, the usage log, the feature flag and the person's key
 * row are the rows `resolveModelKeySource` reads, so the cases a route cannot fake well are pinned here:
 * - a side question that arrives after a managed turn saved its message but before that turn's usage row exists;
 * - BYOK switched on for the person (flag and key) while a managed turn is under way.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { modelKeyManagedConversations } from '@pagespace/db/schema/model-key-history';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { createAgentAccountRepository } from '@pagespace/lib/agent-accounts/agent-account-repository';
import { MODEL_KEY_PROVIDER_SLUG } from '@pagespace/lib/agent-accounts/inference/model-key';
import type { CanonicalOrigin } from '@pagespace/lib/agent-accounts/canonical-request';

vi.mock('@/lib/agent-accounts/agent-accounts-config', () => ({ isAgentAccountsConfigured: () => true }));

import { markManagedConversation, resolveModelKeySource } from '../model-key-source';

const RUN = `mks${Date.now()}`;
const accounts = createAgentAccountRepository({ db });
const conversationIds: string[] = [];

async function person(name: string): Promise<string> {
  const id = `${RUN}_${name}`;
  await db.insert(users).values({ id, name, email: `${id}@example.test` });
  return id;
}

async function turnBYOKOn(userId: string): Promise<void> {
  await db.insert(featureFlagUserOverrides).values({ flagKey: 'byok_model_key', userId, enabled: true }).onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled: true } });
  const row = await accounts.insert({
    draft: { kind: 'api_key', name: 'OpenRouter', allowedOrigins: ['https://openrouter.ai:443' as CanonicalOrigin], acknowledgment: 'dedicated_agent_account', providerSlug: MODEL_KEY_PROVIDER_SLUG },
    owner: { kind: 'user', userId },
    tenantId: `user:${userId}` as TenantId,
    approvalPolicy: null,
  });
  await accounts.setCredentialVersion({ id: row.id, version: 1 });
}

function conversation(): string {
  const id = createId();
  conversationIds.push(id);
  return id;
}

const decide = (userId: string, conversationId: string) => resolveModelKeySource({ userId, provider: 'openrouter', driveId: null, conversationId });

beforeAll(async () => {
  await db.select({ id: users.id }).from(users).limit(1);
});

afterAll(async () => {
  if (conversationIds.length > 0) await db.delete(modelKeyManagedConversations).where(inArray(modelKeyManagedConversations.conversationId, conversationIds));
  await db.delete(users).where(inArray(users.id, [`${RUN}_side`, `${RUN}_mid`]));
});

describe('resolveModelKeySource against the real database (ADR 0009 I10)', () => {
  it('given a side question after a managed turn saved its message but before its usage row exists, should stay on PageSpace\'s key', async () => {
    const userId = await person('side');
    await turnBYOKOn(userId);
    const managedTurn = conversation();
    // What a managed turn does before it saves its message; its usage row is written only when the model answers.
    await markManagedConversation(managedTurn);
    const untouched = conversation();
    expect({ sideQuestion: (await decide(userId, managedTurn)).source, otherConversation: (await decide(userId, untouched)).source }).toEqual({
      sideQuestion: 'managed',
      otherConversation: 'user_key',
    });
  });

  it('given BYOK switched on for the person while a managed turn is under way, should keep that conversation on PageSpace\'s key', async () => {
    const userId = await person('mid');
    const turn = conversation();
    const atStart = await decide(userId, turn);
    await markManagedConversation(turn);
    // An admin turns the preview on for them and they save a key, mid-turn.
    await turnBYOKOn(userId);
    const fresh = conversation();
    const marked = await db.select().from(modelKeyManagedConversations).where(eq(modelKeyManagedConversations.conversationId, turn));
    expect({ atStart: atStart.source, marked: marked.length, sameConversation: (await decide(userId, turn)).source, newConversation: (await decide(userId, fresh)).source }).toEqual({
      atStart: 'managed',
      marked: 1,
      sameConversation: 'managed',
      newConversation: 'user_key',
    });
  });
});
