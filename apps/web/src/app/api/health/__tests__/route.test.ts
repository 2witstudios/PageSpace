import { describe, it, expect, beforeEach, vi } from 'vitest';
// GET is re-imported fresh per test (see beforeEach) because route.ts tracks
// consecutive DB failures in module-level state — a static import would leak
// that counter across tests.
let GET: typeof import('../route').GET;
const mockExecute = vi.hoisted(() => vi.fn());
const mockGetPoolStats = vi.hoisted(() => vi.fn());
const mockGetMonitoringIngestStatus = vi.hoisted(() => vi.fn());

vi.mock('@pagespace/db/db', () => ({
  db: {
    execute: mockExecute,
  },
  getPoolStats: mockGetPoolStats,
}));
vi.mock('@pagespace/db/operators', () => ({
  sql: (strings: TemplateStringsArray) => strings.join(''),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    api: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));

vi.mock('@/middleware/monitoring', () => ({
  getMonitoringIngestStatus: mockGetMonitoringIngestStatus,
}));

describe('GET /api/health', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    ({ GET } = await import('../route'));
    mockGetMonitoringIngestStatus.mockReturnValue('active');
    mockGetPoolStats.mockReturnValue({ total: 0, idle: 0, waiting: 0 });
  });

  describe('healthy system', () => {
    it('given database is connected, should return healthy status', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('healthy');
      expect(body.checks.database).toBe('connected');
    });

    it('given healthy state, should include timestamp', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);
      const body = await response.json();

      expect(body.timestamp).toBeDefined();
      expect(new Date(body.timestamp).getTime()).not.toBeNaN();
    });

    it('given healthy state, should include service info', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);
      const body = await response.json();

      expect(body.service).toBe('pagespace-web');
      expect(body.version).toBeDefined();
    });

    it('given healthy state, should include memory usage', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);
      const body = await response.json();

      expect(body.memory).toBeDefined();
      expect(typeof body.memory.heapUsed).toBe('number');
      expect(typeof body.memory.heapTotal).toBe('number');
    });

    it('given healthy state, should include pool stats', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetPoolStats.mockReturnValue({ total: 5, idle: 3, waiting: 1 });

      const request = new Request('https://example.com/api/health', { method: 'GET' });
      const response = await GET(request);
      const body = await response.json();

      expect(body.pool).toBeDefined();
      expect(body.pool.total).toBe(5);
      expect(body.pool.idle).toBe(3);
      expect(body.pool.waiting).toBe(1);
    });
  });

  describe('database failures', () => {
    it('given a single database failure, should report degraded but still return 200 (debounced)', async () => {
      mockExecute.mockRejectedValue(new Error('Connection refused'));

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('degraded');
      expect(body.checks.database).toBe('disconnected');
      expect(body.error).toContain('Database');
    });

    it('given two consecutive database failures, should still return 200', async () => {
      mockExecute.mockRejectedValue(new Error('Connection refused'));
      const request = new Request('https://example.com/api/health', { method: 'GET' });

      await GET(request);
      const response = await GET(request);

      expect(response.status).toBe(200);
    });

    it('given three consecutive database failures, should return 503', async () => {
      mockExecute.mockRejectedValue(new Error('Connection refused'));
      const request = new Request('https://example.com/api/health', { method: 'GET' });

      await GET(request);
      await GET(request);
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body.status).toBe('degraded');
    });

    it('given a recovery after sustained failures, should return to 200', async () => {
      mockExecute.mockRejectedValue(new Error('Connection refused'));
      const request = new Request('https://example.com/api/health', { method: 'GET' });
      await GET(request);
      await GET(request);
      await GET(request);

      mockExecute.mockResolvedValue([{ '1': 1 }]);
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('healthy');
    });
  });

  describe('unexpected (non-database) errors', () => {
    const request = new Request('https://example.com/api/health', { method: 'GET' });

    it('given a diagnostics helper throws repeatedly while the database is connected, should keep returning 200 with a JSON body', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetPoolStats.mockImplementation(() => {
        throw new Error('pool stats unavailable');
      });

      const responses = [await GET(request), await GET(request), await GET(request), await GET(request)];
      const last = await responses[3].json();

      expect({
        statuses: responses.map((r) => r.status),
        status: last.status,
        database: last.checks.database,
        pool: last.pool,
        error: last.error,
      }).toEqual({
        statuses: [200, 200, 200, 200],
        status: 'degraded',
        database: 'connected',
        pool: { total: 0, idle: 0, waiting: 0 },
        error: 'Health check failed unexpectedly',
      });
    });

    it('given monitoring status throws, should fall back instead of throwing again from the catch path', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetMonitoringIngestStatus.mockImplementation(() => {
        throw new Error('monitoring config unreadable');
      });

      const response = await GET(request);
      const body = await response.json();

      expect({ status: response.status, monitoring: body.checks.monitoring, database: body.checks.database }).toEqual({
        status: 200,
        monitoring: 'misconfigured',
        database: 'connected',
      });
    });

    it('given a sustained database outage AND a diagnostics throw, should still return 503 and report the database disconnected', async () => {
      mockExecute.mockRejectedValue(new Error('Connection refused'));
      mockGetPoolStats.mockImplementation(() => {
        throw new Error('pool stats unavailable');
      });

      await GET(request);
      await GET(request);
      const response = await GET(request);
      const body = await response.json();

      expect({ status: response.status, database: body.checks.database }).toEqual({ status: 503, database: 'disconnected' });
    });
  });

  describe('monitoring status', () => {
    it('given monitoring is active, should report healthy with monitoring active', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetMonitoringIngestStatus.mockReturnValue('active');

      const request = new Request('https://example.com/api/health', { method: 'GET' });
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('healthy');
      expect(body.checks.monitoring).toBe('active');
      expect(body.warnings).toBeUndefined();
    });

    it('given monitoring is explicitly disabled, should report healthy', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetMonitoringIngestStatus.mockReturnValue('disabled');

      const request = new Request('https://example.com/api/health', { method: 'GET' });
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('healthy');
      expect(body.checks.monitoring).toBe('disabled');
    });

    it('given monitoring is misconfigured, should report degraded with warning', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);
      mockGetMonitoringIngestStatus.mockReturnValue('misconfigured');

      const request = new Request('https://example.com/api/health', { method: 'GET' });
      const response = await GET(request);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.status).toBe('degraded');
      expect(body.checks.monitoring).toBe('misconfigured');
      expect(body.warnings).toBeDefined();
      expect(body.warnings[0]).toContain('MONITORING_INGEST_KEY');
    });
  });

  describe('caching headers', () => {
    it('should not cache health check responses', async () => {
      mockExecute.mockResolvedValue([{ '1': 1 }]);

      const request = new Request('https://example.com/api/health', {
        method: 'GET',
      });

      const response = await GET(request);

      expect(response.headers.get('Cache-Control')).toBe(
        'no-store, no-cache, must-revalidate'
      );
    });
  });
});
