/** GET /api/onboarding/invitation: who added the caller to a drive (ONB-2.7). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const invitation = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: (result: object) => 'error' in result,
}));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { error: vi.fn() } } }));
vi.mock('@pagespace/lib/onboarding/drive-invitation', () => ({ getDriveInvitation: invitation }));

import { GET } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';

type Auth = Awaited<ReturnType<typeof authenticateRequestWithOptions>>;
const get = (query: string) => GET(new Request(`http://localhost/api/onboarding/invitation${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'u1' } as Auth);
});

describe('GET /api/onboarding/invitation', () => {
  it("should answer from the caller's own membership", async () => {
    invitation.mockResolvedValue({ invitedBy: 'Dana' });
    expect(await (await get('?driveId=d1')).json()).toEqual({ invitation: { invitedBy: 'Dana' } });
    expect(invitation).toHaveBeenCalledWith('u1', 'd1');
  });

  it('given no drive, should answer 400', async () => {
    expect((await get('')).status).toBe(400);
  });

  it('given nobody signed in, should refuse and read nothing', async () => {
    vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ error: NextResponse.json({}, { status: 401 }) } as Auth);
    expect((await get('?driveId=d1')).status).toBe(401);
    expect(invitation).not.toHaveBeenCalled();
  });
});
