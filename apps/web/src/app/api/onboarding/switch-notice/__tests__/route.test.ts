/**
 * GET/POST /api/onboarding/switch-notice: whether the one-time "PageSpace has a new
 * look" card shows, and its dismissal (IMX-1.8).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mockShould = vi.hoisted(() => vi.fn());
const mockDismiss = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result !== null && typeof result === 'object' && 'error' in result),
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: vi.fn() }));
vi.mock('@pagespace/lib/onboarding/switch-notice', () => ({
  shouldShowSwitchNotice: mockShould,
  dismissSwitchNotice: mockDismiss,
}));

import { GET, POST } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { audit } from '@pagespace/lib/audit/audit-log';

const signedIn = () =>
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
    userId: 'u1',
    tokenVersion: 0,
    tokenType: 'session',
    sessionId: 's1',
    role: 'user',
    adminRoleVersion: 0,
  } as Awaited<ReturnType<typeof authenticateRequestWithOptions>>);

const refused = () =>
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  } as Awaited<ReturnType<typeof authenticateRequestWithOptions>>);

const request = (method: 'GET' | 'POST') => new Request('http://localhost/api/onboarding/switch-notice', { method });

beforeEach(() => vi.clearAllMocks());

describe('GET /api/onboarding/switch-notice', () => {
  it('given a person who has not dismissed the card, should answer show: true for them', async () => {
    signedIn();
    mockShould.mockResolvedValue(true);
    const response = await GET(request('GET'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ show: true });
    expect(mockShould).toHaveBeenCalledWith('u1');
  });

  it('given a dismissal, should answer show: false', async () => {
    signedIn();
    mockShould.mockResolvedValue(false);
    expect(await (await GET(request('GET'))).json()).toEqual({ show: false });
  });

  it('given a session read, should not require CSRF', async () => {
    signedIn();
    mockShould.mockResolvedValue(false);
    await GET(request('GET'));
    expect(authenticateRequestWithOptions).toHaveBeenCalledWith(expect.any(Request), { allow: ['session'], requireCSRF: false });
  });

  it('given no session, should refuse without reading', async () => {
    refused();
    expect((await GET(request('GET'))).status).toBe(401);
    expect(mockShould).not.toHaveBeenCalled();
  });

  it('given a failed read, should answer 500 rather than show the card', async () => {
    signedIn();
    mockShould.mockRejectedValue(new Error('db down'));
    expect((await GET(request('GET'))).status).toBe(500);
  });
});

describe('POST /api/onboarding/switch-notice', () => {
  it('given a dismissal, should record it for the signed-in person only, with CSRF', async () => {
    signedIn();
    const response = await POST(request('POST'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mockDismiss).toHaveBeenCalledWith('u1');
    expect(authenticateRequestWithOptions).toHaveBeenCalledWith(expect.any(Request), { allow: ['session'], requireCSRF: true });
  });

  it('given a dismissal, should audit the write to the user record', async () => {
    signedIn();
    await POST(request('POST'));
    expect(audit).toHaveBeenCalledWith({ eventType: 'admin.settings.changed', userId: 'u1', resourceType: 'switch_notice' });
  });

  it('given no session, should refuse without writing', async () => {
    refused();
    expect((await POST(request('POST'))).status).toBe(401);
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('given a failed write, should answer 500', async () => {
    signedIn();
    mockDismiss.mockRejectedValue(new Error('db down'));
    expect((await POST(request('POST'))).status).toBe(500);
  });
});
