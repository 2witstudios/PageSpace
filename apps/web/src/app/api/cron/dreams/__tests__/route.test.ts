import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import type { DreamCandidate } from '@/lib/dreams/dream-schedule';

const mocks = vi.hoisted(() => ({
  validate: vi.fn(),
  load: vi.fn(),
  runDream: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: mocks.validate }));
vi.mock('@/lib/dreams/dream-candidates', () => ({ loadDreamCandidates: mocks.load }));
vi.mock('@/lib/dreams/dream-service', () => ({ runDream: mocks.runDream }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: mocks.captureMessage }));

import { POST } from '../route';

const HOUR = 60 * 60 * 1000;

function candidate(agentPageId: string, overrides: Partial<DreamCandidate> = {}): DreamCandidate {
  const now = Date.now();
  return {
    agentPageId,
    ownerId: `owner-${agentPageId}`,
    timezone: null,
    ownerLastActiveAt: new Date(now - 6 * HOUR),
    lastDreamStartedAt: null,
    lastSucceededDreamStartedAt: null,
    lastAgentActivityAt: new Date(now - 7 * HOUR),
    memoryAvailable: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T03:30:00Z'));
  mocks.validate.mockReturnValue(null);
  mocks.runDream.mockResolvedValue({ status: 'succeeded' });
});

describe('POST /api/cron/dreams', () => {
  it('refuses an unsigned request before reading anything', async () => {
    mocks.validate.mockReturnValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    const response = await POST(new Request('http://web/api/cron/dreams', { method: 'POST' }));
    expect(response.status).toBe(401);
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('dreams only the selected candidates, as scheduled dreams, and reports the outcomes', async () => {
    mocks.load.mockResolvedValue([
      candidate('due'),
      candidate('daytime', { timezone: 'Asia/Tokyo' }),
      candidate('free', { memoryAvailable: false }),
      candidate('skips'),
    ]);
    mocks.runDream.mockImplementation(async ({ agentPageId }: { agentPageId: string }) => ({
      status: agentPageId === 'skips' ? 'skipped' : 'succeeded',
    }));

    const response = await POST(new Request('http://web/api/cron/dreams', { method: 'POST' }));
    const body = await response.json();

    expect(mocks.runDream.mock.calls.map(([input]) => input)).toEqual([
      { agentPageId: 'due', ownerId: 'owner-due', trigger: 'scheduled' },
      { agentPageId: 'skips', ownerId: 'owner-skips', trigger: 'scheduled' },
    ]);
    expect(body).toMatchObject({ candidates: 4, due: 2, succeeded: 1, skipped: 1, failed: 0 });
  });

  it('keeps going when one dream throws', async () => {
    mocks.load.mockResolvedValue([candidate('a'), candidate('b')]);
    mocks.runDream.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ status: 'succeeded' });

    const body = await (await POST(new Request('http://web/api/cron/dreams', { method: 'POST' }))).json();
    expect(body).toMatchObject({ succeeded: 1, failed: 1 });
  });

  it('runs several dreams at once, never more than the pool size', async () => {
    mocks.load.mockResolvedValue(Array.from({ length: 10 }, (_, i) => candidate(`a${i}`)));
    let inFlight = 0;
    let peak = 0;
    mocks.runDream.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight--;
      return { status: 'succeeded' };
    });

    const body = await (await POST(new Request('http://web/api/cron/dreams', { method: 'POST' }))).json();
    expect(body.succeeded).toBe(10);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(6);
  });

  it('stops starting dreams past its time budget, reports them deferred and alerts', async () => {
    mocks.load.mockResolvedValue(Array.from({ length: 12 }, (_, i) => candidate(`b${i}`)));
    mocks.runDream.mockImplementation(async () => {
      vi.setSystemTime(new Date(Date.now() + 46 * 60 * 1000));
      return { status: 'succeeded' };
    });

    const body = await (await POST(new Request('http://web/api/cron/dreams', { method: 'POST' }))).json();
    expect(body.deferred).toBeGreaterThan(0);
    expect(body.succeeded + body.deferred).toBe(12);
    expect(mocks.captureMessage).toHaveBeenCalledWith(expect.stringContaining('deferred'), expect.objectContaining({ fingerprint: ['dreams-cron', 'deferred'] }));
  });
});
