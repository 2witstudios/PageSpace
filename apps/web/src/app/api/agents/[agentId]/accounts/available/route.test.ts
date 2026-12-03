import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: (value: object) => 'error' in value,
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: vi.fn() }));

import { authenticateRequestWithOptions } from '@/lib/auth';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { GET } from './route';

const authenticate = vi.mocked(authenticateRequestWithOptions);
const authority = vi.mocked(getAccountAuthority);
const listAccounts = vi.fn();
const get = () => GET(new Request('http://localhost/api/agents/imago/accounts/available'), { params: Promise.resolve({ agentId: 'imago' }) });

beforeEach(() => {
  vi.resetAllMocks();
  authenticate.mockResolvedValue({ userId: 'owner', tokenType: 'session', sessionId: 's1', tokenVersion: 0, role: 'user', adminRoleVersion: 0 });
  authority.mockReturnValue({ listAccounts } as unknown as NonNullable<ReturnType<typeof getAccountAuthority>>);
});

describe('GET Imago credential inventory', () => {
  it('requires session authentication before reading the page accounts', async () => {
    authenticate.mockResolvedValue({ error: new NextResponse(null, { status: 401 }) });
    expect((await get()).status).toBe(401);
    expect(authenticate).toHaveBeenCalledWith(expect.any(Request), { allow: ['session'] });
    expect(listAccounts).not.toHaveBeenCalled();
  });

  it('returns 403 when the caller does not own the built-in assistant', async () => {
    listAccounts.mockResolvedValue(null);
    expect((await get()).status).toBe(403);
  });

  it('returns only uncached inventory metadata for the authorized assistant', async () => {
    const metadata = { id: 'c1', name: 'Calendar', ownerKind: 'user', allowedOrigins: ['https://www.googleapis.com:443'] };
    listAccounts.mockResolvedValue([{ ...metadata, kind: 'oauth2', providerSlug: 'google', loginName: 'hidden', credentialVersion: 2 }]);
    const response = await get();
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ configured: true, accounts: [metadata] });
    expect(listAccounts).toHaveBeenCalledWith({ actor: expect.objectContaining({ userId: 'owner' }), owner: { kind: 'imago', agentPageId: 'imago' } });
  });
});
