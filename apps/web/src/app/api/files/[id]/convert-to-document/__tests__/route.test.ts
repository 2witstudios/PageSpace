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

const mockReadHead = vi.fn();
vi.mock('@/lib/storage/s3-objects', () => ({
  SNIFF_BYTES: 4096,
  readS3ObjectBounded: (...args: unknown[]) => mockReadHead(...args),
}));

import { POST } from '../route';
import { authenticateRequestWithOptions } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { db } from '@pagespace/db/db';
import { broadcastPageEvent } from '@/lib/websocket';
import { createPageServiceToken } from '@pagespace/lib/services/validated-service-token';
import { canUserEditPage, canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

const mockUserId = 'user_123';
const mockFileId = 'file-1';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX_HEAD = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00];
const DOC_HEAD = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const stored = (head: number[]) => ({ bytes: new Uint8Array(head), complete: false });

const mockFile = (mimeType: string, filePath = 'hash-123') =>
  vi.mocked(db.query.pages.findFirst).mockResolvedValue({
    id: mockFileId,
    title: 'test.docx',
    type: 'FILE',
    mimeType,
    filePath,
    position: 0,
    driveId: 'drive-1',
    drive: { id: 'drive-1' },
    parentId: null,
    originalFileName: 'test.docx',
  } as never);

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
    mockFile(DOCX_MIME);
    mockReadHead.mockResolvedValue(stored(DOCX_HEAD));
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
    mockFile(DOCX_MIME);
    mockReadHead.mockResolvedValue(stored(DOCX_HEAD));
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
    [413, 'Word documents over 50 MB can\'t be converted.'],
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
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await convert(leaving.signal);
    expect(vi.mocked(globalThis.fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(db.insert).not.toHaveBeenCalled();
    expect(response.status).toBe(499);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('creates no page when the person leaves just after the conversion ended', async () => {
    const leaving = new AbortController();
    const converted = new Response('<p>Converted</p>');
    vi.spyOn(converted, 'text').mockImplementation(async () => {
      leaving.abort();
      return '<p>Converted</p>';
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(converted);
    expect((await convert(leaving.signal)).status).toBe(499);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('keeps, and announces, the page when the person leaves while it is being saved', async () => {
    const leaving = new AbortController();
    vi.mocked(db.insert).mockReturnValueOnce({
      values: () => ({
        returning: async () => {
          leaving.abort();
          return [{ id: 'new-page-1', title: 'Converted', type: 'DOCUMENT' }];
        },
      }),
    } as never);
    expect((await convert(leaving.signal)).status).toBe(200);
    expect(broadcastPageEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an old .doc file', 'application/msword', DOC_HEAD],
    ['an old .doc file stored with the .docx type', DOCX_MIME, DOC_HEAD],
    ['rich text named .doc', 'application/msword', [...Buffer.from('{\\rtf1')]],
  ])('says %s has to be saved as .docx, without asking the processor', async (_name, mimeType, head) => {
    mockFile(mimeType);
    mockReadHead.mockResolvedValue(stored(head));
    const response = await convert();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringMatching(/save it as \.docx/) });
    expect(createPageServiceToken).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('converts a .docx file that is stored with the .doc type', async () => {
    const hash = 'a'.repeat(64);
    mockFile('application/msword', `files/${hash}/original`);
    expect((await convert()).status).toBe(200);
    expect(mockReadHead.mock.calls[0][2]).toBe(`files/${hash}/original`);
  });

  it.each([
    ['is missing', () => mockReadHead.mockResolvedValue(null)],
    ['cannot be read', () => mockReadHead.mockRejectedValue(new Error('storage down'))],
    ['is encrypted', () => mockReadHead.mockResolvedValue(stored([...Buffer.from('PSE1')]))],
  ])('leaves the answer to the processor when the stored file %s', async (_name, arrange) => {
    arrange();
    processorAnswers(404, 'Original file not found');
    const response = await convert();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(await response.json()).toEqual({ error: 'Failed to convert document' });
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
