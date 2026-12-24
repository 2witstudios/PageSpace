/**
 * L2·G2 — the account reference repository against the REAL `:5433` Postgres
 * (Control Board §7.3). Pins the races it owns as single statements: the first
 * committed put (credentialVersion 0 → n once), approval consumption (one
 * grant stamps it, never two, never after expiry), revocation (policyVersion
 * bump, first revocation time kept) and the bounded lists. FAILS LOUDLY when
 * no DB is reachable (`requireDb`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { agentAccounts } from '@pagespace/db/schema/agent-accounts';
import type { TenantId } from '@pagespace/db/schema/agent-accounts';
import { requireDb } from '@pagespace/db/test/require-db';
import type { CanonicalOrigin } from '../canonical-request';
import type { GrantId, RequestDigest } from '../grant';
import { createAgentAccountRepository } from '../agent-account-repository';

const RUN = `g2repo${Date.now()}`;
const USER = `${RUN}_user`;
const OTHER = `${RUN}_other`;
const DRIVE = `${RUN}_drive`;
const PAGE = `${RUN}_page`;
const repo = createAgentAccountRepository({ db });
const draft = { kind: 'api_key' as const, name: 'Weather', allowedOrigins: ['https://api.weather.example:443' as CanonicalOrigin], acknowledgment: 'dedicated_agent_account' as const, placement: { in: 'header' as const, name: 'authorization' }, approvalPolicy: null };

beforeAll(async () => {
  try {
    await db.execute(sql`SELECT 1`);
  } catch (error) {
    requireDb('agent-account-repository.integration.test.ts', error);
  }
  await db.insert(users).values({ id: USER, name: 'repo test', email: `${RUN}@example.test` });
  await db.insert(users).values({ id: OTHER, name: 'repo test, somebody else', email: `${RUN}_other@example.test` });
  await db.insert(drives).values({ id: DRIVE, name: 'd', slug: DRIVE, ownerId: USER });
  await db.insert(pages).values({ id: PAGE, title: 'agent', type: 'AI_CHAT', driveId: DRIVE, position: 0 });
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, USER));
  await db.delete(users).where(eq(users.id, OTHER));
});

describe('createAgentAccountRepository — against the real database', () => {
  it('given an agent-page owner, should insert an unprovisioned row with the derived tenant and list it for that page only', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'agent_page', agentPageId: PAGE, driveId: DRIVE }, tenantId: `drive:${DRIVE}` as TenantId, approvalPolicy: null });
    const forPage = await repo.listForAgentPage(PAGE);
    const forUser = await repo.listForUser(USER);
    const actual = { tenant: row.tenantId, credentialVersion: row.credentialVersion, acknowledgment: row.acknowledgment, listedForPage: forPage.some((r) => r.id === row.id), listedForUser: forUser.some((r) => r.id === row.id) };
    const expected = { tenant: `drive:${DRIVE}`, credentialVersion: 0, acknowledgment: 'dedicated_agent_account', listedForPage: true, listedForUser: false };
    expect(actual).toEqual(expected);
  });

  it('given the first committed put, should move credentialVersion 0 → 1 exactly once', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    const actual = [await repo.setCredentialVersion({ id: row.id, version: 1 }), await repo.setCredentialVersion({ id: row.id, version: 2 }), (await repo.find(row.id))?.credentialVersion];
    const expected = [true, false, 1];
    expect(actual).toEqual(expected);
  });

  it('given an allow-once approval, should hand it out while open and let exactly one of two concurrent grants consume it', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    const now = Date.now();
    const { approvalId } = await repo.recordApproval({ accountId: row.id, requestDigest: 'digest_1' as RequestDigest, approvedByUserId: USER, approvedViaSessionId: 'sess_1', stepUpChallengeId: null, now, expiresAt: now + 60_000 });
    const open = await repo.openApprovals({ accountId: row.id, now });
    const results = await Promise.all([repo.consumeApproval({ approvalId, grantId: 'grant_a' as GrantId, now }), repo.consumeApproval({ approvalId, grantId: 'grant_b' as GrantId, now })]);
    const fact = await repo.findApproval(approvalId);
    const actual = { open: open.map((a) => a.approvalId), winners: results.filter(Boolean).length, stampedBy: fact !== null && ['grant_a', 'grant_b'].includes(fact.consumedByGrantId ?? ''), stillOpen: (await repo.openApprovals({ accountId: row.id, now })).length };
    const expected = { open: [approvalId], winners: 1, stampedBy: true, stillOpen: 0 };
    expect(actual).toEqual(expected);
  });

  it('given an expired approval, should neither list nor let it be consumed', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    const now = Date.now();
    const { approvalId } = await repo.recordApproval({ accountId: row.id, requestDigest: 'digest_2' as RequestDigest, approvedByUserId: USER, approvedViaSessionId: 'sess_1', stepUpChallengeId: null, now, expiresAt: now - 1 });
    const actual = { open: (await repo.openApprovals({ accountId: row.id, now })).length, consumed: await repo.consumeApproval({ approvalId, grantId: 'grant_c' as GrantId, now }) };
    const expected = { open: 0, consumed: false };
    expect(actual).toEqual(expected);
  });

  describe('recordApproval: approving once means once', () => {
    const MINUTE = 60_000;
    const setup = async () => {
      const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
      const now = Date.now();
      const approve = (over: Partial<Parameters<typeof repo.recordApproval>[0]> = {}) =>
        repo.recordApproval({ accountId: row.id, requestDigest: 'digest_once' as RequestDigest, approvedByUserId: USER, approvedViaSessionId: 'sess_1', stepUpChallengeId: null, now, expiresAt: now + 10 * MINUTE, ...over });
      const open = async (at = now) => (await repo.openApprovals({ accountId: row.id, now: at })).map((approval) => approval.approvalId);
      return { row, now, approve, open };
    };

    it('given the same request approved again while the first is open, should return the first with its expiry unchanged', async () => {
      const { now, approve, open } = await setup();
      const first = await approve();
      const again = await approve({ now: now + MINUTE, expiresAt: now + 11 * MINUTE });
      expect({ again, stored: (await repo.findApproval(first.approvalId))?.expiresAt, open: await open() }).toEqual({ again: first, stored: now + 10 * MINUTE, open: [first.approvalId] });
    });

    it('given ten clicks at once, should record one approval', async () => {
      const { approve, open } = await setup();
      const ids = new Set((await Promise.all(Array.from({ length: 10 }, () => approve()))).map((approval) => approval.approvalId));
      expect({ answers: ids.size, open: (await open()).length }).toEqual({ answers: 1, open: 1 });
    });

    it('given one made without a passkey, should not let it answer for one made with it, and should leave only the stronger one usable', async () => {
      const { row, now, approve, open } = await setup();
      const weak = await approve();
      const strong = await approve({ stepUpChallengeId: 'challenge_1' });
      const candidates = await repo.openApprovals({ accountId: row.id, now });
      const weakUsed = await repo.consumeApproval({ approvalId: weak.approvalId, grantId: 'grant_weak' as GrantId, now: now - MINUTE });
      expect({ replaced: strong.approvalId !== weak.approvalId, open: await open(), steppedUp: candidates.map((c) => c.steppedUp), weakUsed }).toEqual({ replaced: true, open: [strong.approvalId], steppedUp: [true], weakUsed: false });
    });

    it('given one made with a passkey, should reuse it, whether or not the next click has one', async () => {
      const { approve } = await setup();
      const strong = await approve({ stepUpChallengeId: 'challenge_1' });
      expect([await approve({ stepUpChallengeId: 'challenge_2' }), await approve()]).toEqual([strong, strong]);
    });

    it('given the first was used, should record a new decision', async () => {
      const { now, approve, open } = await setup();
      const first = await approve();
      await repo.consumeApproval({ approvalId: first.approvalId, grantId: 'grant_once' as GrantId, now });
      const second = await approve();
      expect({ fresh: second.approvalId !== first.approvalId, open: await open() }).toEqual({ fresh: true, open: [second.approvalId] });
    });

    it('given the first expired, should record a new decision', async () => {
      const { now, approve, open } = await setup();
      const first = await approve();
      const later = now + 11 * MINUTE;
      const second = await approve({ now: later, expiresAt: later + 10 * MINUTE });
      expect({ fresh: second.approvalId !== first.approvalId, open: await open(later) }).toEqual({ fresh: true, open: [second.approvalId] });
    });

    it('given another person, another request or another account, should not reuse', async () => {
      const { approve } = await setup();
      const elsewhere = await setup();
      const first = await approve();
      const others = [await approve({ approvedByUserId: OTHER }), await approve({ requestDigest: 'digest_other' as RequestDigest }), await elsewhere.approve()];
      expect(new Set([first, ...others].map((approval) => approval.approvalId)).size).toBe(4);
    });
  });

  it('given revocation twice, should mark it revoked, bump policyVersion each time and keep the first revocation time', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    const first = await repo.markRevoked({ id: row.id, at: 1_800_000_000_000 });
    const second = await repo.markRevoked({ id: row.id, at: 1_800_000_999_000 });
    const actual = { status: second?.status, policyVersions: [row.policyVersion, first?.policyVersion, second?.policyVersion], revokedAt: second?.revokedAt?.getTime(), upstream: second?.upstreamRevocation };
    const expected = { status: 'revoked', policyVersions: [1, 2, 3], revokedAt: 1_800_000_000_000, upstream: 'not_attempted' };
    expect(actual).toEqual(expected);
  });

  it('given the refresh worker mirroring a rotation, should advance credentialVersion only from the version it read — a stale mirror never moves it backwards (L3·G3)', async () => {
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    await repo.setCredentialVersion({ id: row.id, version: 1 });
    const actual = [
      await repo.advanceCredentialVersion({ id: row.id, from: 1, to: 2 }),
      await repo.advanceCredentialVersion({ id: row.id, from: 1, to: 2 }),
      await repo.advanceCredentialVersion({ id: row.id, from: 3, to: 1 }),
      (await repo.find(row.id))?.credentialVersion,
    ];
    const expected = [true, false, false, 2];
    expect(actual).toEqual(expected);
  });

  it('given a dead upstream grant, should move an active account to needs_reauth and never touch a revoked one (L3·G3)', async () => {
    const active = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    const revoked = await repo.insert({ draft, owner: { kind: 'user', userId: USER }, tenantId: `user:${USER}` as TenantId, approvalPolicy: null });
    await repo.markRevoked({ id: revoked.id, at: 1_800_000_000_000 });
    const actual = {
      marked: [await repo.markNeedsReauth({ id: active.id, at: 1_800_000_000_000 }), await repo.markNeedsReauth({ id: revoked.id, at: 1_800_000_000_000 })],
      statuses: [(await repo.find(active.id))?.status, (await repo.find(revoked.id))?.status],
    };
    const expected = { marked: [true, false], statuses: ['needs_reauth', 'revoked'] };
    expect(actual).toEqual(expected);
  });

  it('given a model key older than 100 of the person\'s other accounts, should list it by provider though the capped listing misses it (ADR 0009)', async () => {
    const owner = `${RUN}_many`;
    await db.insert(users).values({ id: owner, name: 'many', email: `${owner}@example.test` });
    const tenantId = `user:${owner}` as TenantId;
    const modelKey = await repo.insert({ draft: { ...draft, providerSlug: 'openrouter-model-key' }, owner: { kind: 'user', userId: owner }, tenantId, approvalPolicy: null });
    await db.update(agentAccounts).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(agentAccounts.id, modelKey.id));
    for (let i = 0; i < 100; i += 1) await repo.insert({ draft, owner: { kind: 'user', userId: owner }, tenantId, approvalPolicy: null });
    const capped = (await repo.listForUser(owner)).map((row) => row.id);
    const byProvider = (await repo.listForUserWithProvider({ userId: owner, providerSlug: 'openrouter-model-key' })).map((row) => row.id);
    await db.delete(users).where(eq(users.id, owner));
    expect({ cappedHasIt: capped.includes(modelKey.id), byProvider }).toEqual({ cappedHasIt: false, byProvider: [modelKey.id] });
  });

  it('given the owning user deleted, should cascade the accounts away', async () => {
    const other = `${RUN}_gone`;
    await db.insert(users).values({ id: other, name: 'gone', email: `${other}@example.test` });
    const row = await repo.insert({ draft, owner: { kind: 'user', userId: other }, tenantId: `user:${other}` as TenantId, approvalPolicy: null });
    await db.delete(users).where(eq(users.id, other));
    const actual = await db.select().from(agentAccounts).where(eq(agentAccounts.id, row.id));
    const expected: unknown[] = [];
    expect(actual).toEqual(expected);
  });
});
