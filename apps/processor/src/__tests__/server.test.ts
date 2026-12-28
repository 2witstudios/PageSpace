/**
 * Processor Service Server Tests
 *
 * Tests for the Express app wiring in server.ts:
 * - CORS origin callback (all branches)
 * - normalizeOrigin / getAllowedOrigins helpers (via CORS callback behaviour)
 * - /health endpoint
 * - /api/queue/status endpoint
 * - /api/job/:jobId endpoint
 * - Catch-all 404 handlers for /api and /cache
 * - Error-handling middleware
 * - start() initialisation path (success + failure)
 * - Cleanup interval registration
 * - SIGTERM handler registration
 *
 * Strategy
 * --------
 * server.ts calls start() as a top-level side-effect.
 * To prevent that side-effect from running real I/O we mock every
 * external import BEFORE the module is loaded with vi.mock(). Because
 * vi.mock() factories are hoisted to the top of the compiled output by
 * Vitest, any variables they close over must ALSO be hoisted with
 * vi.hoisted() — ordinary module-level declarations are not yet
 * initialised when the factories run.
 *
 * Each describe block that needs the server calls `await import('../server')`
 * inside a beforeEach after vi.resetModules(), giving it a fresh module with
 * clean shared mock state.
 *
 * Route handlers and middleware functions are captured from mockApp.use /
 * mockApp.get spy calls and then invoked directly in tests.
 *
 * NOTE on vi.mock paths: vi.mock paths are resolved relative to the TEST FILE,
 * not to server.ts. This file lives at src/__tests__/server.test.ts, so all
 * local mocks need '../' prefixes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// vi.hoisted – all shared state that vi.mock factories close over MUST live
// here so it is initialised before the factory functions run.
// ---------------------------------------------------------------------------

const {
  // Capture arrays for Express registrations
  capturedUse,
  capturedGet,

  // ContentStore mock methods
  mockContentStoreInitialize,
  mockContentStoreCleanup,

  // QueueManager mock methods
  mockQueueManagerInitialize,
  mockQueueManagerGetQueueStatus,
  mockQueueManagerGetJob,
  mockQueueManagerGetHealth,
  mockQueueManagerShutdown,

  // Pointer to the CORS options object passed to cors()
  capturedCorsRef,

  // Pointer to the listen callback (evidence that start() ran)
  capturedListenRef,
} = vi.hoisted(() => {
  const capturedUse: any[][] = [];
  const capturedGet: Record<string, any[]> = {};

  const mockContentStoreInitialize = vi.fn().mockResolvedValue(undefined);
  const mockContentStoreCleanup = vi.fn().mockResolvedValue(0);

  const mockQueueManagerInitialize = vi.fn().mockResolvedValue(undefined);
  const mockQueueManagerGetQueueStatus = vi.fn();
  const mockQueueManagerGetJob = vi.fn();
  const mockQueueManagerGetHealth = vi.fn();
  const mockQueueManagerShutdown = vi.fn().mockResolvedValue(undefined);

  // Use wrapper objects so we can mutate their .value from inside factories
  // without losing the reference.
  const capturedCorsRef = { value: null as any };
  const capturedListenRef = { value: null as (() => void) | null };

  return {
    capturedUse,
    capturedGet,
    mockContentStoreInitialize,
    mockContentStoreCleanup,
    mockQueueManagerInitialize,
    mockQueueManagerGetQueueStatus,
    mockQueueManagerGetJob,
    mockQueueManagerGetHealth,
    mockQueueManagerShutdown,
    capturedCorsRef,
    capturedListenRef,
  };
});

// ---------------------------------------------------------------------------
// vi.mock declarations – hoisted to the top of the compiled output by Vitest.
// Paths are relative to THIS TEST FILE (src/__tests__/server.test.ts).
// ---------------------------------------------------------------------------

vi.mock('dotenv', () => ({
  default: { config: vi.fn() },
}));

vi.mock('express', () => {
  const mockApp = {
    use: vi.fn((...args: any[]) => {
      capturedUse.push(args);
    }),
    get: vi.fn((path: string, ...handlers: any[]) => {
      capturedGet[`GET:${path}`] = handlers;
    }),
    listen: vi.fn((port: any, cb: () => void) => {
      capturedListenRef.value = cb;
      cb(); // fire immediately so start() resolves synchronously
    }),
  };

  const express: any = vi.fn(() => mockApp);
  express.json = vi.fn(() => 'json-middleware');

  // Router is called as both express.Router() and as a named import { Router }
  const mockRouter = vi.fn(() => ({
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  }));
  express.Router = mockRouter;

  return {
    default: express,
    Router: mockRouter,   // named export: import { Router } from 'express'
    json: express.json,
  };
});

vi.mock('cors', () => ({
  default: vi.fn((options: any) => {
    capturedCorsRef.value = options;
    return 'cors-middleware';
  }),
}));

vi.mock('multer', () => {
  const multer: any = vi.fn(() => ({
    single: vi.fn(() => 'multer-single-middleware'),
    array: vi.fn(() => 'multer-array-middleware'),
  }));
  multer.memoryStorage = vi.fn(() => ({}));
  multer.diskStorage = vi.fn(() => ({}));
  return { default: multer };
});

vi.mock('../cache/content-store', () => ({
  ContentStore: vi.fn().mockImplementation(() => ({
    initialize: mockContentStoreInitialize,
    cleanupOldCache: mockContentStoreCleanup,
  })),
  isValidContentHash: vi.fn().mockReturnValue(true),
  InvalidContentHashError: class InvalidContentHashError extends Error {
    contentHash: string;
    constructor(hash: string) {
      super('Invalid content hash format');
      this.name = 'InvalidContentHashError';
      this.contentHash = hash;
    }
  },
}));

vi.mock('../workers/queue-manager', () => ({
  QueueManager: vi.fn().mockImplementation(() => ({
    initialize: mockQueueManagerInitialize,
    getQueueStatus: mockQueueManagerGetQueueStatus,
    getJob: mockQueueManagerGetJob,
    getHealth: mockQueueManagerGetHealth,
    shutdown: mockQueueManagerShutdown,
  })),
}));

vi.mock('../api/optimize', () => ({ imageRouter: 'mock-image-router' }));
vi.mock('../api/serve', () => ({ cacheRouter: 'mock-cache-router' }));
vi.mock('../api/ingest', () => ({ ingestRouter: 'mock-ingest-router' }));
vi.mock('../api/convert', () => ({ convertRouter: 'mock-convert-router' }));
vi.mock('../api/verify', () => ({ verifyRouter: 'mock-verify-router' }));
vi.mock('../api/store-original', () => ({ storeOriginalRouter: 'mock-store-original-router' }));
vi.mock('../api/avatar', () => ({ default: 'mock-avatar-router' }));
vi.mock('../api/org-avatar', () => ({ default: 'mock-org-avatar-router' }));
vi.mock('../api/drive-avatar', () => ({ default: 'mock-drive-avatar-router' }));
vi.mock('../api/delete-file', () => ({ deleteFileRouter: 'mock-delete-file-router' }));

vi.mock('../middleware/auth', () => ({
  authenticateService: vi.fn((_req: any, _res: any, next: () => void) => next()),
  requireScope: vi.fn((_scope: string) =>
    vi.fn((_req: any, _res: any, next: () => void) => next()),
  ),
  AUTH_REQUIRED: true,
}));

vi.mock('../middleware/resource-binding', () => ({
  requireResourceBinding: vi.fn((_source?: string) =>
    vi.fn((_req: any, _res: any, next: () => void) => next()),
  ),
  requirePageBinding: vi.fn(() =>
    vi.fn((_req: any, _res: any, next: () => void) => next()),
  ),
}));

vi.mock('../services/siem-adapter', async (importOriginal) => ({
  // Spread the real module so exports the health builder relies on (notably
  // SAFE_DELIVERY_ERROR_CLASSES, used by its read-time redaction guard) stay in
  // sync automatically; only the config accessors are stubbed. See #989.
  ...(await importOriginal<typeof import('../services/siem-adapter')>()),
  loadSiemConfig: vi.fn(() => ({ enabled: false, type: 'webhook' })),
  validateSiemConfig: vi.fn(() => ({ valid: true, errors: [] })),
}));

vi.mock('../db', () => ({
  setPageProcessing: vi.fn(),
  setPageCompleted: vi.fn(),
  setPageFailed: vi.fn(),
  setPageVisual: vi.fn(),
  getPoolForWorker: vi.fn(),
  // Unreached in this suite: no ADMIN_DATABASE_URL in the test env, so the
  // SIEM pool routing resolves every read to the main pool.
  getAdminPoolForWorker: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: {
    processor: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    security: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    api: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
  setupErrorHandlers: vi.fn(),
}));

// instrument.ts (Sentry init) is a side-effecting module-load-time import —
// stub it so `import './instrument'` in server.ts doesn't hit the real SDK
// (whose default integrations reach for setInterval(...).unref, unavailable
// under this suite's fake/mocked timer environment).
vi.mock('../instrument', () => ({}));
vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  flush: vi.fn(async () => true),
  setupExpressErrorHandler: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Resets all capture state and mock call histories between tests. */
function resetCaptures() {
  capturedUse.length = 0;
  for (const key of Object.keys(capturedGet)) {
    delete capturedGet[key];
  }
  capturedCorsRef.value = null;
  capturedListenRef.value = null;

  mockContentStoreInitialize.mockReset().mockResolvedValue(undefined);
  mockContentStoreCleanup.mockReset().mockResolvedValue(0);
  mockQueueManagerInitialize.mockReset().mockResolvedValue(undefined);
  mockQueueManagerGetQueueStatus.mockReset();
  mockQueueManagerGetJob.mockReset();
  mockQueueManagerGetHealth.mockReset().mockReturnValue({ status: 'healthy' });
  mockQueueManagerShutdown.mockReset().mockResolvedValue(undefined);
}

/**
 * Returns a minimal mock req/res pair for exercising captured route handlers.
 * `statusCode.value` tracks the last code passed to res.status().
 */
function makeReqRes(overrides: {
  params?: Record<string, string>;
  body?: any;
  headers?: Record<string, string>;
  query?: Record<string, string>;
} = {}) {
  const statusCode = { value: 200 };
  const jsonMock = vi.fn();
  const res: any = {
    status: vi.fn().mockImplementation((code: number) => {
      statusCode.value = code;
      return res; // chainable: res.status(404).json(...)
    }),
    json: jsonMock,
  };
  const req: any = {
    params: overrides.params ?? {},
    body: overrides.body ?? {},
    headers: overrides.headers ?? {},
    query: overrides.query ?? {},
    path: '/',
    method: 'GET',
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    auth: undefined,
  };
  return { req, res, statusCode, jsonMock };
}

/**
 * Calls the CORS origin callback captured from the cors() invocation and
 * resolves to { err, allowed }.
 */
function callCorsOrigin(
  origin: string | undefined,
): Promise<{ err: Error | null; allowed: boolean }> {
  return new Promise((resolve) => {
    capturedCorsRef.value.origin(origin, (err: Error | null, allowed: boolean) => {
      resolve({ err, allowed });
    });
  });
}

// ---------------------------------------------------------------------------
// Global setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  resetCaptures();
  vi.resetModules();
  process.env.DATABASE_URL = 'postgresql://localhost:5432/test';
  delete process.env.NODE_ENV;
  delete process.env.CORS_ORIGIN;
  delete process.env.WEB_APP_URL;
  delete process.env.ADDITIONAL_ALLOWED_ORIGINS;
  // This suite asserts the MAIN-pool SIEM routing, and said so only in a
  // comment ("no ADMIN_DATABASE_URL in the test env") — an assumption about
  // the ambient environment rather than something the suite established. The
  // moment CI began providing ADMIN_DATABASE_URL, routing resolved to the
  // admin pool, whose `getAdminPoolForWorker` is a bare stub here, and eight
  // tests failed for a reason unrelated to what they assert.
  //
  // `stubEnv`, not `delete`: this package runs single-fork, so a raw delete
  // leaks out of this file and the admin-DB integration suites then find the
  // variable missing at module scope.
  vi.stubEnv('ADMIN_DATABASE_URL', undefined as unknown as string);
});

afterEach(() => {
  vi.clearAllMocks();
  // Hand ADMIN_DATABASE_URL back to whatever set it — under single-fork the
  // next test FILE shares this process, and the admin-DB integration suites
  // read it at module scope.
  vi.unstubAllEnvs();
});

// ===========================================================================
// CORS origin callback
// ===========================================================================

describe('CORS origin callback', () => {
  beforeEach(async () => {
    await import('../server');
  });

  describe('given no origin header (non-browser client)', () => {
    it('should allow the request without error', async () => {
      const { err, allowed } = await callCorsOrigin(undefined);

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('given production environment with no origins configured', () => {
    it('should reject with CORS not configured error', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;

      const { err, allowed } = await callCorsOrigin('https://example.com');

      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toBe('CORS not configured');
      expect(allowed).toBe(false);
    });

    it('should log a security error', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;

      const { loggers } = await import('@pagespace/lib/logging/logger-config');
      await callCorsOrigin('https://example.com');

      expect(loggers.processor.error).toHaveBeenCalledWith(
        'CORS rejected: no allowed origins configured',
        expect.objectContaining({ origin: 'https://example.com', severity: 'security' }),
      );
    });
  });

  describe('given development environment with no origins configured', () => {
    it('should allow the request', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;

      const { err, allowed } = await callCorsOrigin('https://example.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });

    it('should log a dev warning', async () => {
      process.env.NODE_ENV = 'development';
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;

      const { loggers } = await import('@pagespace/lib/logging/logger-config');
      await callCorsOrigin('https://example.com');

      expect(loggers.processor.warn).toHaveBeenCalledWith(
        'CORS: no allowed origins configured (allowing in dev)',
        expect.objectContaining({ origin: 'https://example.com' }),
      );
    });
  });

  describe('given no NODE_ENV set', () => {
    it('should allow the request (treated as non-production)', async () => {
      delete process.env.NODE_ENV;
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;

      const { err, allowed } = await callCorsOrigin('https://any-origin.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('given origin matches CORS_ORIGIN', () => {
    it('should allow the request', async () => {
      process.env.CORS_ORIGIN = 'https://app.example.com';

      const { err, allowed } = await callCorsOrigin('https://app.example.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('given origin matches WEB_APP_URL', () => {
    it('should allow the request', async () => {
      process.env.WEB_APP_URL = 'https://webapp.example.com';

      const { err, allowed } = await callCorsOrigin('https://webapp.example.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('given origin matches an ADDITIONAL_ALLOWED_ORIGINS entry', () => {
    it('should allow the request', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';
      process.env.ADDITIONAL_ALLOWED_ORIGINS =
        'https://staging.example.com,https://dev.example.com';

      const { err, allowed } = await callCorsOrigin('https://staging.example.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('given origin is not in the allowed list', () => {
    it('should reject with origin not allowed error', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';

      const { err, allowed } = await callCorsOrigin('https://evil.example.com');

      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toBe('Origin not allowed');
      expect(allowed).toBe(false);
    });

    it('should log a security warning', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';

      const { loggers } = await import('@pagespace/lib/logging/logger-config');
      await callCorsOrigin('https://evil.example.com');

      expect(loggers.processor.warn).toHaveBeenCalledWith(
        'CORS rejected: origin not in allowed list',
        expect.objectContaining({
          origin: 'https://evil.example.com',
          severity: 'security',
        }),
      );
    });
  });

  describe('given malformed origin string', () => {
    it('should reject (empty normalized form is not in allowed list)', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';

      const { err, allowed } = await callCorsOrigin('not-a-valid-url');

      expect(err).toBeInstanceOf(Error);
      expect(allowed).toBe(false);
    });
  });

  describe('given origin URL with path component', () => {
    it('should normalize and still match allowed origin', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';

      const { err, allowed } = await callCorsOrigin('https://app.example.com/some/path');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });

  describe('CORS configuration', () => {
    it('should configure credentials: true', () => {
      expect(capturedCorsRef.value).toBeDefined();
      expect(capturedCorsRef.value.credentials).toBe(true);
    });
  });
});

// ===========================================================================
// normalizeOrigin – observable via CORS callback decisions
// ===========================================================================

describe('normalizeOrigin (exercised via CORS callback)', () => {
  beforeEach(async () => {
    await import('../server');
  });

  describe('given valid HTTPS URL with path and query', () => {
    it('should strip path and query, keeping only scheme+host', async () => {
      process.env.CORS_ORIGIN = 'https://app.example.com';

      const { allowed } = await callCorsOrigin('https://app.example.com/deep/path?q=1');

      expect(allowed).toBe(true);
    });
  });

  describe('given URL with non-default port', () => {
    it('should preserve the port in normalised form', async () => {
      process.env.CORS_ORIGIN = 'http://localhost:3000';

      const { allowed } = await callCorsOrigin('http://localhost:3000');

      expect(allowed).toBe(true);
    });

    it('should reject a different port on the same host', async () => {
      process.env.CORS_ORIGIN = 'http://localhost:3000';

      const { allowed } = await callCorsOrigin('http://localhost:3001');

      expect(allowed).toBe(false);
    });
  });

  describe('given only invalid entries in ADDITIONAL_ALLOWED_ORIGINS', () => {
    it('should filter them out so allowed list is empty, triggering dev fallback', async () => {
      process.env.ADDITIONAL_ALLOWED_ORIGINS = 'not-a-url';
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;
      delete process.env.NODE_ENV;

      const { allowed } = await callCorsOrigin('https://whatever.com');

      // Empty allowed list + non-production → dev fallback allows
      expect(allowed).toBe(true);
    });
  });
});

// ===========================================================================
// getAllowedOrigins – observable via CORS callback decisions
// ===========================================================================

describe('getAllowedOrigins (exercised via CORS callback)', () => {
  beforeEach(async () => {
    await import('../server');
  });

  describe('given CORS_ORIGIN takes precedence over WEB_APP_URL', () => {
    it('should use CORS_ORIGIN and not include WEB_APP_URL', async () => {
      process.env.CORS_ORIGIN = 'https://cors.example.com';
      process.env.WEB_APP_URL = 'https://webapp.example.com';

      const corsResult = await callCorsOrigin('https://cors.example.com');
      const webResult = await callCorsOrigin('https://webapp.example.com');

      expect(corsResult.allowed).toBe(true);
      expect(webResult.allowed).toBe(false);
    });
  });

  describe('given WEB_APP_URL used when CORS_ORIGIN absent', () => {
    it('should allow origin matching WEB_APP_URL', async () => {
      delete process.env.CORS_ORIGIN;
      process.env.WEB_APP_URL = 'https://webapp.example.com';

      const { allowed } = await callCorsOrigin('https://webapp.example.com');

      expect(allowed).toBe(true);
    });
  });

  describe('given ADDITIONAL_ALLOWED_ORIGINS with surrounding whitespace', () => {
    it('should trim each entry and include them', async () => {
      process.env.WEB_APP_URL = 'https://app.example.com';
      process.env.ADDITIONAL_ALLOWED_ORIGINS =
        '  https://staging.example.com  ,  https://dev.example.com  ';

      const stagingResult = await callCorsOrigin('https://staging.example.com');
      const devResult = await callCorsOrigin('https://dev.example.com');

      expect(stagingResult.allowed).toBe(true);
      expect(devResult.allowed).toBe(true);
    });
  });

  describe('given no environment variables configured', () => {
    it('should produce empty allowed list; non-production allows via dev fallback', async () => {
      delete process.env.CORS_ORIGIN;
      delete process.env.WEB_APP_URL;
      delete process.env.ADDITIONAL_ALLOWED_ORIGINS;
      delete process.env.NODE_ENV;

      const { err, allowed } = await callCorsOrigin('https://anything.com');

      expect(err).toBeNull();
      expect(allowed).toBe(true);
    });
  });
});

// ===========================================================================
// Middleware & route registration
// ===========================================================================

describe('Express middleware registration', () => {
  beforeEach(async () => {
    await import('../server');
  });

  it('should register cors middleware via app.use()', () => {
    const corsArgs = capturedUse.find((args) => args.includes('cors-middleware'));
    expect(corsArgs).toBeDefined();
  });

  it('should register json body parser via app.use()', () => {
    const jsonArgs = capturedUse.find((args) => args.includes('json-middleware'));
    expect(jsonArgs).toBeDefined();
  });

  it('should mount verify router at /api/verify', () => {
    const mount = capturedUse.find((args) => args[0] === '/api/verify');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-verify-router');
  });

  it('should mount the convert router at /api/convert behind service auth and files:read', async () => {
    const { authenticateService, requireScope } = await import('../middleware/auth');
    const mount = capturedUse.find((args) => args[0] === '/api/convert');
    expect(mount).toContain('mock-convert-router');
    expect(mount).toContain(authenticateService);
    const { calls, results } = vi.mocked(requireScope).mock;
    const filesRead = results.filter((_, i) => calls[i][0] === 'files:read').map(({ value }) => value);
    expect(mount!.some((arg) => filesRead.includes(arg))).toBe(true);
  });

  it('should mount the store-original router at /api/originals behind service auth, files:write and a page binding', async () => {
    const { authenticateService, requireScope } = await import('../middleware/auth');
    const { requirePageBinding } = await import('../middleware/resource-binding');
    const mount = capturedUse.find((args) => args[0] === '/api/originals');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-store-original-router');
    expect(mount).toContain(authenticateService);
    // The exact middleware instances requireScope('files:write') and requirePageBinding() returned.
    const scopeMock = requireScope as ReturnType<typeof vi.fn>;
    const filesWrite = scopeMock.mock.calls
      .map((call, i) => (call[0] === 'files:write' ? scopeMock.mock.results[i]?.value : undefined))
      .filter(Boolean);
    expect(filesWrite.some((mw) => mount?.includes(mw))).toBe(true);
    const bindingMock = requirePageBinding as ReturnType<typeof vi.fn>;
    expect(bindingMock.mock.results.some((r) => mount?.includes(r.value))).toBe(true);
  });

  it('should mount optimize router at /api/optimize', () => {
    const mount = capturedUse.find((args) => args[0] === '/api/optimize');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-image-router');
  });

  it('should mount ingest router at /api/ingest', () => {
    const mount = capturedUse.find((args) => args[0] === '/api/ingest');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-ingest-router');
  });

  it('should mount avatar router at /api/avatar', () => {
    const mount = capturedUse.find((args) => args[0] === '/api/avatar');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-avatar-router');
  });

  it('ORG-1 (partial) should mount the org avatar router at /api/org-avatar behind service auth and the org-avatars:write scope', async () => {
    const { authenticateService, requireScope } = await import('../middleware/auth');
    const mount = capturedUse.find((args) => args[0] === '/api/org-avatar');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-org-avatar-router');
    expect(mount).toContain(authenticateService);
    expect((requireScope as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toContain('org-avatars:write');
  });

  it('should mount the drive avatar router at /api/drive-avatar behind service auth and the drive-avatars:write scope', async () => {
    const { authenticateService, requireScope } = await import('../middleware/auth');
    const mount = capturedUse.find((args) => args[0] === '/api/drive-avatar');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-drive-avatar-router');
    expect(mount).toContain(authenticateService);
    expect((requireScope as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toContain('drive-avatars:write');
  });

  it('should mount cache router at /cache', () => {
    const mount = capturedUse.find((args) => args[0] === '/cache');
    expect(mount).toBeDefined();
    expect(mount).toContain('mock-cache-router');
  });

  it('should register GET handler for /health', () => {
    expect(capturedGet['GET:/health']).toBeDefined();
    expect(capturedGet['GET:/health'].length).toBeGreaterThan(0);
  });

  it('should register GET handler for /api/queue/status', () => {
    expect(capturedGet['GET:/api/queue/status']).toBeDefined();
  });

  it('should register GET handler for /api/job/:jobId', () => {
    expect(capturedGet['GET:/api/job/:jobId']).toBeDefined();
  });

  it('should register a 4-argument error handler via app.use()', () => {
    const errorHandlers = capturedUse.filter(
      (args) =>
        typeof args[args.length - 1] === 'function' &&
        (args[args.length - 1] as Function).length === 4,
    );
    expect(errorHandlers.length).toBeGreaterThan(0);
  });
});

// ===========================================================================
// /health endpoint
// ===========================================================================

describe('GET /health', () => {
  beforeEach(async () => {
    await import('../server');
  });

  function getHealthHandler() {
    const handlers = capturedGet['GET:/health'];
    expect(handlers).toBeDefined();
    return handlers[handlers.length - 1];
  }

  it('should return status: healthy', async () => {
    const { req, res, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'healthy' }),
    );
  });

  it('given a queue that stays broken, should answer 503 and say what fails', async () => {
    const queue = { status: 'failing', since: '2026-01-01T00:00:00.000Z', problems: ['fetching pull-verify jobs: ECONNREFUSED'] };
    mockQueueManagerGetHealth.mockReturnValue(queue);
    const { req, res, statusCode, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    expect(statusCode.value).toBe(503);
    expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'unhealthy', queue }));
  });

  it('should return service: processor', async () => {
    const { req, res, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'processor' }),
    );
  });

  it('should return a valid ISO timestamp string', async () => {
    const { req, res, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    const body = jsonMock.mock.calls[0][0];
    expect(typeof body.timestamp).toBe('string');
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  });

  it('should return memory stats with used, total, and rss fields', async () => {
    const { req, res, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    const { memory } = jsonMock.mock.calls[0][0];
    expect(typeof memory.used).toBe('number');
    expect(typeof memory.total).toBe('number');
    expect(typeof memory.rss).toBe('number');
    expect(memory.used).toBeGreaterThanOrEqual(0);
    expect(memory.total).toBeGreaterThanOrEqual(0);
    expect(memory.rss).toBeGreaterThanOrEqual(0);
  });

  it('should return integer MB values for all memory stats', async () => {
    const { req, res, jsonMock } = makeReqRes();

    await getHealthHandler()(req, res);

    const { memory } = jsonMock.mock.calls[0][0];
    expect(Number.isInteger(memory.used)).toBe(true);
    expect(Number.isInteger(memory.total)).toBe(true);
    expect(Number.isInteger(memory.rss)).toBe(true);
  });

  it('given SIEM disabled in config, should report enabled=false and empty sources without querying the DB', async () => {
    const { getPoolForWorker } = await import('../db');
    const mockConnect = vi.fn();
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({ connect: mockConnect });

    const { refreshSiemCursorCache } = await import('../server');
    await refreshSiemCursorCache();

    const { req, res, jsonMock } = makeReqRes();
    await getHealthHandler()(req, res);

    const { siem } = jsonMock.mock.calls[0][0];
    expect(siem.enabled).toBe(false);
    expect(siem.type).toBeNull();
    expect(siem.sources).toEqual({});
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('given SIEM enabled and both cursors exist, should return per-source status in the health body', async () => {
    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');
    const { refreshSiemCursorCache } = await import('../server');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    const mockQuery = vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('siem_delivery_cursors')) {
        return Promise.resolve({
          rows: [
            {
              id: 'activity_logs',
              lastDeliveredId: 'log_001',
              lastDeliveredAt: new Date('2026-04-10T12:00:00Z'),
              lastError: null,
              lastErrorAt: null,
              deliveryCount: 42,
              updatedAt: new Date('2026-04-10T12:00:05Z'),
            },
            {
              id: 'security_audit_log',
              lastDeliveredId: 'sec_001',
              lastDeliveredAt: new Date('2026-04-10T12:01:00Z'),
              lastError: null,
              lastErrorAt: null,
              deliveryCount: 7,
              updatedAt: new Date('2026-04-10T12:01:05Z'),
            },
          ],
          rowCount: 2,
        });
      }
      if (sql.includes('siem_delivery_receipts')) {
        const err: Error & { code?: string } = Object.assign(
          new Error('relation "siem_delivery_receipts" does not exist'),
          { code: '42P01' },
        );
        return Promise.reject(err);
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({
      connect: vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease }),
    });

    await refreshSiemCursorCache();
    expect(mockRelease).toHaveBeenCalled();

    const { req, res, jsonMock } = makeReqRes();
    await getHealthHandler()(req, res);

    const { siem } = jsonMock.mock.calls[0][0];
    expect(siem.enabled).toBe(true);
    expect(siem.type).toBe('webhook');
    expect(siem.sources.activity_logs.status).toBe('delivering');
    expect(siem.sources.activity_logs.deliveryCount).toBe(42);
    expect(siem.sources.activity_logs.lastDeliveredAt).toBe('2026-04-10T12:00:00.000Z');
    expect(siem.sources.security_audit_log.status).toBe('delivering');
    expect(siem.sources.security_audit_log.deliveryCount).toBe(7);
    // Receipts table missing — lastReceipt must be omitted
    expect(siem.sources.activity_logs.lastReceipt).toBeUndefined();
    expect(siem.sources.security_audit_log.lastReceipt).toBeUndefined();
  });

  it('given a cursor row holding a raw webhook body, should never surface it on unauthenticated /health (redacts to unclassified_error)', async () => {
    // Acceptance test for #989: even if a legacy cursor row still contains a
    // raw, customer-controlled webhook response body (secrets, PII, stack
    // traces), the unauthenticated /health endpoint must expose only the safe
    // classification marker — never the raw string.
    const rawBody =
      'HTTP 500: {"error":"invalid token: sk-live-abc123","user":"u_42","stack":"at h (/srv/app.js:9)"}';

    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');
    const { refreshSiemCursorCache } = await import('../server');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    const mockQuery = vi.fn().mockImplementation((sql: string) => {
      if (sql.includes('siem_delivery_cursors')) {
        return Promise.resolve({
          rows: [
            {
              id: 'activity_logs',
              lastDeliveredId: null,
              lastDeliveredAt: null,
              lastError: rawBody,
              lastErrorAt: new Date('2026-04-10T12:05:00Z'),
              deliveryCount: 0,
              updatedAt: new Date('2026-04-10T12:05:05Z'),
            },
          ],
          rowCount: 1,
        });
      }
      if (sql.includes('siem_delivery_receipts')) {
        const err: Error & { code?: string } = Object.assign(
          new Error('relation "siem_delivery_receipts" does not exist'),
          { code: '42P01' },
        );
        return Promise.reject(err);
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({
      connect: vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease }),
    });

    await refreshSiemCursorCache();

    const { req, res, jsonMock } = makeReqRes();
    await getHealthHandler()(req, res);

    const { siem } = jsonMock.mock.calls[0][0];
    // Status still reflects the error…
    expect(siem.sources.activity_logs.status).toBe('error');
    // …but the message is the safe marker, and the raw secret is gone.
    expect(siem.sources.activity_logs.lastError).toBe('unclassified_error');
    expect(JSON.stringify(jsonMock.mock.calls[0][0])).not.toContain('sk-live-abc123');
  });

  it('given a SIEM section DB error, should return 200 with a siem.error field instead of 500', async () => {
    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');
    const { refreshSiemCursorCache } = await import('../server');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    const mockQuery = vi.fn().mockRejectedValue(new Error('connection refused'));
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({
      connect: vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease }),
    });

    await refreshSiemCursorCache();
    expect(mockRelease).toHaveBeenCalled();

    const { req, res, statusCode, jsonMock } = makeReqRes();
    await getHealthHandler()(req, res);

    expect(statusCode.value).toBe(200);
    const { siem } = jsonMock.mock.calls[0][0];
    expect(siem.enabled).toBe(true);
    expect(siem.error).toBe('health check db error');
    expect(siem.sources).toEqual({});
  });

  it('given the same request within the cache TTL, should not query the DB twice', async () => {
    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    const mockQuery = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({ connect: mockConnect });

    const { refreshSiemCursorCache } = await import('../server');
    await refreshSiemCursorCache();
    const firstConnectCount = mockConnect.mock.calls.length;

    // Two successive health calls inside the TTL window
    const { req: r1, res: s1 } = makeReqRes();
    await getHealthHandler()(r1, s1);
    const { req: r2, res: s2 } = makeReqRes();
    await getHealthHandler()(r2, s2);

    // Flush any fire-and-forget background refresh queued by the handlers
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockConnect.mock.calls.length).toBe(firstConnectCount);
  });

  it('given N concurrent refreshes while one is in flight, should collapse to a single DB round trip', async () => {
    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    // Gate the query so the first refresh stays in-flight while we fire more
    let releaseQuery: (() => void) | undefined;
    const queryGate = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const mockQuery = vi
      .fn()
      .mockImplementation(async () => {
        await queryGate;
        return { rows: [], rowCount: 0 };
      });
    const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({ connect: mockConnect });

    const { refreshSiemCursorCache } = await import('../server');

    // Fire five overlapping refreshes before any completes
    const flights = [
      refreshSiemCursorCache(),
      refreshSiemCursorCache(),
      refreshSiemCursorCache(),
      refreshSiemCursorCache(),
      refreshSiemCursorCache(),
    ];

    // Now let the single in-flight query complete and await all callers
    releaseQuery!();
    await Promise.all(flights);

    // Exactly one pool.connect → one DB round trip despite 5 concurrent callers
    expect(mockConnect.mock.calls.length).toBe(1);
  });

  it('given cursors succeed but receipts read rejects, should preserve per-source status and omit lastReceipt without marking the whole section errored', async () => {
    const { loadSiemConfig } = await import('../services/siem-adapter');
    const { getPoolForWorker } = await import('../db');
    const { refreshSiemCursorCache } = await import('../server');

    (loadSiemConfig as ReturnType<typeof vi.fn>).mockReturnValue({ enabled: true, type: 'webhook' });

    const mockRelease = vi.fn();
    const mockQuery = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('siem_delivery_cursors')) {
        return {
          rows: [
            {
              id: 'activity_logs',
              lastDeliveredId: 'log_42',
              lastDeliveredAt: new Date('2026-04-10T12:00:00Z'),
              lastError: null,
              lastErrorAt: null,
              deliveryCount: 42,
              updatedAt: new Date('2026-04-10T12:00:05Z'),
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('siem_delivery_receipts')) {
        // Simulate a transient receipts failure that is NOT 42P01
        throw Object.assign(new Error('connection reset'), { code: '08006' });
      }
      return { rows: [], rowCount: 0 };
    });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValue({
      connect: vi.fn().mockResolvedValue({ query: mockQuery, release: mockRelease }),
    });

    await refreshSiemCursorCache();
    expect(mockRelease).toHaveBeenCalled();

    const { req, res, statusCode, jsonMock } = makeReqRes();
    await getHealthHandler()(req, res);

    expect(statusCode.value).toBe(200);
    const { siem } = jsonMock.mock.calls[0][0];
    expect(siem.enabled).toBe(true);
    expect(siem.error).toBeUndefined();
    expect(siem.sources.activity_logs.status).toBe('delivering');
    expect(siem.sources.activity_logs.deliveryCount).toBe(42);
    expect(siem.sources.activity_logs.lastReceipt).toBeUndefined();
  });
});

// ===========================================================================
// /api/queue/status endpoint
// ===========================================================================

describe('GET /api/queue/status', () => {
  beforeEach(async () => {
    await import('../server');
  });

  function getQueueStatusHandler() {
    const handlers = capturedGet['GET:/api/queue/status'];
    expect(handlers).toBeDefined();
    return handlers[handlers.length - 1];
  }

  describe('given queueManager.getQueueStatus() succeeds', () => {
    it('should respond with the queue status JSON', async () => {
      const fakeStatus = {
        'ingest-file': { pending: 1, active: 0, completed: 5, failed: 0 },
      };
      mockQueueManagerGetQueueStatus.mockReturnValue(fakeStatus);

      const { req, res, jsonMock } = makeReqRes();
      await getQueueStatusHandler()(req, res);

      expect(jsonMock).toHaveBeenCalledWith(fakeStatus);
    });
  });

  describe('given queueManager.getQueueStatus() throws', () => {
    it('should respond with 500 and error message', async () => {
      mockQueueManagerGetQueueStatus.mockImplementation(() => {
        throw new Error('Queue unavailable');
      });

      const { req, res, statusCode, jsonMock } = makeReqRes();
      await getQueueStatusHandler()(req, res);

      expect(statusCode.value).toBe(500);
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Failed to get queue status' });
    });
  });
});

// ===========================================================================
// /api/job/:jobId endpoint
// ===========================================================================

describe('GET /api/job/:jobId', () => {
  beforeEach(async () => {
    await import('../server');
  });

  function getJobHandler() {
    const handlers = capturedGet['GET:/api/job/:jobId'];
    expect(handlers).toBeDefined();
    return handlers[handlers.length - 1];
  }

  describe('given job exists', () => {
    it('should call getJob with the jobId param and respond with job JSON', async () => {
      const fakeJob = { id: 'job-abc', status: 'completed', type: 'ingest-file' };
      mockQueueManagerGetJob.mockResolvedValue(fakeJob);

      const { req, res, jsonMock } = makeReqRes({ params: { jobId: 'job-abc' } });
      await getJobHandler()(req, res);

      expect(mockQueueManagerGetJob).toHaveBeenCalledWith('job-abc');
      expect(jsonMock).toHaveBeenCalledWith(fakeJob);
    });
  });

  describe('given job does not exist', () => {
    it('should respond with 404 and job not found message', async () => {
      mockQueueManagerGetJob.mockResolvedValue(null);

      const { req, res, statusCode, jsonMock } = makeReqRes({
        params: { jobId: 'missing-job' },
      });
      await getJobHandler()(req, res);

      expect(statusCode.value).toBe(404);
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Job not found' });
    });
  });

  describe('given getJob throws', () => {
    it('should respond with 500 and error message', async () => {
      mockQueueManagerGetJob.mockRejectedValue(new Error('DB error'));

      const { req, res, statusCode, jsonMock } = makeReqRes({
        params: { jobId: 'job-xyz' },
      });
      await getJobHandler()(req, res);

      expect(statusCode.value).toBe(500);
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Failed to get job status' });
    });
  });
});

// ===========================================================================
// Catch-all 404 handlers
// ===========================================================================

describe('Catch-all 404 handlers', () => {
  beforeEach(async () => {
    await import('../server');
  });

  describe('/api catch-all', () => {
    it('should respond 404 with endpoint not found', () => {
      // The /api catch-all is the app.use('/api', ...) mount whose final arg
      // is a 2-parameter (req, res) function — not a router.
      const apiCatchAll = capturedUse.find(
        (args) =>
          args[0] === '/api' &&
          typeof args[args.length - 1] === 'function' &&
          (args[args.length - 1] as Function).length === 2,
      );
      expect(apiCatchAll).toBeDefined();

      const handler = apiCatchAll![apiCatchAll!.length - 1];
      const { req, res, statusCode, jsonMock } = makeReqRes();

      handler(req, res);

      expect(statusCode.value).toBe(404);
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Endpoint not found' });
    });
  });

  describe('/cache catch-all', () => {
    it('should respond 404 with endpoint not found', () => {
      // Multiple /cache mounts exist: the cacheRouter mount and the catch-all.
      // The catch-all has a 2-param final handler and does not include the mock router string.
      const cacheCatchAll = capturedUse.find(
        (args) =>
          args[0] === '/cache' &&
          typeof args[args.length - 1] === 'function' &&
          (args[args.length - 1] as Function).length === 2 &&
          !args.includes('mock-cache-router'),
      );
      expect(cacheCatchAll).toBeDefined();

      const handler = cacheCatchAll![cacheCatchAll!.length - 1];
      const { req, res, statusCode, jsonMock } = makeReqRes();

      handler(req, res);

      expect(statusCode.value).toBe(404);
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Endpoint not found' });
    });
  });
});

// ===========================================================================
// Error-handling middleware
// ===========================================================================

describe('Error handling middleware', () => {
  beforeEach(async () => {
    await import('../server');
  });

  function getErrorHandler(): (err: any, req: any, res: any, next: any) => void {
    const entry = capturedUse.find(
      (args) =>
        typeof args[args.length - 1] === 'function' &&
        (args[args.length - 1] as Function).length === 4,
    );
    expect(entry).toBeDefined();
    return entry![entry!.length - 1];
  }

  describe('given an error with a status property', () => {
    it('should respond with the error status code', () => {
      const { req, res, statusCode, jsonMock } = makeReqRes();
      const err = Object.assign(new Error('Not Found'), { status: 404 });

      getErrorHandler()(err, req, res, vi.fn());

      expect(statusCode.value).toBe(404);
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Not Found' }),
      );
    });
  });

  describe('given an error without a status property', () => {
    it('should default to 500', () => {
      const { req, res, statusCode } = makeReqRes();
      const err = new Error('Something went wrong');

      getErrorHandler()(err, req, res, vi.fn());

      expect(statusCode.value).toBe(500);
    });

    it('should include the error message in the response', () => {
      const { req, res, jsonMock } = makeReqRes();
      const err = new Error('Something went wrong');

      getErrorHandler()(err, req, res, vi.fn());

      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Something went wrong' }),
      );
    });
  });

  describe('given an error object with no message', () => {
    it('should fall back to "Internal server error"', () => {
      const { req, res, jsonMock } = makeReqRes();
      const err = { status: 500 }; // plain object, no .message

      getErrorHandler()(err, req, res, vi.fn());

      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Internal server error' }),
      );
    });
  });

  describe('given NODE_ENV=development', () => {
    it('should include stack trace in the response', () => {
      process.env.NODE_ENV = 'development';
      const { req, res, jsonMock } = makeReqRes();
      const err = new Error('Dev error');
      err.stack = 'Error: Dev error\n    at somewhere.ts:10';

      getErrorHandler()(err, req, res, vi.fn());

      const body = jsonMock.mock.calls[0][0];
      expect(body.stack).toBeDefined();
      expect(body.stack).toContain('Dev error');
    });
  });

  describe('given NODE_ENV=production', () => {
    it('should not include stack trace in the response', () => {
      process.env.NODE_ENV = 'production';
      const { req, res, jsonMock } = makeReqRes();
      const err = new Error('Prod error');
      err.stack = 'Error: Prod error\n    at somewhere.ts:10';

      getErrorHandler()(err, req, res, vi.fn());

      const body = jsonMock.mock.calls[0][0];
      expect(body.stack).toBeUndefined();
    });
  });
});

// ===========================================================================
// start() function – initialisation behaviour
// ===========================================================================

describe('start() function', () => {
  describe('given successful initialisation', () => {
    it('should call contentStore.initialize()', async () => {
      await import('../server');
      // Settle any async ticks from the fire-and-forget start() call
      await new Promise((r) => setTimeout(r, 10));

      expect(mockContentStoreInitialize).toHaveBeenCalledOnce();
    });

    it('should call queueManager.initialize()', async () => {
      await import('../server');
      await new Promise((r) => setTimeout(r, 10));

      expect(mockQueueManagerInitialize).toHaveBeenCalledOnce();
    });

    it('should call app.listen() (evidenced by capturedListenRef being populated)', async () => {
      await import('../server');
      await new Promise((r) => setTimeout(r, 10));

      expect(capturedListenRef.value).not.toBeNull();
    });
  });

  describe('given contentStore.initialize() rejects', () => {
    it('should call process.exit(1)', async () => {
      mockContentStoreInitialize.mockRejectedValueOnce(new Error('Disk full'));

      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);

      await import('../server');
      await new Promise((r) => setTimeout(r, 20));

      expect(exitSpy).toHaveBeenCalledWith(1);
      exitSpy.mockRestore();
    });
  });

  describe('given queueManager.initialize() rejects', () => {
    it('should call process.exit(1)', async () => {
      mockQueueManagerInitialize.mockRejectedValueOnce(
        new Error('PgBoss connection failed'),
      );

      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);

      await import('../server');
      await new Promise((r) => setTimeout(r, 20));

      expect(exitSpy).toHaveBeenCalledWith(1);
      exitSpy.mockRestore();
    });
  });
});

// ===========================================================================
// Cleanup interval
// ===========================================================================

describe('Cleanup interval', () => {
  it('should register a setInterval with a 1-hour delay', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    await import('../server');
    await new Promise((r) => setTimeout(r, 10));

    const hourMs = 60 * 60 * 1000;
    const hourIntervals = setIntervalSpy.mock.calls.filter(
      (call) => call[1] === hourMs,
    );
    expect(hourIntervals.length).toBeGreaterThanOrEqual(1);

    setIntervalSpy.mockRestore();
  });

  it('should call contentStore.cleanupOldCache() when the interval fires', async () => {
    const hourMs = 60 * 60 * 1000;
    let capturedIntervalCb: (() => Promise<void>) | null = null;

    vi.spyOn(globalThis, 'setInterval').mockImplementation((cb: any, ms?: number) => {
      if (ms === hourMs) capturedIntervalCb = cb;
      return 0 as any;
    });

    await import('../server');
    await new Promise((r) => setTimeout(r, 10));

    expect(capturedIntervalCb).not.toBeNull();

    mockContentStoreCleanup.mockResolvedValueOnce(3);
    await capturedIntervalCb!();

    expect(mockContentStoreCleanup).toHaveBeenCalledOnce();
  });

  it('should silently swallow cleanupOldCache() errors inside the interval', async () => {
    const hourMs = 60 * 60 * 1000;
    let capturedIntervalCb: (() => Promise<void>) | null = null;

    vi.spyOn(globalThis, 'setInterval').mockImplementation((cb: any, ms?: number) => {
      if (ms === hourMs) capturedIntervalCb = cb;
      return 0 as any;
    });

    await import('../server');
    await new Promise((r) => setTimeout(r, 10));

    mockContentStoreCleanup.mockRejectedValueOnce(new Error('IO error'));

    // Must not propagate — the interval handler catches internally
    await expect(capturedIntervalCb!()).resolves.toBeUndefined();
  });
});

// ===========================================================================
// SIGTERM handler
// ===========================================================================

describe('SIGTERM handler', () => {
  it('should register a process.on("SIGTERM") listener', async () => {
    const onSpy = vi.spyOn(process, 'on');

    await import('../server');
    await new Promise((r) => setTimeout(r, 10));

    const sigtermCall = onSpy.mock.calls.find((call) => call[0] === 'SIGTERM');
    expect(sigtermCall).toBeDefined();

    onSpy.mockRestore();
  });

  it('should call queueManager.shutdown() and process.exit(0) when SIGTERM fires', async () => {
    let capturedHandler: (() => Promise<void>) | null = null;

    vi.spyOn(process, 'on').mockImplementation((event: any, cb: any) => {
      if (event === 'SIGTERM') capturedHandler = cb;
      return process;
    });

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    await import('../server');
    await new Promise((r) => setTimeout(r, 10));

    expect(capturedHandler).not.toBeNull();

    await capturedHandler!();

    expect(mockQueueManagerShutdown).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);

    exitSpy.mockRestore();
  });
});

// ===========================================================================
// Exported instances
// ===========================================================================

describe('Exported instances', () => {
  it('should export a contentStore object', async () => {
    const server = await import('../server');

    expect(server.contentStore).toBeDefined();
    expect(typeof server.contentStore).toBe('object');
  });

  it('should export a queueManager object', async () => {
    const server = await import('../server');

    expect(server.queueManager).toBeDefined();
    expect(typeof server.queueManager).toBe('object');
  });

  it('contentStore should have initialize method', async () => {
    const server = await import('../server');

    expect(typeof server.contentStore.initialize).toBe('function');
  });

  it('queueManager should have getQueueStatus method', async () => {
    const server = await import('../server');

    expect(typeof server.queueManager.getQueueStatus).toBe('function');
  });
});

// ===========================================================================
// GET /siem/receipts endpoint (wave 3b)
// ===========================================================================

describe('GET /siem/receipts', () => {
  beforeEach(async () => {
    await import('../server');
  });

  function getReceiptsHandler() {
    const handlers = capturedGet['GET:/siem/receipts'];
    expect(handlers).toBeDefined();
    return handlers[handlers.length - 1];
  }

  function stubPool(queryImpl: ReturnType<typeof vi.fn>) {
    return async () => ({
      connect: vi.fn().mockResolvedValue({
        query: queryImpl,
        release: vi.fn(),
      }),
    });
  }

  it('given a known delivered entry, should return matching receipts', async () => {
    const { getPoolForWorker } = await import('../db');
    const query = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ ts: new Date('2026-04-10T12:00:30Z') }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{
          deliveryId: 'delivery-xyz',
          source: 'activity_logs',
          deliveredAt: new Date('2026-04-10T12:05:00Z'),
          webhookStatus: 200,
          ackReceivedAt: new Date('2026-04-10T12:05:01Z'),
          entryCount: 3,
        }],
        rowCount: 1,
      });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      await stubPool(query)()
    );

    const { req, res, jsonMock, statusCode } = makeReqRes({
      query: { source: 'activity_logs', entryId: 'log_1' },
    });
    await getReceiptsHandler()(req, res);

    expect(statusCode.value).toBe(200);
    const body = jsonMock.mock.calls[0][0];
    expect(body.entryId).toBe('log_1');
    expect(body.source).toBe('activity_logs');
    expect(body.receipts).toHaveLength(1);
    expect(body.receipts[0].deliveryId).toBe('delivery-xyz');
    expect(body.receipts[0].deliveredAt).toBe('2026-04-10T12:05:00.000Z');
    expect(body.receipts[0].ackReceivedAt).toBe('2026-04-10T12:05:01.000Z');
  });

  it('given an entry that has never been delivered, should return 200 with empty receipts', async () => {
    const { getPoolForWorker } = await import('../db');
    // Entry not found in source table → zero rows → 200 empty.
    const query = vi.fn().mockResolvedValueOnce({ rows: [], rowCount: 0 });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      await stubPool(query)()
    );

    const { req, res, jsonMock, statusCode } = makeReqRes({
      query: { source: 'activity_logs', entryId: 'log_unknown' },
    });
    await getReceiptsHandler()(req, res);

    expect(statusCode.value).toBe(200);
    const body = jsonMock.mock.calls[0][0];
    expect(body.receipts).toEqual([]);
  });

  it('given a source not in the whitelist, should return 400', async () => {
    const { req, res, statusCode, jsonMock } = makeReqRes({
      query: { source: 'integration_audit_log', entryId: 'abc' },
    });
    await getReceiptsHandler()(req, res);

    expect(statusCode.value).toBe(400);
    expect(jsonMock.mock.calls[0][0].error).toContain('source');
  });

  it('given a request missing entryId, should return 400', async () => {
    const { req, res, statusCode, jsonMock } = makeReqRes({
      query: { source: 'activity_logs' },
    });
    await getReceiptsHandler()(req, res);

    expect(statusCode.value).toBe(400);
    expect(jsonMock.mock.calls[0][0].error).toContain('entryId');
  });

  it('should register the endpoint', () => {
    expect(capturedGet['GET:/siem/receipts']).toBeDefined();
  });

  it('given the registered route chain, should include authenticateService middleware', async () => {
    const { authenticateService } = await import('../middleware/auth');
    const handlers = capturedGet['GET:/siem/receipts'];

    expect(handlers).toContain(authenticateService);
  });

  it('given the registered route chain, should be guarded by requireScope("siem:read")', async () => {
    const { requireScope } = await import('../middleware/auth');
    const calls = (requireScope as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);

    expect(calls).toContain('siem:read');
  });

  it('given a security_audit_log entry, should issue a literal SELECT against security_audit_log (no table-name interpolation)', async () => {
    const { getPoolForWorker } = await import('../db');
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ ts: new Date('2026-04-10T12:00:30Z') }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      await stubPool(query)()
    );

    const { req, res } = makeReqRes({
      query: { source: 'security_audit_log', entryId: 'sec_1' },
    });
    await getReceiptsHandler()(req, res);

    const entrySql = query.mock.calls[0][0] as string;
    expect(entrySql).toContain('FROM security_audit_log');
    expect(entrySql).not.toContain('${');
  });

  it('given an activity_logs entry, should issue a literal SELECT against activity_logs (no table-name interpolation)', async () => {
    const { getPoolForWorker } = await import('../db');
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ ts: new Date('2026-04-10T12:00:30Z') }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      await stubPool(query)()
    );

    const { req, res } = makeReqRes({
      query: { source: 'activity_logs', entryId: 'log_1' },
    });
    await getReceiptsHandler()(req, res);

    const entrySql = query.mock.calls[0][0] as string;
    expect(entrySql).toContain('FROM activity_logs');
    expect(entrySql).not.toContain('${');
  });

  it('given the SIEM_SOURCES canonical list, should accept every member as a valid source param', async () => {
    // Locks in the rule that the endpoint's source whitelist is derived from
    // the single canonical SIEM_SOURCES list in services/siem-sources.ts —
    // adding a new source there must not silently fail at the endpoint.
    const { SIEM_SOURCES } = await import('../services/siem-sources');
    const { getPoolForWorker } = await import('../db');

    for (const source of SIEM_SOURCES) {
      const query = vi.fn().mockResolvedValueOnce({ rows: [], rowCount: 0 });
      (getPoolForWorker as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        await stubPool(query)()
      );

      const { req, res, statusCode } = makeReqRes({
        query: { source, entryId: 'any' },
      });
      await getReceiptsHandler()(req, res);

      expect(statusCode.value).toBe(200);
    }
  });

  it('given a request to an unregistered /siem path, should respond 404 via a default-deny catch-all', () => {
    // Mirrors the /api and /cache catch-all assertions: the catch-all is the
    // app.use('/siem', ...) mount whose final arg is a 2-parameter (req, res)
    // function (not a router or middleware factory).
    const siemCatchAll = capturedUse.find(
      (args) =>
        args[0] === '/siem' &&
        typeof args[args.length - 1] === 'function' &&
        (args[args.length - 1] as Function).length === 2,
    );
    expect(siemCatchAll).toBeDefined();

    const handler = siemCatchAll![siemCatchAll!.length - 1];
    const { req, res, statusCode, jsonMock } = makeReqRes();

    handler(req, res);

    expect(statusCode.value).toBe(404);
    expect(jsonMock).toHaveBeenCalledWith({ error: 'Endpoint not found' });
  });
});
