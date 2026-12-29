import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import request from 'supertest';

const VALID_HASH = 'a'.repeat(64);

// Mocks
const mockOpenOriginal = vi.fn();
const mockClose = vi.fn().mockResolvedValue(undefined);

/** An original as the content store hands it out. */
const opened = (...chunks: string[]) => ({
  size: chunks.join('').length,
  encrypted: false,
  stream: (async function* () {
    for (const chunk of chunks) yield Buffer.from(chunk);
  })(),
  close: mockClose,
});
const mockGetCache = vi.fn();
const mockGetCacheMetadata = vi.fn();
const mockAssertFileAccess = vi.fn();
const mockAuthorizeFileAccess = vi.fn();
const mockIsValidContentHash = vi.fn();
const mockIsValidPreset = vi.fn();
const mockFilesQuery = vi.fn();
const mockPagesQuery = vi.fn();
const mockSanitizeFilename = vi.fn((f: string) => f || 'file');
const mockIsDangerousMimeType = vi.fn().mockReturnValue(false);

vi.mock('../../server', () => ({
  contentStore: {
    openOriginal: (...args: unknown[]) => mockOpenOriginal(...args),
    getCache: (...args: unknown[]) => mockGetCache(...args),
    getCacheMetadata: (...args: unknown[]) => mockGetCacheMetadata(...args),
  },
}));

vi.mock('../../services/authorization', () => ({
  assertFileAccess: (...args: unknown[]) => mockAssertFileAccess(...args),
  authorizeFileAccess: (...args: unknown[]) => mockAuthorizeFileAccess(...args),
}));

vi.mock('../../cache/content-store', () => ({
  isValidContentHash: (...args: unknown[]) => mockIsValidContentHash(...args),
  isValidPreset: (...args: unknown[]) => mockIsValidPreset(...args),
  InvalidContentHashError: class InvalidContentHashError extends Error {
    constructor(hash: string) {
      super('Invalid content hash format');
      this.name = 'InvalidContentHashError';
    }
  },
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: {
      files: {
        findFirst: (...args: unknown[]) => mockFilesQuery(...args),
      },
      pages: {
        findFirst: (...args: unknown[]) => mockPagesQuery(...args),
      },
    },
  },
}));
vi.mock('@pagespace/db/schema/storage', () => ({
  files: { id: 'files.id' },
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'pages.id' },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: string, value: string) => ({ field, value, op: 'eq' })),
}));

vi.mock('../../utils/security', () => ({
  sanitizeFilename: (...args: unknown[]) => mockSanitizeFilename(...args as [string]),
  isDangerousMimeType: (...args: unknown[]) => mockIsDangerousMimeType(...args),
}));

const mockIsHashBlocked = vi.fn().mockResolvedValue(false);
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({
  isHashBlocked: (...args: unknown[]) => mockIsHashBlocked(...args),
}));

vi.mock('../../middleware/rate-limit', () => ({
  rateLimitRead: (req: Request, res: Response, next: NextFunction) => next(),
}));

import { cacheRouter } from '../serve';

type MockAuth = {
  userId?: string;
  resourceBinding?: { type: string; id: string };
};

function createApp(auth?: MockAuth): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.auth = auth as unknown as typeof req.auth;
    next();
  });
  app.use('/files', cacheRouter);
  return app;
}

describe('GET /files/:contentHash/original', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockIsValidPreset.mockReturnValue(true);
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: true, context: { pageId: 'page-1' } });
    mockAssertFileAccess.mockResolvedValue({ allowed: true });
    mockOpenOriginal.mockImplementation(async () => opened('file-', 'data'));
    mockFilesQuery.mockResolvedValue({ sizeBytes: 1024, mimeType: 'application/pdf' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'test.pdf', title: 'Test', mimeType: 'application/pdf' });
    mockSanitizeFilename.mockReturnValue('test.pdf');
    mockIsDangerousMimeType.mockReturnValue(false);
  });

  it('returns 401 when no auth', async () => {
    const app = createApp();
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(401);
  });

  it('returns 400 for invalid content hash', async () => {
    mockIsValidContentHash.mockReturnValue(false);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get('/files/invalid-hash/original');
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('Invalid content hash');
  });

  it('returns 403 when access denied (decision)', async () => {
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: false });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(403);
  });

  it('returns 403 when authorizeFileAccess throws', async () => {
    mockAuthorizeFileAccess.mockRejectedValue(new Error('Auth error'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(403);
  });

  it('returns 404 when original not found', async () => {
    mockOpenOriginal.mockResolvedValue(null);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(404);
    expect(response.body.error).toContain('Original file not found');
  });

  it('returns file with correct headers', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
    expect(response.headers['x-content-hash']).toBe(VALID_HASH);
    expect(response.headers['cache-control']).toContain('max-age=31536000');
  });

  it('forces download for dangerous MIME type', async () => {
    mockIsDangerousMimeType.mockReturnValue(true);
    mockFilesQuery.mockResolvedValue({ sizeBytes: 100, mimeType: 'text/html' });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('attachment');
    expect(response.headers['content-security-policy']).toContain("sandbox");
  });

  it('uses inline disposition for safe MIME type', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
    expect(response.headers['content-disposition']).toContain('inline');
  });

  it('handles missing file record gracefully', async () => {
    mockFilesQuery.mockResolvedValue(null);
    mockPagesQuery.mockResolvedValue(null);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
  });

  it('uses title from page when no originalFileName', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 100, mimeType: null });
    mockPagesQuery.mockResolvedValue({ originalFileName: null, title: 'My Page Title', mimeType: 'application/pdf' });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
    expect(mockSanitizeFilename).toHaveBeenCalledWith('My Page Title');
  });

  it('uses page mimeType when file record lacks it', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 100, mimeType: null });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'file.pdf', title: null, mimeType: 'application/pdf' });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
  });

  it('returns 500 for unexpected errors', async () => {
    mockOpenOriginal.mockRejectedValue(new Error('Storage error'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(500);
  });

  it('handles decision context without pageId', async () => {
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: true, context: {} });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
  });

  it('returns 400 when InvalidContentHashError is thrown while opening the original', async () => {
    const { InvalidContentHashError } = await import('../../cache/content-store');
    mockOpenOriginal.mockRejectedValue(new InvalidContentHashError('bad'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('Invalid content hash');
  });
});

describe('GET /files/:contentHash/original — streaming', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: true, context: { pageId: 'page-1' } });
    mockFilesQuery.mockResolvedValue({ sizeBytes: 1024, mimeType: 'application/pdf' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'test.pdf', title: 'Test', mimeType: 'application/pdf' });
    mockSanitizeFilename.mockReturnValue('test.pdf');
    mockIsDangerousMimeType.mockReturnValue(false);
  });

  it('sends every chunk, with the length of what is stored rather than what the row says', async () => {
    mockOpenOriginal.mockResolvedValue(opened('one ', 'two ', 'three'));
    const response = await request(createApp({ userId: 'user-1' })).get(`/files/${VALID_HASH}/original`).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });
    expect(response.body.toString()).toBe('one two three');
    expect(response.headers['content-length']).toBe('13');
  });

  it('cuts the connection when reading fails part way, so nobody takes the file for complete', async () => {
    mockOpenOriginal.mockResolvedValue({
      size: 100,
      encrypted: true,
      stream: (async function* () {
        yield Buffer.from('some bytes');
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('tampered with');
      })(),
      close: mockClose,
    });
    await expect(request(createApp({ userId: 'user-1' })).get(`/files/${VALID_HASH}/original`)).rejects.toThrow();
  });

  it('answers HEAD without downloading the file', async () => {
    const stream = { [Symbol.asyncIterator]: vi.fn() };
    mockOpenOriginal.mockResolvedValue({ size: 5_000_000_000, encrypted: false, stream, close: mockClose });
    const response = await request(createApp({ userId: 'user-1' })).head(`/files/${VALID_HASH}/original`);
    expect(response.headers['content-length']).toBe('5000000000');
    expect(stream[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(mockClose).toHaveBeenCalled();
  });

  it('does not send a file the reader already has', async () => {
    const stream = { [Symbol.asyncIterator]: vi.fn() };
    mockOpenOriginal.mockResolvedValue({ size: 5_000_000_000, encrypted: false, stream, close: mockClose });
    const response = await request(createApp({ userId: 'user-1' }))
      .get(`/files/${VALID_HASH}/original`)
      .set('If-None-Match', `"${VALID_HASH}-original"`);
    expect(response.status).toBe(304);
    expect(response.headers['content-length']).toBeUndefined();
    expect(stream[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(mockClose).toHaveBeenCalled();
  });

  it('drops the file headers and ends the download when a lookup fails', async () => {
    mockOpenOriginal.mockResolvedValue(opened('file-data'));
    mockFilesQuery.mockRejectedValue(new Error('db down'));
    const response = await request(createApp({ userId: 'user-1' })).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(500);
    expect(response.headers['cache-control']).toBeUndefined();
    expect(mockClose).toHaveBeenCalled();
  });
});

describe('GET /files/:contentHash/:preset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockIsValidPreset.mockReturnValue(true);
    mockAssertFileAccess.mockResolvedValue({ allowed: true });
    mockGetCache.mockResolvedValue(Buffer.from('cached-data'));
  });

  it('returns 401 when no auth', async () => {
    const app = createApp();
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(401);
  });

  it('returns 400 for invalid content hash', async () => {
    mockIsValidContentHash.mockReturnValue(false);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get('/files/bad-hash/thumbnail');
    expect(response.status).toBe(400);
  });

  it('returns 400 for invalid preset', async () => {
    mockIsValidPreset.mockReturnValue(false);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/invalid!preset`);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('Invalid preset name');
  });

  it('returns 403 when access denied', async () => {
    mockAssertFileAccess.mockRejectedValue(new Error('No access'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(403);
  });

  it('returns 404 when cache not found', async () => {
    mockGetCache.mockResolvedValue(null);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(404);
    expect(response.body.error).toContain('File not found');
  });

  it('returns cached file with JPEG content type', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('image/jpeg');
  });

  it('returns webp content type for .webp preset', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail.webp`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('image/webp');
  });

  it('returns png content type for .png preset', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/preview.png`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
  });

  it('returns text content type for extracted-text.txt', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/extracted-text.txt`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
  });

  it('returns text content type for ocr-text.txt', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/ocr-text.txt`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
  });

  it('returns 304 when client has cached version', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app)
      .get(`/files/${VALID_HASH}/thumbnail`)
      .set('if-none-match', `"${VALID_HASH}-thumbnail"`);
    expect(response.status).toBe(304);
  });

  it('returns 500 on unexpected error', async () => {
    mockGetCache.mockRejectedValue(new Error('Read error'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(500);
  });

  it('returns 400 when InvalidContentHashError is thrown during cache retrieval (lines 239-240)', async () => {
    const { InvalidContentHashError } = await import('../../cache/content-store');
    mockGetCache.mockRejectedValue(new InvalidContentHashError('bad'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/thumbnail`);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('Invalid content hash');
  });
});

describe('GET /files/:contentHash/metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockAssertFileAccess.mockResolvedValue({ allowed: true });
    mockGetCacheMetadata.mockResolvedValue({
      thumbnail: {
        preset: 'thumbnail',
        size: 1024,
        mimeType: 'image/webp',
        createdAt: new Date('2024-01-01'),
        lastAccessed: new Date('2024-01-02'),
      },
    });
  });

  it('returns 401 when no auth', async () => {
    const app = createApp();
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(401);
  });

  it('returns 400 for invalid hash', async () => {
    mockIsValidContentHash.mockReturnValue(false);
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get('/files/bad/metadata');
    expect(response.status).toBe(400);
  });

  it('returns 403 when access denied', async () => {
    mockAssertFileAccess.mockRejectedValue(new Error('No access'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(403);
  });

  it('returns 404 when no metadata found', async () => {
    mockGetCacheMetadata.mockResolvedValue({});
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(404);
    expect(response.body.error).toContain('Metadata not found');
  });

  it('returns metadata with ISO date strings', async () => {
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(200);
    expect(response.body.presets).toBeDefined();
    expect(response.body.presets.thumbnail).toBeDefined();
    expect(response.body.presets.thumbnail.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(response.body.presets.thumbnail.lastAccessed).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });

  it('handles non-Date values in metadata', async () => {
    mockGetCacheMetadata.mockResolvedValue({
      thumbnail: {
        preset: 'thumbnail',
        size: 1024,
        mimeType: 'image/webp',
        createdAt: '2024-01-01T00:00:00Z',
        lastAccessed: '2024-01-02T00:00:00Z',
      },
    });
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(200);
    expect(response.body.presets.thumbnail.createdAt).toBeDefined();
  });

  it('returns 500 on unexpected error', async () => {
    mockGetCacheMetadata.mockRejectedValue(new Error('Storage error'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(500);
  });

  it('returns 400 when InvalidContentHashError thrown during getCacheMetadata (lines 57-58)', async () => {
    const { InvalidContentHashError } = await import('../../cache/content-store');
    mockGetCacheMetadata.mockRejectedValue(new InvalidContentHashError('bad-hash'));
    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/metadata`);
    expect(response.status).toBe(400);
    expect(response.body.error).toContain('Invalid content hash');
  });
});

describe('GET /files/:contentHash/original — content-type lockdown', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: true, context: { pageId: 'page-1' } });
    mockAssertFileAccess.mockResolvedValue({ allowed: true });
    mockOpenOriginal.mockImplementation(async () => opened('file-', 'data'));
    mockSanitizeFilename.mockImplementation((f: string) => f || 'file');
    mockIsDangerousMimeType.mockImplementation((mime: string) => {
      if (typeof mime !== 'string') return false;
      return [
        'text/html',
        'application/xhtml+xml',
        'image/svg+xml',
        'application/xml',
        'text/xml',
      ].includes(mime.toLowerCase().split(';')[0].trim());
    });
  });

  it('serves the stored mimeType inline for safe, well-formed types', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 256, mimeType: 'image/png' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'pic.png', mimeType: 'image/png' });

    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toMatch(/^inline/);
  });

  it('forces attachment for script-active stored mimeTypes', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 256, mimeType: 'text/html' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'index.html', mimeType: 'text/html' });

    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('forces attachment and falls back to octet-stream when stored mimeType is missing', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 256, mimeType: null });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'mystery', mimeType: null });

    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/octet-stream/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('treats whitespace-only stored mimeType as missing and forces attachment', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 256, mimeType: '   ' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'mystery', mimeType: '   ' });

    const app = createApp({ userId: 'user-1' });
    const response = await request(app).get(`/files/${VALID_HASH}/original`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/octet-stream/);
    expect(response.headers['content-disposition']).toMatch(/^attachment/);
  });

  it('ignores caller-supplied query-param hints and trusts the stored mimeType', async () => {
    mockFilesQuery.mockResolvedValue({ sizeBytes: 256, mimeType: 'image/png' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'pic.png', mimeType: 'image/png' });

    const app = createApp({ userId: 'user-1' });
    const response = await request(app)
      .get(`/files/${VALID_HASH}/original`)
      .query({ type: 'text/html', contentType: 'application/javascript' });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(response.headers['content-disposition']).toMatch(/^inline/);
  });
});

describe('content that was taken down', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsValidContentHash.mockReturnValue(true);
    mockIsValidPreset.mockReturnValue(true);
    mockAssertFileAccess.mockResolvedValue({ allowed: true });
    mockAuthorizeFileAccess.mockResolvedValue({ allowed: true, context: { pageId: 'page-1' } });
    mockIsHashBlocked.mockResolvedValue(true);
  });

  it.each(['original', 'metadata', 'thumbnail.webp'])('answers 410 for /:contentHash/%s of a blocked hash and reads nothing', async (suffix) => {
    const app = createApp({ userId: 'user-1' });

    const response = await request(app).get(`/files/${VALID_HASH}/${suffix}`);

    expect(response.status).toBe(410);
    expect(response.body).toEqual({ error: 'This file has been removed' });
    expect(mockIsHashBlocked).toHaveBeenCalledWith(VALID_HASH);
    expect(mockOpenOriginal).not.toHaveBeenCalled();
    expect(mockGetCache).not.toHaveBeenCalled();
    expect(mockGetCacheMetadata).not.toHaveBeenCalled();
  });

  it('fails closed when the blocklist cannot be read', async () => {
    mockIsHashBlocked.mockRejectedValue(new Error('db down'));
    const app = createApp({ userId: 'user-1' });

    const response = await request(app).get(`/files/${VALID_HASH}/original`);

    expect(response.status).toBe(500);
    expect(mockOpenOriginal).not.toHaveBeenCalled();
  });

  it('serves a hash that is not blocked as before', async () => {
    mockIsHashBlocked.mockResolvedValue(false);
    mockOpenOriginal.mockImplementation(async () => opened('file-', 'data'));
    mockFilesQuery.mockResolvedValue({ sizeBytes: 1024, mimeType: 'application/pdf' });
    mockPagesQuery.mockResolvedValue({ originalFileName: 'test.pdf', title: 'Test', mimeType: 'application/pdf' });
    const app = createApp({ userId: 'user-1' });

    const response = await request(app).get(`/files/${VALID_HASH}/original`);
    expect(response.status).toBe(200);
  });
});
