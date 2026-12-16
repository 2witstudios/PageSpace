import { describe, it, expect } from 'vitest';
import type { MCPAuthResult, SessionAuthResult } from '../index';
import { refuseUnlessAccountLevel } from '../account-level-read';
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
