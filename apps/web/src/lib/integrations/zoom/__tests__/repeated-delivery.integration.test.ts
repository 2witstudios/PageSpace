// @vitest-environment node
/**
 * #3575: Zoom may deliver an event more than once. One recording gives one transcript page, one set of AI calls, one set
 * of credit reservations and one run of each workflow, however often and however close together it arrives. A summary
 * lost to a failed AI call says so on the page.
 *
 * REAL: the webhook route and its signature check, Postgres, page creation, the workflow executor and its run records.
 * Faked: Zoom's API, the model, usage billing, object storage, and the credit gate, which counts what it is asked for.
 *
 * Requires DATABASE_URL → a migrated Postgres. Deletes every row it creates.
 */
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';

const { mockGenerateText, mockGate, mockProvider, mockRecordings, mockDownload, mockPageVersion, afterTasks } = vi.hoisted(() => ({
  mockGenerateText: vi.fn(),
  mockGate: vi.fn(),
  mockProvider: vi.fn(),
  mockRecordings: vi.fn(),
  mockDownload: vi.fn(),
  mockPageVersion: vi.fn(),
  afterTasks: [] as Promise<unknown>[],
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => { afterTasks.push(task()); },
}));
vi.mock('ai', async (importOriginal) => ({ ...(await importOriginal<typeof import('ai')>()), generateText: mockGenerateText }));
vi.mock('@/lib/ai/core/provider-factory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/core/provider-factory')>()),
  createAIProvider: mockProvider,
}));
vi.mock('@pagespace/lib/billing/credit-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/billing/credit-gate')>()),
  canConsumeAI: mockGate,
}));
vi.mock('@pagespace/lib/monitoring/ai-monitoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/monitoring/ai-monitoring')>()),
  AIMonitoring: { trackUsage: vi.fn(async () => {}) },
}));
vi.mock('@pagespace/lib/services/page-version-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/services/page-version-service')>()),
  createPageVersion: mockPageVersion,
}));
vi.mock('../token-refresh', () => ({ getValidZoomAccessToken: vi.fn(async () => ({ success: true, accessToken: 'tok' })) }));
vi.mock('../zoom-api-client', () => ({ getRecordings: mockRecordings, downloadTranscript: mockDownload }));

import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { webhookTriggers } from '@pagespace/db/schema/webhook-triggers';
import { workflowRuns } from '@pagespace/db/schema/workflow-runs';
import { workflows } from '@pagespace/db/schema/workflows';
import { zoomConnections } from '@pagespace/db/schema/zoom';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import '@/lib/ai/core/ai-tools';
import { ensureTestDb } from '@/test/ensure-test-db';
import { POST } from '@/app/api/integrations/zoom/webhook/route';
import { zoomEventKey } from '../event-once';
import { findSummarySkipped } from '../summary-skipped';

const SECRET = 'test-zoom-webhook-secret';
const TRANSCRIPT_EVENT = 'recording.transcript_completed';
const originalSecret = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;

let userId: string;
let driveId: string;
let host: string;
let connectionId: string;

interface EventFile { id?: string; file_type?: string; recording_type?: string; recording_start?: string }
interface Recording { uuid: string; fileId?: string; files?: EventFile[]; event?: string; eventTs?: number }

/** One delivery, signed the way Zoom signs it. Returns once the route's background work is done. */
async function deliver({ uuid, fileId = 'file-1', files = [{ id: fileId, file_type: 'TRANSCRIPT' }], event = TRANSCRIPT_EVENT, eventTs = 1_788_256_800_000 }: Recording): Promise<void> {
  const body = JSON.stringify({
    event,
    event_ts: eventTs,
    // Not the same on every delivery, so nothing may take it for part of the recording.
    download_token: createId(),
    payload: {
      account_id: 'acct',
      object: {
        uuid, host_id: host, host_email: 'host@example.com', topic: 'Standup', start_time: '2026-09-01T10:00:00Z', duration: 15,
        ...(event.startsWith('recording.') ? { recording_files: files } : {}),
      },
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${crypto.createHmac('sha256', SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  const response = await POST(new Request('http://localhost/api/integrations/zoom/webhook', {
    method: 'POST', body, headers: { 'x-zm-signature': signature, 'x-zm-request-timestamp': timestamp },
  }));
  expect(response.status).toBe(200);
  await Promise.all(afterTasks);
}

const transcripts = () => db.select().from(pages).where(and(eq(pages.driveId, driveId), eq(pages.type, 'DOCUMENT')));
const runs = async () => (await db.select({ run: workflowRuns }).from(workflowRuns)
  .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId)).where(eq(workflows.driveId, driveId))).map(({ run }) => run);
const trigger = async () => (await db.select().from(webhookTriggers).where(eq(webhookTriggers.connectionId, connectionId)))[0];
/** Summary and action-item calls. A workflow's own model call has neither prompt. */
const enrichmentCalls = () => mockGenerateText.mock.calls.filter(([{ system }]) => /^(Summarize|Extract)/.test(String(system)));

async function addWorkflow(eventType = TRANSCRIPT_EVENT) {
  const agent = await factories.createPage(driveId, { title: 'Agent', type: 'AI_CHAT', aiProvider: 'anthropic', aiModel: 'anthropic/claude-haiku-5.5' });
  const [workflow] = await db.insert(workflows).values({ driveId, createdBy: userId, agentPageId: agent.id, name: 'Digest', prompt: 'summarize', triggerType: 'event' }).returning();
  await db.insert(webhookTriggers).values({ workflowId: workflow.id, connectionId, provider: 'zoom', eventType });
}

const answers = async ({ system }: { system?: unknown }) => {
  await new Promise((resolve) => setTimeout(resolve, 40));
  const usage = { inputTokens: 10, outputTokens: 5 };
  const text = String(system).startsWith('Extract') ? '[{"text":"Ship it"}]' : '- Decided to ship Friday';
  return { text, steps: [{ text, toolCalls: [] }], usage, totalUsage: usage, response: { messages: [] }, finishReason: 'stop' };
};

beforeAll(async () => {
  await ensureTestDb();
  process.env.ZOOM_WEBHOOK_SECRET_TOKEN = SECRET;
});

beforeEach(async () => {
  afterTasks.length = 0;
  mockGenerateText.mockReset().mockImplementation(answers);
  mockGate.mockReset().mockResolvedValue({ allowed: true, reason: 'ok', walletId: 'wallet-1' });
  mockProvider.mockReset().mockResolvedValue({ model: {}, provider: 'anthropic', modelName: 'm', keySource: 'managed' });
  mockRecordings.mockReset().mockResolvedValue({ success: true, data: { recording_files: [{ id: 'file-1', file_type: 'TRANSCRIPT', download_url: 'https://zoom.example/t.vtt' }] } });
  mockDownload.mockReset().mockResolvedValue({ success: true, data: 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nAda: We ship Friday.\n' });
  mockPageVersion.mockReset().mockResolvedValue({ id: 'test-version', contentRef: 'test-ref', contentSize: 0, compressed: false });
  host = createId();
  userId = (await factories.createUser({ subscriptionTier: 'pro' })).id;
  driveId = (await factories.createDrive(userId, { name: 'Meetings', slug: `meetings-${createId()}` })).id;
  [{ id: connectionId }] = await db.insert(zoomConnections).values({
    userId, accessToken: 'enc', zoomUserId: host, zoomAccountId: 'acct', zoomEmail: 'host@example.com', targetDriveId: driveId,
  }).returning({ id: zoomConnections.id });
});

afterEach(async () => {
  await db.delete(workflows).where(eq(workflows.driveId, driveId));
  await deleteDrives(eq(drives.id, driveId));
  // Tried again when an activity entry still being written in the background deadlocks with it.
  await vi.waitFor(async () => { await db.delete(users).where(eq(users.id, userId)); }, { timeout: 5_000 });
});

afterAll(() => {
  if (originalSecret === undefined) delete process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  else process.env.ZOOM_WEBHOOK_SECRET_TOKEN = originalSecret;
});

describe('the same recording delivered again', () => {
  async function expectHandledOnce() {
    expect(await transcripts()).toHaveLength(1);
    expect(enrichmentCalls()).toHaveLength(2);
    expect(await runs()).toMatchObject([{ status: 'success', error: null }]);
    expect(mockGenerateText).toHaveBeenCalledTimes(3);
    // One for the summary and action items, one for the workflow.
    expect(mockGate).toHaveBeenCalledTimes(2);
    expect(await trigger()).toMatchObject({ lastFiredAt: expect.any(Date), lastFireError: null });
  }

  it('should be handled once when the deliveries follow each other', async () => {
    await addWorkflow();
    const uuid = createId();
    await deliver({ uuid });
    await deliver({ uuid });
    await expectHandledOnce();
  });

  it('should be handled once when the deliveries arrive together', async () => {
    await addWorkflow();
    const uuid = createId();
    await Promise.all([deliver({ uuid }), deliver({ uuid }), deliver({ uuid })]);
    await expectHandledOnce();
  });

  it('should not bring back a transcript its person deleted', async () => {
    const uuid = createId();
    await deliver({ uuid });
    await db.delete(pages).where(and(eq(pages.driveId, driveId), eq(pages.type, 'DOCUMENT')));
    await deliver({ uuid });
    expect(await transcripts()).toEqual([]);
    expect(enrichmentCalls()).toHaveLength(2);
  });

  it('should not go to a second place when the target drive changed in between', async () => {
    const uuid = createId();
    await deliver({ uuid });
    const other = await factories.createDrive(userId, { name: 'Other', slug: `other-${createId()}` });
    await db.update(zoomConnections).set({ targetDriveId: other.id }).where(eq(zoomConnections.id, connectionId));
    await deliver({ uuid });
    expect(await db.select().from(pages).where(eq(pages.driveId, other.id))).toEqual([]);
    await deleteDrives(eq(drives.id, other.id));
  });
});

describe('a delivery that failed before its page was made', () => {
  const failures: Record<string, () => void> = {
    'Zoom did not list the recording': () => { mockRecordings.mockResolvedValueOnce({ success: false, error: 'Zoom API error: 500' }); },
    'the transcript did not download': () => { mockDownload.mockResolvedValueOnce({ success: false, error: 'Download failed: 500' }); },
    'the work threw': () => { mockDownload.mockRejectedValueOnce(new Error('socket hang up')); },
  };

  it.each(Object.keys(failures))('should succeed when delivered again, after %s', async (failure) => {
    const uuid = createId();
    failures[failure]();
    await deliver({ uuid });
    expect(await transcripts()).toEqual([]);
    await deliver({ uuid });
    expect(await transcripts()).toHaveLength(1);
  });

  it.each(Object.keys(failures))('should leave it to the one that arrived with it, when %s', async (failure) => {
    const uuid = createId();
    failures[failure]();
    await Promise.all([deliver({ uuid }), deliver({ uuid })]);
    expect(await transcripts()).toHaveLength(1);
  });
});

describe('a delivery whose lock connection drops', () => {
  /** Ends the database session that holds the lock on this recording, as a failover would. */
  async function dropLock(uuid: string) {
    const recordingKey = zoomEventKey({ event: TRANSCRIPT_EVENT, payload: { object: { uuid, recording_files: [{ id: 'file-1' }] } } });
    const { rows } = await db.execute(sql`
      select pg_terminate_backend(pid) from pg_locks
      where locktype = 'advisory' and granted and database = (select oid from pg_database where datname = current_database())
        and (classid::bigint << 32 | objid::bigint) = hashtext(${`zoom-recording:${userId}:${recordingKey}`})::bigint`);
    expect(rows).toHaveLength(1);
  }

  /** `then` runs once, when the first AI call has started and the lock is gone. */
  function dropLockAtFirstCall(uuid: string, then: () => void = () => {}) {
    let dropped: Promise<void> | undefined;
    mockGenerateText.mockImplementation(async (call: { system?: unknown }) => {
      await (dropped ??= dropLock(uuid).then(then));
      return answers(call);
    });
  }

  it('should still file the transcript', async () => {
    const uuid = createId();
    dropLockAtFirstCall(uuid);
    await deliver({ uuid });
    expect(await transcripts()).toHaveLength(1);
  });

  it('should leave it to a repeat that took the lock meanwhile', async () => {
    const uuid = createId();
    let repeat: Promise<void> | undefined;
    dropLockAtFirstCall(uuid, () => { repeat = deliver({ uuid }); });
    await deliver({ uuid });
    await repeat;
    expect(await transcripts()).toHaveLength(1);
  });

  it('should file one page when a repeat gets as far as writing it at the same time', async () => {
    const uuid = createId();
    let repeat: Promise<void> | undefined;
    // Runs inside the page's transaction, before it commits.
    mockPageVersion.mockImplementationOnce(async () => {
      await dropLock(uuid);
      repeat = deliver({ uuid });
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await deliver({ uuid });
    await repeat;
    // Both wrote: the repeat paid for its own calls before the first page was there to see.
    expect(enrichmentCalls()).toHaveLength(4);
    expect(await transcripts()).toHaveLength(1);
  });
});

/** Zoom's answer: the meeting's transcripts, each saying which file it is. */
function listed(...files: (string | EventFile)[]) {
  mockRecordings.mockResolvedValue({
    success: true,
    data: {
      recording_files: files.map((file) => {
        const fields = typeof file === 'string' ? { id: file } : file;
        return { file_type: 'TRANSCRIPT', ...fields, download_url: `https://zoom.example/${fields.id ?? 'no-id'}.vtt` };
      }),
    },
  });
  mockDownload.mockImplementation(async (_token: string, url: string) => {
    const said = `This was said in ${url.slice(url.lastIndexOf('/') + 1, -'.vtt'.length)}.`;
    return { success: true, data: `WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nAda: ${said}\n` };
  });
}

describe('a meeting recorded twice', () => {
  /** Which recording each page holds: its transcript, and the summary and action items made from it. */
  const said = (text: unknown) => [...new Set([...String(text).matchAll(/said in ([\w-]+)/g)].map(([, id]) => id))];
  const filed = async () => (await transcripts()).map(({ content }) => said(content)).sort();
  const file = (id: string, fields: EventFile = {}): EventFile => ({ id, file_type: 'TRANSCRIPT', ...fields });

  beforeEach(() => {
    listed('file-1', 'file-2');
    mockGenerateText.mockImplementation(async (call: { system?: unknown; prompt?: unknown; messages?: unknown }) => {
      const [id] = said(JSON.stringify([call.prompt, call.messages]));
      const answer = await answers(call);
      return { ...answer, text: String(call.system).startsWith('Extract') ? `[{"text":"Task said in ${id}"}]` : `- Summary said in ${id}` };
    });
  });

  it.each([[['file-1', 'file-2']], [['file-2', 'file-1']]])('should give each page its own recording, when the events come as %j', async (order) => {
    const uuid = createId();
    for (const fileId of order) await deliver({ uuid, fileId });
    expect(await filed()).toEqual([['file-1'], ['file-2']]);
    for (const { content } of await transcripts()) {
      const [id] = said(content);
      expect(content).toContain(`Summary said in ${id}`);
      expect(content).toContain(`Task said in ${id}`);
      expect(content).toContain(`This was said in ${id}`);
    }
  });

  it('should take the download link from Zoom, never from the event', async () => {
    const event = { ...file('file-2'), download_url: 'https://zoom.example/from-event.vtt' };
    await deliver({ uuid: createId(), files: [event] });
    expect(mockDownload.mock.calls.map(([, url]) => url)).toEqual(['https://zoom.example/file-2.vtt']);
  });

  it('should add only the second when its event lists the first again', async () => {
    const uuid = createId();
    await deliver({ uuid, files: [file('file-1')] });
    await deliver({ uuid, files: [file('file-1'), file('file-2')] });
    await deliver({ uuid, files: [file('file-2'), file('file-1')] });
    expect(await filed()).toEqual([['file-1'], ['file-2']]);
    expect(enrichmentCalls()).toHaveLength(4);
  });

  it('should file both when one event lists both, and once when that event is repeated', async () => {
    const uuid = createId();
    const files = [file('file-1'), file('file-2'), { id: 'video-1', file_type: 'MP4' }];
    await Promise.all([deliver({ uuid, files }), deliver({ uuid, files })]);
    expect(await filed()).toEqual([['file-1'], ['file-2']]);
    expect(enrichmentCalls()).toHaveLength(4);
  });

  it('should still file the second when the first failed, and the first when delivered again', async () => {
    const uuid = createId();
    const files = [file('file-1'), file('file-2')];
    mockDownload.mockRejectedValueOnce(new Error('socket hang up'));
    await deliver({ uuid, files });
    expect(await filed()).toEqual([['file-2']]);
    await deliver({ uuid, files });
    expect(await filed()).toEqual([['file-1'], ['file-2']]);
  });

  it('should file nothing while Zoom lists only the other recording, and the right one once it is there', async () => {
    const uuid = createId();
    listed('file-1');
    await deliver({ uuid, fileId: 'file-2' });
    expect(await filed()).toEqual([]);
    expect(mockDownload).not.toHaveBeenCalled();
    listed('file-1', 'file-2');
    await deliver({ uuid, fileId: 'file-2' });
    expect(await filed()).toEqual([['file-2']]);
  });

  it('should not take one transcript for both when Zoom does not say whose it is', async () => {
    const uuid = createId();
    const files = [file('file-1'), file('file-2')];
    listed({});
    await deliver({ uuid, files });
    expect(await transcripts()).toEqual([]);
    listed('file-1', 'file-2');
    await deliver({ uuid, files });
    expect(await filed()).toEqual([['file-1'], ['file-2']]);
  });
});

describe('different recordings', () => {
  it('should keep a page and a run each for two recordings of one meeting', async () => {
    await addWorkflow();
    listed('file-1', 'file-2');
    const uuid = createId();
    await deliver({ uuid, fileId: 'file-1' });
    await deliver({ uuid, fileId: 'file-2' });
    expect(await transcripts()).toHaveLength(2);
    expect(await runs()).toHaveLength(2);
  });

  it('should keep a page each when they arrive together', async () => {
    await Promise.all([deliver({ uuid: createId() }), deliver({ uuid: createId() })]);
    expect(await transcripts()).toHaveLength(2);
  });
});

describe('a workflow on a repeated event', () => {
  it('should run once for a connection that saves no transcripts', async () => {
    await db.update(zoomConnections).set({ targetDriveId: null }).where(eq(zoomConnections.id, connectionId));
    await addWorkflow();
    const uuid = createId();
    await deliver({ uuid });
    await deliver({ uuid });
    expect(await runs()).toHaveLength(1);
  });

  it('should run once for a meeting that ended, and again when it ends again', async () => {
    await addWorkflow('meeting.ended');
    const uuid = createId();
    await deliver({ uuid, event: 'meeting.ended' });
    await deliver({ uuid, event: 'meeting.ended' });
    expect(await runs()).toHaveLength(1);
    await deliver({ uuid, event: 'meeting.ended', eventTs: 1_788_260_400_000 });
    expect(await runs()).toHaveLength(2);
  });

  it('should still run when delivered again after the credit gate refused it', async () => {
    await db.update(zoomConnections).set({ targetDriveId: null }).where(eq(zoomConnections.id, connectionId));
    await addWorkflow();
    const uuid = createId();
    mockGate.mockResolvedValueOnce({ allowed: false, reason: 'out_of_credits' });
    await deliver({ uuid });
    expect(await runs()).toEqual([]);
    await deliver({ uuid });
    expect(await runs()).toMatchObject([{ status: 'success', error: null }]);
  });
});

describe('a summary the AI did not give', () => {
  const failFor = (prompt: 'Summarize' | 'Extract' | '') => mockGenerateText.mockImplementation(async (call: { system?: unknown }) => {
    if (String(call.system).startsWith(prompt)) throw new Error('provider down');
    return answers(call);
  });
  const shown = async () => {
    await deliver({ uuid: createId() });
    const [page] = await transcripts();
    expect(page.content).toContain('We ship Friday');
    expect(page.content).not.toMatch(/AI call|model was/);
    return findSummarySkipped(page.id);
  };

  it('should say so when the calls failed', async () => {
    failFor('');
    expect(await shown()).toBe('No AI summary or action items. The AI call failed.');
  });

  it('should say so when no model was available', async () => {
    mockProvider.mockResolvedValue({ error: 'not configured', status: 503 });
    expect(await shown()).toBe('No AI summary or action items. No AI model was available.');
  });

  it('should name only the part that is missing', async () => {
    failFor('Summarize');
    expect(await shown()).toBe('No AI summary. The AI call failed.');
  });

  it('should say nothing when a meeting simply had no action items', async () => {
    mockGenerateText.mockImplementation(async (call: { system?: unknown }) =>
      String(call.system).startsWith('Extract') ? { ...(await answers(call)), text: '[]' } : answers(call));
    expect(await shown()).toBeNull();
  });
});
