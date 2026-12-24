import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const { where, driveIds, permissions, authenticate } = vi.hoisted(() => ({
  where: vi.fn(),
  driveIds: vi.fn(),
  permissions: vi.fn(),
  authenticate: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: authenticate,
  isAuthError: (result: object) => 'error' in result,
  getPrincipalDriveIds: driveIds,
  getPrincipalBatchPagePermissions: permissions,
}));
vi.mock('@pagespace/db/db', () => ({ db: { select: () => ({ from: () => ({ where }) }) } }));
vi.mock('@pagespace/db/operators', () => ({ and: vi.fn(), eq: vi.fn(), inArray: vi.fn(), isNotNull: vi.fn() }));
vi.mock('@pagespace/db/schema/core', () => ({ pages: {} }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn() } } }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

import { GET } from '../route';

const request = () => new Request('https://example.com/api/ai/page-agents/orb-colors');

describe('GET /api/ai/page-agents/orb-colors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authenticate.mockResolvedValue({ userId: 'u1', tokenType: 'session' });
    driveIds.mockResolvedValue(['d1']);
    permissions.mockResolvedValue(new Map());
  });

  it('refuses an unauthenticated request', async () => {
    authenticate.mockResolvedValue({ error: NextResponse.json({}, { status: 401 }) });
    expect((await GET(request())).status).toBe(401);
    expect(where).not.toHaveBeenCalled();
  });

  it('names only the agents the viewer can see', async () => {
    where.mockResolvedValue([{ id: 'a1', orbColor: 'teal' }, { id: 'hidden', orbColor: 'red' }]);
    permissions.mockResolvedValue(new Map([['a1', { canView: true }], ['hidden', { canView: false }]]));
    expect(await (await GET(request())).json()).toEqual({ colors: { a1: 'teal' } });
  });

  it('asks the database nothing for a viewer with no drives', async () => {
    driveIds.mockResolvedValue([]);
    expect(await (await GET(request())).json()).toEqual({ colors: {} });
    expect(where).not.toHaveBeenCalled();
  });

  it('answers 500 when the read fails', async () => {
    where.mockRejectedValue(new Error('down'));
    expect((await GET(request())).status).toBe(500);
  });
});
