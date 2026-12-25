/**
 * Desktop sign-in claim (Postgres) integration tests.
 *
 * Exercises claimDesktopSignin against a real database (see
 * scripts/test-with-db.sh). Requires DATABASE_URL to point at a running
 * Postgres with migrations applied. The route tests mock this helper; these
 * tests cover the helper itself against auth_handoff_tokens.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { authHandoffTokens } from '@pagespace/db/schema/auth-handoff-tokens';
import { claimDesktopSignin } from '../desktop-signin-claim';
import { hashToken } from '../token-utils';
import { requireDb } from '@pagespace/db/test/require-db';

const CLAIM_KIND = 'desktop-signin-claim';
let dbAvailable = false;

async function clearTable() {
  await db.delete(authHandoffTokens).where(eq(authHandoffTokens.kind, CLAIM_KIND));
}

describe('desktop-signin-claim (Postgres-backed auth_handoff_tokens)', () => {
  beforeAll(async () => {
    try {
      await db.select().from(authHandoffTokens).limit(1);
      dbAvailable = true;
    } catch (error) {
      requireDb('desktop-signin-claim.integration.test.ts', error);
      dbAvailable = false;
    }
  });

  beforeEach(async () => {
    if (dbAvailable) await clearTable();
  });

  afterAll(async () => {
    if (dbAvailable) await clearTable();
  });

  it('claims a nonce and stores a row keyed by the hashed nonce with kind=desktop-signin-claim', async () => {
    if (!dbAvailable) return;
    const nonce = 'login-nonce-1';

    expect(await claimDesktopSignin(nonce)).toBe(true);

    const rows = await db
      .select()
      .from(authHandoffTokens)
      .where(eq(authHandoffTokens.tokenHash, hashToken(nonce)));
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe(CLAIM_KIND);
    // TTL outlasts the signed OAuth state's 10-minute lifetime.
    expect(rows[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60 * 1000);
  });

  it('returns true the first time and false the second time for the same nonce', async () => {
    if (!dbAvailable) return;
    const nonce = 'login-nonce-2';
    expect(await claimDesktopSignin(nonce)).toBe(true);
    expect(await claimDesktopSignin(nonce)).toBe(false);
  });

  it('lets exactly one of two concurrent claims for the same nonce win', async () => {
    if (!dbAvailable) return;
    const nonce = 'login-nonce-3';
    const results = await Promise.all([
      claimDesktopSignin(nonce),
      claimDesktopSignin(nonce),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('claims distinct nonces independently', async () => {
    if (!dbAvailable) return;
    expect(await claimDesktopSignin('login-nonce-a')).toBe(true);
    expect(await claimDesktopSignin('login-nonce-b')).toBe(true);
  });

  it('returns false for a missing nonce', async () => {
    if (!dbAvailable) return;
    expect(await claimDesktopSignin('')).toBe(false);
    expect(await claimDesktopSignin(undefined)).toBe(false);
    expect(await claimDesktopSignin(null)).toBe(false);
  });

  it('returns false when the insert fails (fail-closed)', async () => {
    if (!dbAvailable) return;
    const spy = vi.spyOn(db, 'insert').mockImplementation(() => {
      throw new Error('simulated DB failure');
    });
    try {
      expect(await claimDesktopSignin('login-nonce-db-error')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
