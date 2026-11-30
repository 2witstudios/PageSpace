/**
 * Admin feature flags. Pinned here: only an admin reaches them; only flags code defines are accepted; a
 * per-person setting is written for an existing person and audited with who changed it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const { mockVerifyAdminAuth, mockRepo, mockAudit, mockUserLookup } = vi.hoisted(() => ({
  mockVerifyAdminAuth: vi.fn(),
  mockRepo: { list: vi.fn(), setDefault: vi.fn(), listOverrides: vi.fn(), setOverride: vi.fn(), removeOverride: vi.fn() },
  mockAudit: vi.fn(),
  mockUserLookup: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  withAdminAuth: <T>(handler: (user: unknown, request: Request, context: T) => Promise<Response>) => async (request: Request, context: T) => {
    const resolved = await mockVerifyAdminAuth(request);
    if (resolved instanceof NextResponse) return resolved;
    return handler(resolved, request, context);
  },
}));
vi.mock('@pagespace/lib/feature-flags/feature-flag-repository', () => ({ createFeatureFlagRepository: () => mockRepo }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: mockAudit }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn(), info: vi.fn() } } }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: () => false }));
vi.mock('@pagespace/db/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: mockUserLookup }) }) }) },
}));

import { GET, PATCH } from '../route';
import { PUT, DELETE } from '../[key]/users/[userId]/route';

const admin = { id: 'admin_1', role: 'admin' };
const json = (method: string, body?: unknown) => new Request('http://localhost/api/admin/feature-flags', { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (key: string, userId: string) => ({ params: Promise.resolve({ key, userId }) });

beforeEach(() => {
  vi.clearAllMocks();
  mockVerifyAdminAuth.mockResolvedValue(admin);
  mockUserLookup.mockResolvedValue([{ id: 'user_1' }]);
  mockRepo.list.mockResolvedValue([{ key: 'byok_model_key', enabledByDefault: false, updatedAt: null, userOverrideCount: 2 }]);
  mockRepo.removeOverride.mockResolvedValue(true);
});

describe('GET /api/admin/feature-flags', () => {
  it('given an admin, should list each flag with its label and default', async () => {
    const body = await (await GET(json('GET'))).json();
    expect(body.flags.map((flag: { key: string; enabledByDefault: boolean; userOverrideCount: number; unavailableHere: boolean }) => [flag.key, flag.enabledByDefault, flag.userOverrideCount, flag.unavailableHere])).toEqual([['byok_model_key', false, 2, false]]);
  });

  it('given someone who is not an admin, should refuse', async () => {
    mockVerifyAdminAuth.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect((await GET(json('GET'))).status).toBe(403);
  });
});

describe('PATCH /api/admin/feature-flags', () => {
  it('given a defined flag, should set its default and audit it', async () => {
    const response = await PATCH(json('PATCH', { key: 'byok_model_key', enabledByDefault: true }));
    expect([response.status, mockRepo.setDefault.mock.calls[0]?.[0], mockAudit.mock.calls[0]?.[1]?.resourceId]).toEqual([200, { flag: 'byok_model_key', enabled: true, adminUserId: 'admin_1' }, 'byok_model_key']);
  });

  it('given a key code does not define, should refuse and write nothing', async () => {
    const response = await PATCH(json('PATCH', { key: 'make_everyone_admin', enabledByDefault: true }));
    expect([response.status, mockRepo.setDefault.mock.calls.length]).toEqual([400, 0]);
  });
});

describe('PUT/DELETE /api/admin/feature-flags/[key]/users/[userId]', () => {
  it('given an existing person, should turn the flag on for them and audit who did it', async () => {
    const response = await PUT(json('PUT', { enabled: true }), ctx('byok_model_key', 'user_1'));
    expect([response.status, mockRepo.setOverride.mock.calls[0]?.[0], mockAudit.mock.calls[0]?.[1]?.details?.targetUserId]).toEqual([200, { flag: 'byok_model_key', userId: 'user_1', enabled: true, adminUserId: 'admin_1' }, 'user_1']);
  });

  it('given a person who does not exist, should answer 404 and write nothing', async () => {
    mockUserLookup.mockResolvedValue([]);
    const response = await PUT(json('PUT', { enabled: true }), ctx('byok_model_key', 'ghost'));
    expect([response.status, mockRepo.setOverride.mock.calls.length]).toEqual([404, 0]);
  });

  it('given an unknown flag, should answer 404', async () => {
    expect((await PUT(json('PUT', { enabled: true }), ctx('nope', 'user_1'))).status).toBe(404);
  });

  it('given a person with a setting, should clear it so they follow the default', async () => {
    const response = await DELETE(json('DELETE'), ctx('byok_model_key', 'user_1'));
    expect([response.status, mockRepo.removeOverride.mock.calls[0]?.[0]]).toEqual([200, { flag: 'byok_model_key', userId: 'user_1' }]);
  });
});
