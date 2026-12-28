// @vitest-environment node
/**
 * Security audit tests for /api/files/[id]/convert-to-document
 * Verifies auditRequest is called for POST (write, convert).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  authenticateRequestWithOptions: vi.fn(),
  isAuthError: vi.fn((result: unknown) => result && typeof result === 'object' && 'error' in result),
}));

vi.mock('@pagespace/db/db', () => ({
  db: {
    query: { pages: { findFirst: vi.fn() } },
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'new-page-1', title: 'Converted', type: 'DOCUMENT' }]),
      }),
    }),
  },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn(),
}));
vi.mock('@pagespace/db/schema/core', () => ({
  pages: { id: 'id' },
}));

vi.mock('@pagespace/lib/utils/enums', () => ({
    PageType: { DOCUMENT: 'DOCUMENT', FILE: 'FILE' },
}));
vi.mock('@pagespace/lib/permissions/permissions', () => ({
  explainSignInRefusal: vi.fn().mockResolvedValue(null),
    canUserEditPage: vi.fn().mockResolvedValue(true),
    canUserViewPage: vi.fn().mockResolvedValue(true),
}));
vi.mock('@pagespace/lib/content/page-type-validators', () => ({
    canConvertToType: vi.fn().mockReturnValue(true),
}));
vi.mock('@pagespace/lib/services/validated-service-token', () => ({
    createPageServiceToken: vi.fn().mockResolvedValue({ token: 'mock-token' }),
}));

vi.mock('@paralleldrive/cuid2', () => ({
  createId: vi.fn().mockReturnValue('new-page-1'),
  init: vi.fn(() => vi.fn(() => 'test-cuid')),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastPageEvent: vi.fn().mockResolvedValue(undefined),
  createPageEventPayload: vi.fn(),
}));

vi.mock('@pagespace/lib/monitoring/activity-logger', () => ({
  getActorInfo: vi.fn().mockResolvedValue({ actorEmail: 'test@example.com' }),
  logFileActivity: vi.fn(),
  logPageActivity: vi.fn(),
}));

vi.mock('@pagespace/lib/logging/logger-config', () => ({
    loggers: {
    api: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    security: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  },

  logger: { child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })) },
}));
const mockIsHashBlocked = vi.fn().mockResolvedValue(false);
vi.mock('@pagespace/lib/content-safety/blocklist', () => ({
  isHashBlocked: (...args: unknown[]) => mockIsHashBlocked(...args),
}));

vi.mock('@pagespace/lib/audit/audit-log', () => ({
    audit: vi.fn(),
    auditRequest: vi.fn(),
}));

import { POST } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { createPageServiceToken } from '@pagespace/lib/services/validated-service-token';
import { canUserEditPage, canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockUserId = 'user_123';
const mockFileId = 'file-1';

const mockAuth = () => {
  vi.mocked(authenticateRequestWithOptions).mockResolvedValue({
    userId: mockUserId,
    tokenVersion: 0,
    tokenType: 'session' as const,
    sessionId: 'test-session',
    role: 'user' as const,
    adminRoleVersion: 0,
  });
};

describe('POST /api/files/[id]/convert-to-document audit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
    vi.mocked(db.query.pages.findFirst).mockResolvedValue({
      id: mockFileId,
      title: 'test.docx',
      type: 'FILE',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filePath: 'hash-123',
      position: 0,
      driveId: 'drive-1',
      parentId: null,
      originalFileName: 'test.docx',
    } as never);
    // Mock fetch for processor
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('<p>Converted</p>'));
  });

  it('answers a neutral 410 for a file that was taken down, without asking the processor for it', async () => {
    mockIsHashBlocked.mockResolvedValueOnce(true);
    const request = new Request('http://localhost/api/files/file-1/convert-to-document', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Converted Document' }),
    });

    const response = await POST(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ error: 'This file has been removed' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('logs write audit event with convert action', async () => {
    const request = new Request('http://localhost/api/files/file-1/convert-to-document', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Converted Document' }),
    });

    await POST(request as never, { params: Promise.resolve({ id: mockFileId }) });

    expect(auditRequest).toHaveBeenCalledWith(
      request,
      { eventType: 'data.write', userId: mockUserId, resourceType: 'file', resourceId: mockFileId, details: { action: 'convert' } }
    );
  });
});

describe('POST /api/files/[id]/convert-to-document conversion', () => {
  const convert = (signal?: AbortSignal) =>
    POST(
      new Request('http://localhost/api/files/file-1/convert-to-document', {
        method: 'POST',
        body: JSON.stringify({ title: 'Converted Document' }),
        signal,
      }) as never,
      { params: Promise.resolve({ id: mockFileId }) },
    );
  const processorAnswers = (status: number, error: string) =>
    vi.mocked(globalThis.fetch).mockResolvedValue(Response.json({ error }, { status }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth();
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('<p>Converted</p>'));
  });

  it('has the processor convert the page, and stores exactly the HTML it answers with', async () => {
    const response = await convert();

    expect(response.status).toBe(200);
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0];
    expect(String(url)).toMatch(/\/api\/convert\/word\/file-1$/);
    expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer mock-token' } });
    expect(createPageServiceToken).toHaveBeenCalledWith(expect.anything(), mockFileId, ['files:read'], '5m');
    const { values } = vi.mocked(db.insert).mock.results[0].value;
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ content: '<p>Converted</p>' }));
  });

  it.each([
    [canUserViewPage, 'You do not have access to this file'],
    [canUserEditPage, 'You do not have permission to convert this file'],
  ])('asks the processor for nothing without view and edit access', async (check, error) => {
    vi.mocked(check).mockResolvedValueOnce(false);
    const response = await convert();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [503, 'The server is busy with other files.'],
    [504, 'This Word document took longer than 30 seconds to convert.'],
  ])('passes on the reason in a %i, and creates no page', async (status, error) => {
    processorAnswers(status, error);
    const response = await convert();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('answers 410 when the file was taken down in the meantime', async () => {
    processorAnswers(410, 'This file has been removed');
    expect((await convert()).status).toBe(410);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('does not show other processor errors', async () => {
    processorAnswers(500, 'internal detail');
    const response = await convert();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to convert document' });
  });

  it('says so when the processor does not answer in time', async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const response = await convert();
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ error: expect.stringMatching(/took too long/) });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('hangs up on the processor when the person leaves, and creates no page', async () => {
    const leaving = new AbortController();
    vi.mocked(globalThis.fetch).mockImplementation((_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        leaving.abort();
      }));
    await convert(leaving.signal);
    expect(vi.mocked(globalThis.fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// Route contracts stub authorization; policy decisions are covered by principal-permissions integration tests.
vi.mock('@/lib/auth/principal-permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/principal-permissions')>();
  const permissions = await import('@pagespace/lib/permissions/permissions');
  return { ...actual,
    canPrincipalViewPage: (auth: { userId: string }, resourceId: string) => permissions.canUserViewPage(credentialActor(auth.userId, null), resourceId),
    canPrincipalEditPage: (auth: { userId: string }, resourceId: string) => permissions.canUserEditPage(credentialActor(auth.userId, null), resourceId),
  };
});
