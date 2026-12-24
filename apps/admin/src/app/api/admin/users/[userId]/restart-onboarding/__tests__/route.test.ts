/** Admin "Start again": only an admin, only for someone the first conversation is on for, and audited. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const { verify, enabled, restart, audit } = vi.hoisted(() => ({ verify: vi.fn(), enabled: vi.fn(), restart: vi.fn(), audit: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  withAdminAuth: <T>(handler: (user: unknown, request: Request, context: T) => Promise<Response>) => async (request: Request, context: T) => {
    const resolved = await verify(request);
    return resolved instanceof NextResponse ? resolved : handler(resolved, request, context);
  },
}));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ isFeatureEnabled: enabled }));
vi.mock('@pagespace/lib/onboarding/restart-onboarding', () => ({ restartOnboarding: restart }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: audit }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn() } } }));

import { POST } from '../route';

const call = () => POST(new Request('http://localhost', { method: 'POST' }), { params: Promise.resolve({ userId: 'u1' }) });

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockResolvedValue({ id: 'admin_1' });
  enabled.mockResolvedValue(true);
  restart.mockResolvedValue(true);
});

describe('POST /api/admin/users/[userId]/restart-onboarding', () => {
  it('given the switch is on for them, should restart them and audit who did it', async () => {
    expect((await call()).status).toBe(200);
    expect(restart).toHaveBeenCalledWith('u1');
    expect(audit.mock.calls[0]?.[1]).toMatchObject({ userId: 'admin_1', details: { action: 'restart_onboarding', targetUserId: 'u1' } });
  });

  it('given the switch is off for them, should change nothing', async () => {
    enabled.mockResolvedValue(false);
    expect((await call()).status).toBe(409);
    expect(restart).not.toHaveBeenCalled();
  });

  it('given an unknown person, should answer 404', async () => {
    restart.mockResolvedValue(false);
    expect((await call()).status).toBe(404);
  });

  it('given someone who is not an admin, should refuse', async () => {
    verify.mockResolvedValue(NextResponse.json({}, { status: 403 }));
    expect((await call()).status).toBe(403);
    expect(restart).not.toHaveBeenCalled();
  });
});
