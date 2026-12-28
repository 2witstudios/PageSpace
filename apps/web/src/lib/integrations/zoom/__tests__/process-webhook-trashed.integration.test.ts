// @vitest-environment node
/**
 * #3562: a recording that finishes while its target drive is in the trash spends nothing, and its page waits there for
 * the drive to come back.
 *
 * REAL: Postgres, page creation, and the routes that trash and restore a drive. Faked: Zoom's API, the model, usage
 * billing, object storage, and the credit hold, which grants whatever is asked, so a page without a summary was never up to the gate.
 *
 * Requires DATABASE_URL → a migrated Postgres. Deletes every row it creates.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { NextRequest } from 'next/server';

const { mockGenerateText, mockHold } = vi.hoisted(() => ({
  mockGenerateText: vi.fn(),
  mockHold: vi.fn(async (): Promise<Record<string, unknown>> => ({ allowed: true, walletId: 'wallet-1', release: () => {} })),
}));

vi.mock('ai', async (importOriginal) => ({ ...(await importOriginal<typeof import('ai')>()), generateText: mockGenerateText }));
vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: vi.fn(async () => ({ model: {}, provider: 'anthropic', modelName: 'm' })),
}));
vi.mock('@/lib/ai/core/user-credit-hold', () => ({ acquireUserCreditHold: mockHold }));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/ai-monitoring')>()),
  AIMonitoring: { trackUsage: vi.fn(async () => {}) },
}));
// Object storage: page versions, and published sites, of which this drive has none.
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: vi.fn(async () => ({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false })),
}));
vi.mock('@/lib/drives/drive-trash-sites', () => ({
  takeTrashedDriveSitesOffline: vi.fn(async () => ({ status: 'none' })),
  bringRestoredDriveSitesBack: vi.fn(async () => ({ status: 'none' })),
}));
vi.mock('../token-refresh', () => ({
  getValidZoomAccessToken: vi.fn(async () => ({ success: true, accessToken: 'tok' })),
}));
vi.mock('../zoom-api-client', () => ({
  getRecordings: vi.fn(async () => ({
    success: true,
    data: { recording_files: [{ file_type: 'TRANSCRIPT', download_url: 'https://zoom.example/t.vtt' }] },
  })),
  downloadTranscript: vi.fn(async () => ({
    success: true,
    data: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nAda: We ship Friday.\n',
  })),
}));

import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import type { ZoomConnection } from '@pagespace/db/schema/zoom';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { DRIVE_TRASHED_TRIGGER_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { ensureTestDb } from '@/test/ensure-test-db';
import { DELETE as trashDrive } from '@/app/api/drives/[driveId]/route';
import { POST as restoreDrive } from '@/app/api/drives/[driveId]/restore/route';
import { GET as listPages } from '@/app/api/drives/[driveId]/pages/route';
import { GET as openPage } from '@/app/api/pages/[pageId]/route';
import { processZoomWebhook } from '../process-webhook';

let userId: string;
let token: string;

beforeAll(async () => {
  await ensureTestDb();
  userId = (await factories.createUser()).id;
  token = await sessionService.createSession({ userId, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
});

afterAll(async () => {
  if (!userId) return;
  await deleteDrives(eq(drives.ownerId, userId));
  // Tried again when an activity entry still being written in the background deadlocks with it.
  await vi.waitFor(async () => { await db.delete(users).where(eq(users.id, userId)); }, { timeout: 5_000 });
});

beforeEach(() => {
  mockHold.mockClear();
  mockGenerateText.mockReset().mockImplementation(async ({ system }: { system: string }) => ({
    text: system.startsWith('Extract') ? '[{"text":"Ship it"}]' : '- Decided to ship Friday',
    usage: { inputTokens: 10, outputTokens: 5 },
  }));
});

const call = async (route: typeof trashDrive | typeof restoreDrive | typeof listPages, driveId: string, method: string) => {
  const response = await route(
    new NextRequest(`http://localhost/api/drives/${driveId}`, { method, headers: { authorization: `Bearer ${token}` } }),
    { params: Promise.resolve({ driveId }) },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response;
};

/** The page as the app loads it, for the line under a document's title. */
async function opened(pageId: string): Promise<{ content: string; summarySkipped?: string }> {
  const response = await openPage(
    new NextRequest(`http://localhost/api/pages/${pageId}`, { headers: { authorization: `Bearer ${token}` } }),
    { params: Promise.resolve({ pageId }) },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
}

async function finishRecording(driveId: string, folderId: string | null) {
  const connection = {
    id: createId(), userId, zoomUserId: 'host', zoomAccountId: 'acct', targetDriveId: driveId, targetFolderId: folderId,
    status: 'active', includeTranscript: true, includeAiSummary: true, includeActionItems: true,
  } as unknown as ZoomConnection;
  await processZoomWebhook({
    event: 'recording.transcript_completed',
    payload: {
      account_id: 'acct',
      object: { uuid: createId(), host_id: 'host', host_email: 'host@example.com', topic: 'Standup', start_time: '2026-09-01T10:00:00Z', duration: 15 },
    },
  }, connection);
  const [page] = await db.select().from(pages).where(and(eq(pages.driveId, driveId), eq(pages.type, 'DOCUMENT')));
  const [created] = page ? await db.select().from(activityLogs).where(and(eq(activityLogs.pageId, page.id), eq(activityLogs.operation, 'create'))) : [];
  return { page, metadata: created?.metadata };
}

async function targetDrive() {
  const drive = await factories.createDrive(userId, { name: 'Meetings', slug: `meetings-${createId()}` });
  const folder = await factories.createPage(drive.id, { type: 'FOLDER', title: 'Recordings', content: '' });
  return { driveId: drive.id, folderId: folder.id };
}

describe('a transcript without a summary (#3572)', () => {
  const TRASHED = 'No AI summary or action items. Skipped: this drive was in the trash when the recording was ready.';

  it('should say why when it is opened, and keep it out of the text an agent reads', async () => {
    const { driveId, folderId } = await targetDrive();
    await call(trashDrive, driveId, 'DELETE');
    const { page } = await finishRecording(driveId, folderId);
    await call(restoreDrive, driveId, 'POST');

    const shown = await opened(page.id);
    expect(shown.summarySkipped).toBe(TRASHED);
    expect(shown.content).toContain('We ship Friday');
    expect(shown.content).not.toMatch(/skipped|trash/i);
  });

  it('should give the reason the credit gate gave', async () => {
    mockHold.mockResolvedValueOnce({ allowed: false, reason: 'source_refused', refusal: { source: 'drive_wallet', reason: 'drive_wallet_empty', options: [] } });
    const { driveId, folderId } = await targetDrive();
    const { page } = await finishRecording(driveId, folderId);
    expect((await opened(page.id)).summarySkipped).toBe('No AI summary or action items. Skipped: the drive wallet was empty.');
  });

  it('should say nothing on a summarised transcript or an ordinary document', async () => {
    const { driveId, folderId } = await targetDrive();
    const { page } = await finishRecording(driveId, folderId);
    const document = await factories.createPage(driveId, { type: 'DOCUMENT', title: 'Notes', content: '<p>Hi</p>' });
    expect(await opened(page.id)).not.toHaveProperty('summarySkipped');
    expect(await opened(document.id)).not.toHaveProperty('summarySkipped');
  });
});

describe('a Zoom recording whose target drive is in the trash', () => {
  it.each([['a folder', true], ['the top of the drive', false]])('filed in %s: should spend nothing, keep the transcript and say why', async (_where, inFolder) => {
    const { driveId, folderId } = await targetDrive();
    await call(trashDrive, driveId, 'DELETE');

    const { page, metadata } = await finishRecording(driveId, inFolder ? folderId : null);

    expect(mockHold).not.toHaveBeenCalled();
    expect(mockGenerateText).not.toHaveBeenCalled();
    expect(page.content).toContain('We ship Friday');
    expect(page.content).not.toContain('<h2>Summary</h2>');
    expect(metadata).toMatchObject({ source: 'zoom_transcript', aiEnrichmentSkipped: DRIVE_TRASHED_TRIGGER_REASON });

    await call(restoreDrive, driveId, 'POST');
    expect(await (await call(listPages, driveId, 'GET')).text()).toContain(page.id);
    expect((await db.select().from(pages).where(eq(pages.id, page.id)))[0]).toMatchObject({ isTrashed: false, parentId: inFolder ? folderId : null });
  });

  it('should summarise again once the drive is back', async () => {
    const { driveId, folderId } = await targetDrive();
    await call(trashDrive, driveId, 'DELETE');
    await call(restoreDrive, driveId, 'POST');

    const { page, metadata } = await finishRecording(driveId, folderId);

    expect(mockHold).toHaveBeenCalledTimes(1);
    expect(page.content).toContain('Decided to ship Friday');
    expect(metadata).not.toHaveProperty('aiEnrichmentSkipped');
  });
});
