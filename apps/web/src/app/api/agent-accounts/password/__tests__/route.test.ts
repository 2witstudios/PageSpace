/**
 * Slice 4 — POST /api/agent-accounts/password: a person adds a website login from their own session. Pinned:
 * the password goes to the authority (and from there to the plane) and is never echoed in an answer, an audit
 * row or a log; a malformed body never reaches the authority.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAuthority = vi.hoisted(() => ({ createPasswordAccount: vi.fn() }));
const mockLoggers = vi.hoisted(() => ({ api: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, security: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const mockAuditRequest = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in result),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: mockLoggers, logger: { child: vi.fn(() => mockLoggers.api) } }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn(), auditRequest: mockAuditRequest }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: () => false }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: () => mockAuthority }));

import { POST } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const PASSWORD = 'route-canary-pw-91c2';
const body = (overrides: Record<string, unknown> = {}) => ({
  owner: { kind: 'agent_page', agentPageId: 'page_1' },
  name: 'Shop',
  allowedOrigins: ['https://shop.example'],
  username: 'agent@shop.example',
  password: PASSWORD,
  totp: null,
  ownership: 'dedicated',
  acknowledged: false,
  ...overrides,
});
const request = (payload: unknown) => new Request('http://localhost/api/agent-accounts/password', { method: 'POST', body: JSON.stringify(payload) });
const account = { id: 'acct_1', kind: 'password', name: 'Shop', loginName: 'agent@shop.example', allowedOrigins: ['https://shop.example:443'], ready: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'user_1', tokenVersion: 0, tokenType: 'session' as const, sessionId: 'sess_1', role: 'user' as const, adminRoleVersion: 0 });
});

describe('POST /api/agent-accounts/password', () => {
  it('given a login, should hand it to the authority for the owner and answer the account without the password', async () => {
    mockAuthority.createPasswordAccount.mockResolvedValue({ ok: true, account });
    const response = await POST(request(body()));
    const text = await response.text();
    const call = mockAuthority.createPasswordAccount.mock.calls[0]?.[0];
    expect({
      status: response.status,
      actor: call?.actor,
      owner: call?.owner,
      passed: call?.input.password === PASSWORD,
      answerLeaks: text.includes(PASSWORD),
      auditLeaks: JSON.stringify(mockAuditRequest.mock.calls).includes(PASSWORD),
    }).toEqual({ status: 201, actor: credentialActor('user_1', null), owner: { kind: 'agent_page', agentPageId: 'page_1' }, passed: true, answerLeaks: false, auditLeaks: false });
  });

  it('given a refusal or a failure, should answer the reason and log nothing of the request', async () => {
    mockAuthority.createPasswordAccount.mockResolvedValueOnce({ ok: false, reason: 'password_invalid' }).mockRejectedValueOnce(new Error(`boom ${PASSWORD}`));
    const refused = await POST(request(body()));
    const failed = await POST(request(body()));
    expect({ refused: [refused.status, await refused.json()], failed: failed.status, logLeaks: JSON.stringify(mockLoggers.api.error.mock.calls).includes(PASSWORD) }).toEqual({ refused: [400, { error: 'password_invalid' }], failed: 500, logLeaks: false });
  });

  it('given a body with an unknown field, too many sites or no session principal, should refuse before the authority', async () => {
    const extra = await POST(request(body({ totpSeedEcho: true })));
    const tooMany = await POST(request(body({ allowedOrigins: Array.from({ length: 11 }, (_, i) => `https://s${i}.example`) })));
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ error: new Response(null, { status: 401 }) } as never);
    const unauthenticated = await POST(request(body()));
    expect({ statuses: [extra.status, tooMany.status, unauthenticated.status], called: mockAuthority.createPasswordAccount.mock.calls.length }).toEqual({ statuses: [400, 400, 401], called: 0 });
  });
});
