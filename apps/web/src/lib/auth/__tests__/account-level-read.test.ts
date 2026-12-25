import { describe, it, expect } from 'vitest';
import type { MCPAuthResult, ServiceAuthResult, SessionAuthResult } from '../index';
import { isLimitedToDrives, refuseUnlessAccountLevel } from '../account-level-read';
import { driveScopedOAuthAuthResult, manageKeysScopedAuthResult } from './manage-keys-fixture';

const session: SessionAuthResult = {
  tokenType: 'session', userId: 'u1', role: 'user', tokenVersion: 0, adminRoleVersion: 0, sessionId: 's1',
};
const mcp = (allowedDriveIds: string[]): MCPAuthResult => ({
  tokenType: 'mcp', userId: 'u1', role: 'user', tokenVersion: 0, adminRoleVersion: 0, tokenId: 't1', allowedDriveIds,
});

describe('refuseUnlessAccountLevel', () => {
  it('given a signed-in session, admits it', () => {
    expect(refuseUnlessAccountLevel(session)).toBeNull();
  });

  it('given an all-drives (unscoped) key, admits it', () => {
    expect(refuseUnlessAccountLevel(mcp([]))).toBeNull();
  });

  it('given a drive-scoped key, refuses with 403 token_scope_refused', async () => {
    const refusal = refuseUnlessAccountLevel(mcp(['d1']));
    expect(refusal?.status).toBe(403);
    expect((await refusal!.json()).code).toBe('token_scope_refused');
  });

  it('given a drive-scoped OAuth token, refuses it', () => {
    expect(refuseUnlessAccountLevel(driveScopedOAuthAuthResult())?.status).toBe(403);
  });

  it('given a manage-keys-only OAuth token, refuses it (it has no content access)', () => {
    expect(refuseUnlessAccountLevel(manageKeysScopedAuthResult())?.status).toBe(403);
  });

  it('given an account-scoped OAuth token, admits it', () => {
    const account = manageKeysScopedAuthResult({
      scopes: { account: true, offlineAccess: false, drives: new Map(), manageKeys: false, allDrives: false, updateKeyId: null, activateKeyId: null, newKeyName: null },
    });
    expect(refuseUnlessAccountLevel(account)).toBeNull();
  });
});

describe('isLimitedToDrives', () => {
  const worker = (allowedDriveIds: string[]): ServiceAuthResult => ({
    tokenType: 'service', service: 'agent-dispatch', userId: 'u1', role: 'user', tokenVersion: 0, adminRoleVersion: 0, allowedDriveIds,
  });

  it('given a session, an all-drives key or a worker started without a limit, answers no', () => {
    for (const auth of [session, mcp([]), worker([])]) expect(isLimitedToDrives(auth)).toBe(false);
  });

  it('given a drive-scoped key or token, a manage-keys-only token or a worker started by one of them, answers yes', () => {
    for (const auth of [mcp(['d1']), driveScopedOAuthAuthResult(), manageKeysScopedAuthResult(), worker(['d1'])]) {
      expect(isLimitedToDrives(auth)).toBe(true);
    }
  });
});
