import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  canEdit: vi.fn(),
  runDream: vi.fn(),
  manualDreamsInLastDay: vi.fn(),
  recentDreams: vi.fn(),
  agentRow: { current: null as Record<string, unknown> | null },
}));

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: mocks.authenticate,
  isAuthError: (result: { error?: unknown }) => 'error' in result,
  canPrincipalEditPage: mocks.canEdit,
}));
vi.mock('@/lib/auth/request-actor', () => ({
  actorFromAuth: (auth: { userId: string }) => ({ via: 'credential', userId: auth.userId }),
  deniedResponse: (_actor: unknown, _id: string, response: Response) => response,
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@/lib/dreams/dream-service', () => ({ runDream: mocks.runDream }));
vi.mock('@/lib/dreams/dream-status', () => ({
  DREAM_NOW_DAILY_LIMIT: 3,
  manualDreamsInLastDay: mocks.manualDreamsInLastDay,
  recentDreams: mocks.recentDreams,
}));
vi.mock('@pagespace/db/db', () => {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    limit: async () => (mocks.agentRow.current ? [mocks.agentRow.current] : []),
  };
  return { db: { select: () => chain } };
});

import { GET, POST } from '../route';

const params = { params: Promise.resolve({ pageId: 'agent-1' }) };
const request = (method: 'GET' | 'POST') => new Request('http://localhost/api/pages/agent-1/dreams', { method });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticate.mockResolvedValue({ userId: 'owner-1' });
  mocks.canEdit.mockResolvedValue(true);
  mocks.manualDreamsInLastDay.mockResolvedValue(0);
  mocks.recentDreams.mockResolvedValue([]);
  mocks.agentRow.current = {
    id: 'agent-1', type: 'AI_CHAT', isTrashed: false, driveId: 'drive-1', dreamEnabled: true,
    ownerId: 'owner-1', ownerName: 'Ada', ownerTier: 'pro',
  };
});

describe('POST /api/pages/[pageId]/dreams (Dream now)', () => {
  it('starts a dream for the owner and answers 202 as soon as it holds the agent, finishing after the response', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.runDream.mockImplementation((input: { onClaimed?: (id: string) => void }) => {
      input.onClaimed?.('d1');
      return new Promise((resolve) => { finish = resolve; });
    });

    const response = await POST(request('POST'), params);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ dreamId: 'd1', status: 'running' });
    expect(mocks.runDream).toHaveBeenCalledWith(expect.objectContaining({ agentPageId: 'agent-1', ownerId: 'owner-1', trigger: 'manual' }));
    finish({ status: 'succeeded', dreamId: 'd1', journalPageId: 'j1', memoryPageId: 'm1', followUps: [] });
  });

  it('answers with the outcome when the dream ends before it holds the agent (already dreaming)', async () => {
    mocks.runDream.mockResolvedValue({ status: 'skipped', dreamId: null, code: 'already_dreaming', message: 'A dream is already running for this agent.' });
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(409);
  });

  it('requires a CSRF-protected session', async () => {
    mocks.runDream.mockResolvedValue({ status: 'succeeded' });
    await POST(request('POST'), params);
    expect(mocks.authenticate).toHaveBeenCalledWith(expect.any(Request), { allow: ['session'], requireCSRF: true });
  });

  it('refuses someone who cannot edit the agent', async () => {
    mocks.canEdit.mockResolvedValue(false);
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(403);
    expect(mocks.runDream).not.toHaveBeenCalled();
  });

  it('refuses an editor who is not the owner of the agent\'s drive', async () => {
    mocks.authenticate.mockResolvedValue({ userId: 'editor-2' });
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('not_owner');
    expect(mocks.runDream).not.toHaveBeenCalled();
  });

  it('is limited to three a day', async () => {
    mocks.manualDreamsInLastDay.mockResolvedValue(3);
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(429);
    expect(mocks.runDream).not.toHaveBeenCalled();
  });

  it('is credit-gated: a tier without Memory is refused before any dream', async () => {
    mocks.agentRow.current = { ...mocks.agentRow.current, ownerTier: 'free' };
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(402);
    expect(mocks.runDream).not.toHaveBeenCalled();
  });

  it('answers 402 when the credit gate refuses the dream\'s model call', async () => {
    mocks.runDream.mockResolvedValue({ status: 'skipped', dreamId: 'd1', code: 'credits', message: 'There were not enough AI credits to dream.' });
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(402);
    expect((await response.json()).error).toBe('There were not enough AI credits to dream.');
  });

  it('answers 404 for a page that is not an agent', async () => {
    mocks.agentRow.current = { ...mocks.agentRow.current, type: 'DOCUMENT' };
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(404);
  });

  it('passes an authentication failure through', async () => {
    mocks.authenticate.mockResolvedValue({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) });
    const response = await POST(request('POST'), params);
    expect(response.status).toBe(401);
  });
});

describe('GET /api/pages/[pageId]/dreams', () => {
  it('returns the switch, ownership, entitlement, allowance and recent dreams', async () => {
    mocks.manualDreamsInLastDay.mockResolvedValue(1);
    mocks.recentDreams.mockResolvedValue([{ id: 'd1', status: 'succeeded' }]);

    const response = await GET(request('GET'), params);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      dreamEnabled: true,
      isOwner: true,
      ownerName: 'Ada',
      entitled: true,
      driveId: 'drive-1',
      dreamNow: { limit: 3, used: 1, remaining: 2 },
      lastDream: { id: 'd1' },
    });
  });

  it('refuses someone who cannot edit the agent', async () => {
    mocks.canEdit.mockResolvedValue(false);
    expect((await GET(request('GET'), params)).status).toBe(403);
  });
});
