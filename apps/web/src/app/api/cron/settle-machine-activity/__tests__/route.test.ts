/** Contract tests for /api/cron/settle-machine-activity: signed first, counts out, quiet when there is nothing to do. */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockSettle, mockAudit } = vi.hoisted(() => ({ mockSettle: vi.fn(), mockAudit: vi.fn() }));

vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: vi.fn() }));
vi.mock('@pagespace/lib/services/sandbox/activity/activity-settle', () => ({ settleMachineActivitySerialized: mockSettle }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: mockAudit }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { system: { error: vi.fn() } } }));

import { GET } from '../route';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

const request = () => new Request('http://localhost:3000/api/cron/settle-machine-activity');
const counts = { processed: 2, finished: 1, chargedSeconds: 60, alreadyPaidSeconds: 5, withoutPayer: 0, failed: 0 };

describe('/api/cron/settle-machine-activity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateSignedCronRequest).mockReturnValue(null);
  });

  it('refuses an unsigned request before doing any work', async () => {
    vi.mocked(validateSignedCronRequest).mockReturnValue(new Response('no', { status: 401 }) as never);
    expect((await GET(request())).status).toBe(401);
    expect(mockSettle).not.toHaveBeenCalled();
  });

  it('reports what it settled, in the body and in the audit row', async () => {
    mockSettle.mockResolvedValue({ outcome: 'settled', ...counts });
    expect(await (await GET(request())).json()).toMatchObject({ success: true, outcome: 'settled', ...counts });
    expect(mockAudit).toHaveBeenCalledWith({ eventType: 'data.write', resourceType: 'cron_job', resourceId: 'settle_machine_activity', details: counts });
  });

  it.each([{ outcome: 'disabled' }, { outcome: 'lock_busy' }, { outcome: 'settled', ...counts, processed: 0 }])('succeeds and writes no audit row when there was nothing to do: $outcome', async (run) => {
    mockSettle.mockResolvedValue(run);
    const res = await GET(request());
    expect([res.status, (await res.json()).outcome]).toEqual([200, run.outcome]);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('answers 500 when the run throws', async () => {
    mockSettle.mockRejectedValueOnce(new Error('database is away'));
    expect((await GET(request())).status).toBe(500);
  });
});
