import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockReconcile, mockAudit, mockAlert } = vi.hoisted(() => ({
  mockReconcile: vi.fn(),
  mockAudit: vi.fn(),
  mockAlert: vi.fn(),
}));

vi.mock('@/lib/auth/cron-auth', () => ({ validateSignedCronRequest: vi.fn() }));
vi.mock('@pagespace/lib/services/sandbox/compute-usage-reconcile', () => ({ reconcileComputeUsage: mockReconcile }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ audit: mockAudit }));
vi.mock('@/lib/observability/operator-alert', () => ({ alertOperators: mockAlert }));

import { GET, POST } from '../route';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';

const request = () => new Request('http://localhost:3000/api/cron/reconcile-compute-usage');

const report = {
  window: { start: '2026-12-22T00:00:00.000Z', end: '2026-12-23T00:00:00.000Z' },
  partial: false,
  machines: 2,
  differing: 1,
  reports: [{ machine: 'pgs-env-1', kind: 'env', differenceDollars: 0.5 }],
};

describe('/api/cron/reconcile-compute-usage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateSignedCronRequest).mockReturnValue(null);
  });

  it('given an unsigned request, should return the auth error and read nothing', async () => {
    vi.mocked(validateSignedCronRequest).mockReturnValue(new Response(null, { status: 403 }) as never);

    expect((await GET(request())).status).toBe(403);
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('given a comparison, should return it and record it in the audit log, without an alert', async () => {
    mockReconcile.mockResolvedValue({ outcome: 'reconciled', ...report });

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, outcome: 'reconciled', ...report });
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'reconcile_compute_usage', details: report }),
    );
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('given no provider token, should be green and quiet', async () => {
    mockReconcile.mockResolvedValue({ outcome: 'unconfigured' });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, outcome: 'unconfigured' });
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('given a refused token, should be green and alert the operators once with the status only', async () => {
    mockReconcile.mockResolvedValue({ outcome: 'refused', status: 403 });

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledWith(expect.any(String), { status: '403' });
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('given the provider cannot be read, should answer 502 so the missed day shows', async () => {
    mockReconcile.mockResolvedValue({ outcome: 'unavailable', status: 503 });

    const response = await GET(request());

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ success: false, outcome: 'unavailable', status: 503 });
  });

  it('given an unexpected error, should answer 500 without its text', async () => {
    mockReconcile.mockRejectedValue(new Error('connect to db-host failed'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('db-host');
  });
});
