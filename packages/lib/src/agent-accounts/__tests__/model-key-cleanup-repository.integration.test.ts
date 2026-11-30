/**
 * `model_key_cleanup_refs` against the real database (ADR 0009): the reference outlives the account row and its
 * owner (no foreign key), and the sweep's listing pages through it oldest first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { agentAccounts, type TenantId } from '@pagespace/db/schema/agent-accounts';
import { modelKeyCleanupRefs } from '@pagespace/db/schema/model-key-history';
import { requireDb } from '@pagespace/db/test/require-db';
import type { CanonicalOrigin } from '../canonical-request';
import { createAgentAccountRepository } from '../agent-account-repository';
import { createModelKeyCleanupRepository } from '../model-key-cleanup-repository';

const RUN = `mkcleanup${Date.now()}`;
const accounts = createAgentAccountRepository({ db });
const refs = createModelKeyCleanupRepository({ db });
const recorded: string[] = [];

beforeAll(async () => {
  try {
    await db.execute(sql`SELECT 1`);
  } catch (error) {
    requireDb('model-key-cleanup-repository.integration.test.ts', error);
  }
});

afterAll(async () => {
  if (recorded.length > 0) await db.delete(modelKeyCleanupRefs).where(inArray(modelKeyCleanupRefs.accountId, recorded));
});

async function record(accountId: string, tenantId: string, ageMs: number): Promise<void> {
  recorded.push(accountId);
  await refs.record({ accountId, tenantId, kind: 'api_key' });
  await db.update(modelKeyCleanupRefs).set({ recordedAt: new Date(Date.now() - ageMs) }).where(eq(modelKeyCleanupRefs.accountId, accountId));
}

describe('createModelKeyCleanupRepository — against the real database', () => {
  it('given the person deleted after the ref was recorded, should keep the ref though their account row cascaded away', async () => {
    const userId = `${RUN}_gone`;
    await db.insert(users).values({ id: userId, name: 'gone', email: `${userId}@example.test` });
    const tenantId = `user:${userId}` as TenantId;
    const row = await accounts.insert({
      draft: { kind: 'api_key', name: 'OpenRouter', allowedOrigins: ['https://openrouter.ai:443' as CanonicalOrigin], acknowledgment: 'dedicated_agent_account', providerSlug: 'openrouter-model-key' },
      owner: { kind: 'user', userId },
      tenantId,
      approvalPolicy: null,
    });
    await record(row.id, tenantId, 0);
    await db.delete(users).where(eq(users.id, userId));
    const accountLeft = await db.select().from(agentAccounts).where(eq(agentAccounts.id, row.id));
    const refLeft = await db.select().from(modelKeyCleanupRefs).where(eq(modelKeyCleanupRefs.accountId, row.id));
    expect({ accountLeft: accountLeft.length, refLeft: refLeft.map((r) => ({ accountId: r.accountId, tenantId: r.tenantId, kind: r.kind })) }).toEqual({
      accountLeft: 0,
      refLeft: [{ accountId: row.id, tenantId, kind: 'api_key' }],
    });
  });

  it('given a ref recorded again, should refresh its time: the grace period counts from the latest write sent', async () => {
    const accountId = `${RUN}_again`;
    await record(accountId, 'user:again', 3 * 3_600_000);
    const [before] = await db.select().from(modelKeyCleanupRefs).where(eq(modelKeyCleanupRefs.accountId, accountId));
    await refs.record({ accountId, tenantId: 'user:again', kind: 'api_key' });
    const [after] = await db.select().from(modelKeyCleanupRefs).where(eq(modelKeyCleanupRefs.accountId, accountId));
    expect({ refreshed: after!.recordedAt.getTime() > before!.recordedAt.getTime() + 3_000_000, rows: [after!.tenantId, after!.kind] }).toEqual({ refreshed: true, rows: ['user:again', 'api_key'] });
  });

  it('given a ref fenced by the sweep, should no longer admit its write, and a later record must not reopen it', async () => {
    const accountId = `${RUN}_fence`;
    await record(accountId, 'user:fence', 0);
    const openAtFirst = await refs.admitsWrite(accountId);
    await refs.fence(accountId);
    await refs.fence(accountId);
    const afterFence = await refs.admitsWrite(accountId);
    await refs.record({ accountId, tenantId: 'user:fence', kind: 'api_key' });
    const afterRecord = await refs.admitsWrite(accountId);
    const unknown = await refs.admitsWrite(`${RUN}_never`);
    expect({ openAtFirst, afterFence, afterRecord, unknown }).toEqual({ openAtFirst: true, afterFence: false, afterRecord: false, unknown: false });
  });

  it('given refs of several ages, should list only those due, oldest first, page past a cursor, and clear one', async () => {
    const [older, old, fresh] = [`${RUN}_older`, `${RUN}_old`, `${RUN}_fresh`];
    await record(older, 'user:a', 3 * 3_600_000);
    await record(old, 'user:b', 2 * 3_600_000);
    await record(fresh, 'user:c', 60_000);
    const mine = new Set([older, old, fresh]);
    const cutoff = Date.now() - 3_600_000;
    const due = (await refs.listDue({ recordedBefore: cutoff, after: null, limit: 10_000 })).filter((r) => mine.has(r.accountId));
    const pastOlder = (await refs.listDue({ recordedBefore: cutoff, after: { recordedAt: due[0]!.recordedAt, accountId: older }, limit: 10_000 })).filter((r) => mine.has(r.accountId));
    await refs.clear(older);
    const afterClear = (await refs.listDue({ recordedBefore: cutoff, after: null, limit: 10_000 })).filter((r) => mine.has(r.accountId));
    expect({ due: due.map((r) => r.accountId), pastOlder: pastOlder.map((r) => r.accountId), afterClear: afterClear.map((r) => r.accountId) }).toEqual({
      due: [older, old],
      pastOlder: [old],
      afterClear: [old],
    });
  });
});
