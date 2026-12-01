/**
 * ADR 0009 — /api/user/model-key. A thin adapter over the authority. Pinned here:
 * - the key a person submits reaches the authority and NEVER appears in any response (canary by value);
 * - only a person the admin enabled may store a key; anyone may remove theirs;
 * - on-prem, or without the credential plane, nothing is stored.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAuthority = vi.hoisted(() => ({ getModelKey: vi.fn(), setModelKey: vi.fn(), removeModelKey: vi.fn() }));
const mockGetAuthority = vi.hoisted(() => vi.fn());
const mockFlag = vi.hoisted(() => vi.fn());
const mockOnPrem = vi.hoisted(() => vi.fn(() => false));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in result),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: mockOnPrem }));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: mockFlag }));
vi.mock('@/lib/agent-accounts/account-authority-client', () => ({ getAccountAuthority: mockGetAuthority }));

import { GET, PUT, DELETE } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';

const CANARY = 'sk-or-v1-canary0123456789abcdef0123456789';
const account = { id: 'acct_mk', kind: 'api_key', name: 'OpenRouter model key', ownerKind: 'user', providerSlug: 'openrouter-model-key', allowedOrigins: ['https://openrouter.ai:443'], acknowledgment: 'dedicated_agent_account', status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: 1, revokedAt: null, ready: true, publicKey: null };
const req = (method: string, payload?: unknown) => new Request('http://localhost/api/user/model-key', { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'user_1', tokenVersion: 0, tokenType: 'session' as const, sessionId: 'sess_1', role: 'user' as const, adminRoleVersion: 0 });
  mockGetAuthority.mockReturnValue(mockAuthority);
  mockFlag.mockResolvedValue(true);
  mockOnPrem.mockReturnValue(false);
});

describe('PUT /api/user/model-key', () => {
  it('given an enabled person and a key, should hand it to the authority and answer 201 without it', async () => {
    mockAuthority.setModelKey.mockResolvedValue({ ok: true, account });
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    const text = await response.text();
    expect({ status: response.status, leaked: text.includes(CANARY), handed: mockAuthority.setModelKey.mock.calls[0]?.[0]?.apiKey === CANARY, shown: JSON.parse(text).key }).toEqual({
      status: 201,
      leaked: false,
      handed: true,
      shown: { id: 'acct_mk', createdAt: 1, lastUsedAt: null, status: 'active' },
    });
  });

  it('given a person the admin has not enabled, should refuse without touching the authority', async () => {
    mockFlag.mockResolvedValue(false);
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    expect([response.status, mockAuthority.setModelKey.mock.calls.length]).toEqual([403, 0]);
  });

  it('given on-prem, should refuse even with the flag on', async () => {
    mockOnPrem.mockReturnValue(true);
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    expect([response.status, mockAuthority.setModelKey.mock.calls.length]).toEqual([403, 0]);
  });

  it('given no credential plane, should answer 503 and store nothing', async () => {
    mockGetAuthority.mockReturnValue(null);
    expect((await PUT(req('PUT', { apiKey: CANARY }))).status).toBe(503);
  });

  it('given a key OpenRouter rejects, should answer 400 key_rejected', async () => {
    mockAuthority.setModelKey.mockResolvedValue({ ok: false, reason: 'key_rejected' });
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    expect([response.status, (await response.json()).error]).toEqual([400, 'key_rejected']);
  });

  it('given a refusal, should name the reason and never the key', async () => {
    mockAuthority.setModelKey.mockResolvedValue({ ok: false, reason: 'key_invalid' });
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    const text = await response.text();
    expect([response.status, text.includes(CANARY), JSON.parse(text).error]).toEqual([400, false, 'key_invalid']);
  });
});

describe('PUT /api/user/model-key, a save that partly completed or raced', () => {
  it('given a new key stored while an older one could not be revoked yet, should answer 201 with the new key and say so', async () => {
    mockAuthority.setModelKey.mockResolvedValue({ ok: false, reason: 'previous_key_active', account, verified: true });
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    expect([response.status, await response.json()]).toEqual([201, { key: { id: 'acct_mk', createdAt: 1, lastUsedAt: null, status: 'active' }, verified: true, previousKeyActive: true }]);
  });

  it('given another change of the person\'s key still running, should answer 409 so they retry', async () => {
    mockAuthority.setModelKey.mockResolvedValue({ ok: false, reason: 'conflict' });
    mockAuthority.removeModelKey.mockResolvedValue({ ok: false, reason: 'conflict' });
    expect([(await PUT(req('PUT', { apiKey: CANARY }))).status, (await DELETE(req('DELETE'))).status]).toEqual([409, 409]);
  });
});

describe('/api/user/model-key, failures are logged', () => {
  it('given a save the plane could not store, should log the reason, never the key', async () => {
    const { loggers } = await import('@pagespace/lib/logging/logger-config');
    mockAuthority.setModelKey.mockResolvedValue({ ok: false, reason: 'plane_unavailable' });
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    const body = await response.text();
    const logged = JSON.stringify(vi.mocked(loggers.api.warn).mock.calls);
    expect({ status: response.status, body: JSON.parse(body), loggedReason: logged.includes('plane_unavailable') && logged.includes('user_1'), loggedKey: logged.includes(CANARY) }).toEqual({
      status: 503,
      body: { error: 'plane_unavailable' },
      loggedReason: true,
      loggedKey: false,
    });
  });

  it('given a removal the plane refused, should log its reason', async () => {
    const { loggers } = await import('@pagespace/lib/logging/logger-config');
    mockAuthority.removeModelKey.mockResolvedValue({ ok: false, reason: 'plane_unavailable' });
    const response = await DELETE(req('DELETE'));
    const logged = JSON.stringify(vi.mocked(loggers.api.warn).mock.calls);
    expect({ status: response.status, logged: logged.includes('plane_unavailable') }).toEqual({ status: 503, logged: true });
  });

  it('given the authority throwing, should log the error and answer 500', async () => {
    const { loggers } = await import('@pagespace/lib/logging/logger-config');
    mockAuthority.setModelKey.mockRejectedValue(new Error('boom'));
    const response = await PUT(req('PUT', { apiKey: CANARY }));
    expect({ status: response.status, logged: vi.mocked(loggers.api.error).mock.calls.length }).toEqual({ status: 500, logged: 1 });
  });
});

describe('GET /api/user/model-key', () => {
  it('given an enabled person with a key, should show its metadata only', async () => {
    mockAuthority.getModelKey.mockResolvedValue(account);
    const body = await (await GET(req('GET'))).json();
    expect(body).toEqual({ enabled: true, available: true, key: { id: 'acct_mk', createdAt: 1, lastUsedAt: null, status: 'active' } });
  });

  it('given a person the admin has not enabled and no key, should say so and show no key', async () => {
    mockFlag.mockResolvedValue(false);
    mockAuthority.getModelKey.mockResolvedValue(null);
    const body = await (await GET(req('GET'))).json();
    expect(body).toEqual({ enabled: false, available: true, key: null });
  });

  it('given the flag switched off after the person added a key, should still show the key so they can remove it', async () => {
    mockFlag.mockResolvedValue(false);
    mockAuthority.getModelKey.mockResolvedValue(account);
    const body = await (await GET(req('GET'))).json();
    expect(body).toEqual({ enabled: false, available: true, key: { id: 'acct_mk', createdAt: 1, lastUsedAt: null, status: 'active' } });
  });

  it('given a person not enabled whose key cannot be read, should answer normally with no key', async () => {
    mockFlag.mockResolvedValue(false);
    mockAuthority.getModelKey.mockRejectedValue(new Error('plane down'));
    const response = await GET(req('GET'));
    expect([response.status, await response.json()]).toEqual([200, { enabled: false, available: true, key: null }]);
  });

  it('given on-prem, should read nothing', async () => {
    mockOnPrem.mockReturnValue(true);
    const body = await (await GET(req('GET'))).json();
    expect([body.key, mockAuthority.getModelKey.mock.calls.length]).toEqual([null, 0]);
  });
});

describe('DELETE /api/user/model-key', () => {
  it('given the flag switched off since, should still let the person remove their key', async () => {
    mockFlag.mockResolvedValue(false);
    mockAuthority.removeModelKey.mockResolvedValue({ ok: true, account: null });
    const response = await DELETE(req('DELETE'));
    expect([response.status, mockAuthority.removeModelKey.mock.calls.length]).toEqual([200, 1]);
  });
});
