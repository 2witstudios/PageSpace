import { beforeEach, describe, expect, test, vi } from 'vitest';
import { GET } from '../route';
import { authenticateRequestWithOptions, canPrincipalViewPage, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const query = vi.hoisted(() => ({
  select: vi.fn(),
  from: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
}));

vi.mock('@pagespace/db/db', () => ({ db: { select: query.select } }));
vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  canPrincipalViewPage: vi.fn(),
  isAuthError: vi.fn(),
}));
vi.mock('@/lib/auth/request-actor', () => ({
  actorFromAuth: vi.fn(),
  deniedResponse: vi.fn((_actor, _id, refusal: Response) => refusal),
}));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));

const read = (after = '-1') => GET(
  new Request(`https://example.test/api/canvas/canvas-1/content?after=${after}`),
  { params: Promise.resolve({ pageId: 'canvas-1' }) },
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({ userId: 'user-1' } as never);
  vi.mocked(isAuthError).mockReturnValue(false);
  vi.mocked(canPrincipalViewPage).mockResolvedValue(true);
  query.select.mockReturnValue(query);
  query.from.mockReturnValue(query);
  query.where.mockReturnValue(query);
  query.limit.mockResolvedValue([{ contentRevision: 4, content: '<h1>Canvas</h1>', contentMode: 'html' }]);
});

describe('GET /api/canvas/[pageId]/content', () => {
  test('checks permission before reading the Canvas source', async () => {
    vi.mocked(canPrincipalViewPage).mockResolvedValue(false);
    const response = await read();
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(query.select).not.toHaveBeenCalled();
  });

  test.each(['4', '5'])('returns only the server revision when the client has revision %s', async (after) => {
    const response = await read(after);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ contentRevision: 4 });
    expect(auditRequest).not.toHaveBeenCalled();
  });

  test.each(['<h1>Canvas</h1>', ''])('returns newer HTML and its matching revision (%j)', async (content) => {
    query.limit.mockResolvedValue([{ contentRevision: 4, content, contentMode: 'html' }]);
    const response = await read('3');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ contentRevision: 4, content, contentMode: 'html' });
    expect(auditRequest).toHaveBeenCalledOnce();
  });

  test('rejects an invalid revision before querying the source', async () => {
    expect((await read('3.5')).status).toBe(400);
    expect(query.select).not.toHaveBeenCalled();
  });

  test('returns 404 when the authorized query finds no active Canvas', async () => {
    query.limit.mockResolvedValue([]);
    expect((await read()).status).toBe(404);
  });
});
