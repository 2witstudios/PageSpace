/**
 * Slice 4 review — `browser_login` is offered only for a ready, active website login the caller can use, read
 * through the authority's own listing WITH the caller's drive-scope ceiling.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: () => null }));

import { hasUsableLoginAccount } from '../login-account-availability';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const actor = credentialActor('user_1', null);
const account = (over: Record<string, unknown>) => ({ id: 'a', kind: 'password', status: 'active', ready: true, ...over });

describe('hasUsableLoginAccount', () => {
  it('given the caller’s drive ceiling, should pass it to the listing, and count only a ready, active website login', async () => {
    const calls: unknown[] = [];
    const authority = (accounts: unknown[]) => ({ listAccounts: async (input: unknown) => (calls.push(input), accounts) }) as never;
    const actual = [
      await hasUsableLoginAccount({ actor, owner: { kind: 'agent_page', agentPageId: 'p1' }, allowedDriveIds: ['drive_1'], authority: authority([account({})]) }),
      await hasUsableLoginAccount({ actor, owner: { kind: 'user' }, authority: authority([account({ ready: false }), account({ status: 'revoked' }), account({ kind: 'api_key' })]) }),
      await hasUsableLoginAccount({ actor, owner: { kind: 'user' }, authority: null }),
    ];
    expect({ actual, ceiling: (calls[0] as { allowedDriveIds: string[] }).allowedDriveIds }).toEqual({ actual: [true, false, false], ceiling: ['drive_1'] });
  });
});
