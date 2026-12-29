import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';

// Mock pg-boss
const mockBossStart = vi.fn().mockResolvedValue(undefined);
const mockBossStop = vi.fn().mockResolvedValue(undefined);
const mockBossWork = vi.fn().mockResolvedValue(undefined);
const mockBossCreateQueue = vi.fn().mockResolvedValue(undefined);
const mockBossSend = vi.fn().mockResolvedValue('job-id-123');
const mockBossGetJobById = vi.fn();
const mockBossOn = vi.fn();

const mockBossSchedule = vi.fn().mockResolvedValue(undefined);

const mockBossInstance = {
  start: mockBossStart,
  stop: mockBossStop,
  work: mockBossWork,
  createQueue: mockBossCreateQueue,
  send: mockBossSend,
  getJobById: mockBossGetJobById,
  on: mockBossOn,
  getDb: () => ({ executeSql: vi.fn() }),
  schedule: mockBossSchedule,
};

vi.mock('pg-boss', () => ({
  default: vi.fn().mockImplementation(() => mockBossInstance),
}));

// Mock db functions
vi.mock('../../db', () => ({
  setPageProcessing: vi.fn().mockResolvedValue(undefined),
  setPageCompleted: vi.fn().mockResolvedValue(undefined),
  setPageFailed: vi.fn().mockResolvedValue(undefined),
  setPageTooLargeToExtract: vi.fn().mockResolvedValue(undefined),
  setPageVideoProcessed: vi.fn().mockResolvedValue(undefined),
  setPageVisual: vi.fn().mockResolvedValue(undefined),
  getPoolForWorker: vi.fn(),
}));

// Mock the large-upload worker (dynamically imported by queue-manager)
const mockVerifyLargeUpload = vi.fn().mockResolvedValue(undefined);
const mockRequeueSilentUploads = vi.fn().mockResolvedValue(undefined);
vi.mock('../verify-large-upload', () => ({
  verifyLargeUpload: (...args: unknown[]) => mockVerifyLargeUpload(...args),
  requeueSilentUploads: (...args: unknown[]) => mockRequeueSilentUploads(...args),
  removeUnownedCopies: vi.fn(),
}));

// Mock SIEM delivery worker (dynamically imported by queue-manager)
vi.mock('../siem-delivery-worker', () => ({
  processSiemDelivery: vi.fn().mockResolvedValue(undefined),
}));

// Mock audit chainer worker (dynamically imported by queue-manager)
vi.mock('../audit-chainer-worker', () => ({
  processAuditChainer: vi.fn().mockResolvedValue({ outcome: 'idle', drained: 0 }),
}));

// Mock email broadcast worker (dynamically imported by queue-manager)
vi.mock('../email-broadcast-worker', () => ({
  runEmailBroadcastJob: vi.fn().mockResolvedValue(undefined),
}));

// Mock workers
vi.mock('../text-extractor', () => ({
  needsTextExtraction: vi.fn().mockReturnValue(false),
  extractText: vi.fn().mockResolvedValue({ success: true, text: 'extracted', textLength: 9 }),
}));

vi.mock('../image-processor', () => ({
  processImage: vi.fn().mockResolvedValue({ success: true, cached: false, url: '/cache/hash/preset' }),
  requireReadableImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../ocr-processor', () => ({
  processOCR: vi.fn().mockResolvedValue({ success: true, cached: false, text: 'ocr text', provider: 'tesseract' }),
}));

vi.mock('../video-processor', () => ({
  processVideo: vi.fn().mockResolvedValue({ success: true, duration: 10, width: 1920, height: 1080, thumbnailKey: 'cache/hash/thumbnail.webp' }),
  isVideo: vi.fn().mockReturnValue(false),
}));

const mockFetchObjectFromS3 = vi.hoisted(() => vi.fn());
const mockProcessPdfPage = vi.hoisted(() => vi.fn());
vi.mock('../../api/s3-pull-adapter', () => ({
  runPullPipeline: vi.fn().mockResolvedValue(undefined),
  fetchObjectFromS3: mockFetchObjectFromS3,
  processPdfPage: mockProcessPdfPage,
}));

import { OriginalTooLargeError } from '../../cache/content-store';
import { extractionLimitFor } from '../../services/extraction-limits';
import { FileTimeLimitError } from '../../services/file-child';
import { QueueManager, mapJobState } from '../queue-manager';
import { setPageProcessing, setPageCompleted, setPageFailed, setPageTooLargeToExtract, setPageVideoProcessed, setPageVisual } from '../../db';
import { needsTextExtraction, extractText } from '../text-extractor';
import { processImage, requireReadableImage } from '../image-processor';
import { processOCR } from '../ocr-processor';
import { processVideo } from '../video-processor';

const VALID_HASH = 'a'.repeat(64);

describe('QueueManager', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, DATABASE_URL: 'postgresql://localhost/test' };
    vi.clearAllMocks();
    mockBossStart.mockResolvedValue(undefined);
    mockBossStop.mockResolvedValue(undefined);
    mockBossWork.mockResolvedValue(undefined);
    mockBossCreateQueue.mockResolvedValue(undefined);
    mockBossSend.mockResolvedValue('job-id-123');
    mockBossOn.mockReturnValue(undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('constructor', () => {
    it('throws when DATABASE_URL is not set', () => {
      delete process.env.DATABASE_URL;
      expect(() => new QueueManager()).toThrow('DATABASE_URL environment variable is required for QueueManager');
    });

    it('creates instance when DATABASE_URL is set', () => {
      process.env.DATABASE_URL = 'postgresql://localhost/test';
      expect(() => new QueueManager()).not.toThrow();
    });
  });

  describe('initialize', () => {
    it('listens for queue errors before starting pg-boss, so one cannot end the process', async () => {
      await new QueueManager().initialize();

      const listening = mockBossOn.mock.calls.findIndex(([event]) => event === 'error');
      expect(listening).toBeGreaterThanOrEqual(0);
      expect(mockBossOn.mock.invocationCallOrder[listening]).toBeLessThan(mockBossStart.mock.invocationCallOrder[0]);
    });

    // The FIRST initialize() in this file pays a one-time cost: startWorkers()
    // fires 7 dynamic `await import(...)` of worker modules, and vitest resolves
    // + transforms that module graph on first import (mocks don't skip resolution).
    // On a loaded CI runner that cold-start can exceed the 5s default timeout,
    // while every later initialize() hits the module cache and is instant — hence
    // a generous timeout only here. Not a product-code issue.
    it('starts pg-boss and sets up workers', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      expect(mockBossStart).toHaveBeenCalledTimes(1);
      expect(mockBossWork).toHaveBeenCalledTimes(15);
      expect(mockBossWork.mock.calls[0][0]).toBe('ingest-file');
      expect(mockBossWork.mock.calls[1][0]).toBe('image-optimize');
      expect(mockBossWork.mock.calls[2][0]).toBe('ocr-process');
      expect(mockBossWork.mock.calls[3][0]).toBe('video-process');
      expect(mockBossWork.mock.calls[4][0]).toBe('siem-delivery');
      expect(mockBossWork.mock.calls[5][0]).toBe('pull-verify');
      expect(mockBossWork.mock.calls[6][0]).toBe('verify-large-upload');
      expect(mockBossWork.mock.calls[7][0]).toBe('large-upload-reconciler');
      expect(mockBossWork.mock.calls[8][0]).toBe('account-erasure');
      expect(mockBossWork.mock.calls[9][0]).toBe('audit-chainer');
      expect(mockBossWork.mock.calls[10][0]).toBe('email-broadcast');
      expect(mockBossWork.mock.calls[11][0]).toBe('stuck-page-reconciler');
      expect(mockBossWork.mock.calls[12][0]).toBe('app-build');
      expect(mockBossWork.mock.calls[13][0]).toBe('app-build-reconciler');
      expect(mockBossWork.mock.calls[14][0]).toBe('app-build-source-retention');
      expect(mockBossCreateQueue).toHaveBeenCalledTimes(15);
      expect(mockBossCreateQueue).toHaveBeenCalledWith('ingest-file');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('pull-verify');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('image-optimize');
      // Nothing sent it jobs (#3566).
      expect(mockBossCreateQueue).not.toHaveBeenCalledWith('text-extract');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('ocr-process');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('video-process');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('siem-delivery');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('account-erasure');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('audit-chainer');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('email-broadcast');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('stuck-page-reconciler');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('app-build');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('app-build-reconciler');
      expect(mockBossCreateQueue).toHaveBeenCalledWith('app-build-source-retention');
      expect(mockBossSchedule).toHaveBeenCalledWith('siem-delivery', '*/30 * * * * *', {}, { retryLimit: 0 });
      // Same cadence + no-stack pattern as siem-delivery: retryLimit 0 so
      // overlapping scheduled runs never pile up; the advisory lock inside
      // the worker serializes any overlap that still happens.
      expect(mockBossSchedule).toHaveBeenCalledWith('audit-chainer', '*/30 * * * * *', {}, { retryLimit: 0 });
      // Same no-stack pattern for the stuck-page reconciler (#2159); its own
      // advisory lock serializes any overlap that still happens.
      expect(mockBossSchedule).toHaveBeenCalledWith('stuck-page-reconciler', '*/5 * * * *', {}, { retryLimit: 0 });
      // The published-app build reconciler (epic Phase 2): same no-stack
      // pattern, with the claim's durable lease — not the schedule — doing the
      // real work of stopping two processors recovering the same app.
      expect(mockBossSchedule).toHaveBeenCalledWith('app-build-reconciler', '*/5 * * * *', {}, { retryLimit: 0 });
      // The build-source disk sweep: daily, since this is hygiene rather than
      // anything time-sensitive.
      expect(mockBossSchedule).toHaveBeenCalledWith('app-build-source-retention', '0 3 * * *', {}, { retryLimit: 0 });
    }, 30000);

    it('handles queue creation errors gracefully', async () => {
      mockBossCreateQueue.mockRejectedValue(new Error('Queue already exists'));

      const qm = new QueueManager();
      await expect(qm.initialize()).resolves.not.toThrow();
    });

    it('registers monitor-states event handler', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      expect(mockBossOn).toHaveBeenCalledWith('monitor-states', expect.any(Function));
    });

    it('updates cachedStates when monitor-states fires', async () => {
      let monitorHandler: (states: unknown) => void = () => {};
      mockBossOn.mockImplementation((event: string, handler: (states: unknown) => void) => {
        if (event === 'monitor-states') monitorHandler = handler;
      });

      const qm = new QueueManager();
      await qm.initialize();

      const mockStates = { queues: { 'ingest-file': { created: 1, retry: 0, active: 0, completed: 5, cancelled: 0, failed: 0 } } };
      monitorHandler(mockStates);

      const status = qm.getQueueStatus();
      expect(status['ingest-file'].pending).toBe(1);
      expect(status['ingest-file'].completed).toBe(5);
    });
  });

  describe('addJob', () => {
    it('adds job to queue and returns jobId', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const jobId = await qm.addJob('ingest-file', {
        contentHash: VALID_HASH,
        fileId: 'page-1',
        mimeType: 'application/pdf',
        originalName: 'test.pdf',
      });

      expect(jobId).toBe('job-id-123');
      expect(mockBossSend).toHaveBeenCalledWith(
        'ingest-file',
        expect.objectContaining({ contentHash: VALID_HASH }),
        expect.objectContaining({ retryLimit: 3, retryDelay: 5 })
      );
    });

    it('throws when boss not initialized', async () => {
      const qm = new QueueManager();
      await expect(qm.addJob('ingest-file', {
        contentHash: VALID_HASH,
        mimeType: 'application/pdf',
        originalName: 'test.pdf',
      })).rejects.toThrow('Queue manager not initialized');
    });

    it('throws when boss.send returns null (duplicate/rejected)', async () => {
      mockBossSend.mockResolvedValue(null);
      const qm = new QueueManager();
      await qm.initialize();

      await expect(qm.addJob('ingest-file', {
        contentHash: VALID_HASH,
        mimeType: 'application/pdf',
        originalName: 'test.pdf',
      })).rejects.toThrow('Failed to queue job on ingest-file');
    });

    it('gives account-erasure retries that outlast the web app job it waits for (every ten minutes)', async () => {
      const qm = new QueueManager();
      await qm.initialize();
      await qm.addJob('account-erasure', { requestId: 'dsr-1', userId: 'user-1' });
      expect(mockBossSend).toHaveBeenCalledWith(
        'account-erasure',
        expect.anything(),
        expect.objectContaining({ retryLimit: 10, retryDelay: 60, retryBackoff: true }),
      );
      // 60 s x 2^10 plus pg-boss's own 15 minutes per attempt: under the 24 hours after which a failed erasure counts
      // as given up (RETRIES_OVER_MS in owner-candidate.ts). Change them together.
      expect(mockBossSend.mock.calls.at(-1)?.[2]).not.toHaveProperty('expireInSeconds');
    });

    it('gives email-broadcast a retry policy that outlasts the one-hour email rate limiter', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      await qm.addJob('email-broadcast', { broadcastId: 'bcast-1' });

      // sendEmail's per-recipient limiter blocks for roughly an hour; the default
      // 3×5s policy would exhaust every retry in seconds and strand rate-limited
      // recipients as `failed` forever. Exponential backoff from 60s crosses the
      // window. expireInSeconds must dwarf the longest legitimate attempt: the
      // pg-boss default of 15 minutes would fail a long-running send mid-flight
      // and start a concurrent duplicate run.
      expect(mockBossSend).toHaveBeenCalledWith(
        'email-broadcast',
        { broadcastId: 'bcast-1' },
        expect.objectContaining({
          retryLimit: 10,
          retryDelay: 60,
          retryBackoff: true,
          expireInSeconds: 6 * 60 * 60,
        })
      );
    });

    it('lets caller options (e.g. singletonKey) pass through and win over queue defaults', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      await qm.addJob('email-broadcast', { broadcastId: 'bcast-1' }, { singletonKey: 'bcast-1' });

      expect(mockBossSend).toHaveBeenCalledWith(
        'email-broadcast',
        { broadcastId: 'bcast-1' },
        expect.objectContaining({ singletonKey: 'bcast-1', retryLimit: 10 })
      );
    });

    it('sets higher priority for image-optimize queue', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      await qm.addJob('image-optimize', { contentHash: VALID_HASH, preset: 'ai-chat' });

      expect(mockBossSend).toHaveBeenCalledWith(
        'image-optimize',
        expect.objectContaining({ contentHash: VALID_HASH, preset: 'ai-chat' }),
        expect.objectContaining({ priority: 100 })
      );
    });

    it('sets ingest-file priority correctly', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      await qm.addJob('ingest-file', {
        contentHash: VALID_HASH,
        mimeType: 'application/pdf',
        originalName: 'test.pdf',
      });

      expect(mockBossSend).toHaveBeenCalledWith(
        'ingest-file',
        expect.objectContaining({ contentHash: VALID_HASH, mimeType: 'application/pdf' }),
        expect.objectContaining({ priority: 60 })
      );
    });

    it('sets low priority for ocr-process queue', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      await qm.addJob('ocr-process', { contentHash: VALID_HASH, fileId: 'page-1' });

      expect(mockBossSend).toHaveBeenCalledWith(
        'ocr-process',
        expect.objectContaining({ contentHash: VALID_HASH, fileId: 'page-1' }),
        expect.objectContaining({ priority: 10 })
      );
    });
  });

  describe('getJob', () => {
    it('throws when boss not initialized', async () => {
      const qm = new QueueManager();
      await expect(qm.getJob('job-1')).rejects.toThrow('Queue manager not initialized');
    });

    it('returns null when job not found', async () => {
      mockBossGetJobById.mockResolvedValue(null);
      const qm = new QueueManager();
      await qm.initialize();

      const result = await qm.getJob('nonexistent');
      expect(result).toBeNull();
    });

    it('returns ProcessingJob when job found', async () => {
      const mockJob = {
        id: 'job-1',
        name: 'ingest-file',
        state: 'active',
        data: { contentHash: VALID_HASH, fileId: 'page-1' },
        output: null,
        createdOn: new Date('2024-01-01'),
        completedOn: null,
      };
      mockBossGetJobById.mockResolvedValue(mockJob);

      const qm = new QueueManager();
      await qm.initialize();

      const result = await qm.getJob('job-1');
      expect(result).not.toBeNull();
      expect(result?.id).toBe('job-1');
      expect(result?.type).toBe('ingest-file');
      expect(result?.status).toBe('processing');
      expect(result?.contentHash).toBe(VALID_HASH);
    });

    it('extracts error from output when present', async () => {
      const mockJob = {
        id: 'job-1',
        name: 'ingest-file',
        state: 'failed',
        data: { contentHash: VALID_HASH, fileId: 'page-1' },
        output: { error: 'Processing failed' },
        createdOn: new Date('2024-01-01'),
        completedOn: new Date('2024-01-01'),
      };
      mockBossGetJobById.mockResolvedValue(mockJob);

      const qm = new QueueManager();
      await qm.initialize();

      const result = await qm.getJob('job-1');
      expect(result?.error).toBe('Processing failed');
      expect(result?.status).toBe('failed');
    });
  });

  describe('getQueueStatus', () => {
    it('returns empty stats when no cached states', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const status = qm.getQueueStatus();
      expect(status['ingest-file']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
      expect(status['image-optimize']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
      expect(status['ocr-process']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
      expect(status['siem-delivery']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
      expect(status['audit-chainer']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
      expect(status['email-broadcast']).toEqual({ active: 0, pending: 0, completed: 0, failed: 0 });
    });

    it('maps queue states correctly', async () => {
      let monitorHandler: (states: unknown) => void = () => {};
      mockBossOn.mockImplementation((event: string, handler: (states: unknown) => void) => {
        if (event === 'monitor-states') monitorHandler = handler;
      });

      const qm = new QueueManager();
      await qm.initialize();

      monitorHandler({
        queues: {
          'ingest-file': { created: 2, retry: 1, active: 3, completed: 10, cancelled: 1, failed: 2 },
        },
      });

      const status = qm.getQueueStatus();
      expect(status['ingest-file'].pending).toBe(3); // created + retry
      expect(status['ingest-file'].active).toBe(3);
      expect(status['ingest-file'].completed).toBe(10);
      expect(status['ingest-file'].failed).toBe(3); // cancelled + failed
    });
  });

  describe('shutdown', () => {
    it('stops pg-boss and sets it to null', async () => {
      const qm = new QueueManager();
      await qm.initialize();
      await qm.shutdown();

      expect(mockBossStop).toHaveBeenCalledTimes(1);
    });

    it('is safe to call when not initialized', async () => {
      const qm = new QueueManager();
      await expect(qm.shutdown()).resolves.not.toThrow();
    });
  });

  describe('ingest-file worker', () => {
    let ingestWorker: (jobs: unknown[]) => Promise<unknown>;

    beforeEach(async () => {
      mockBossWork.mockImplementation((queueName: string, handler: (jobs: unknown[]) => Promise<unknown>) => {
        if (queueName === 'ingest-file') {
          ingestWorker = handler;
        }
        return Promise.resolve(undefined);
      });
    });

    it('processes image MIME types', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'image/jpeg', originalName: 'photo.jpg' },
      };

      const result = await ingestWorker([job]);
      expect(setPageProcessing).toHaveBeenCalledWith('page-1');
      expect(setPageVisual).toHaveBeenCalledWith('page-1');
      expect(result).toEqual({ success: true, status: 'visual' });
    });

    it('queues OCR for images when ENABLE_OCR=true', async () => {
      process.env.ENABLE_OCR = 'true';
      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'image/jpeg', originalName: 'photo.jpg' },
      };

      await ingestWorker([job]);
      expect(mockBossSend).toHaveBeenCalledWith(
        'ocr-process',
        expect.objectContaining({ contentHash: VALID_HASH, fileId: 'page-1' }),
        expect.objectContaining({ retryLimit: 3 })
      );

      delete process.env.ENABLE_OCR;
    });

    it('processes documents with text extraction', async () => {
      (needsTextExtraction as ReturnType<typeof vi.fn>).mockReturnValue(true);
      (extractText as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        text: 'Extracted document text',
        textLength: 23,
        metadata: { title: 'Doc' },
      });

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', originalName: 'doc.docx' },
      };

      const result = await ingestWorker([job]);
      expect(setPageCompleted).toHaveBeenCalledWith('page-1', 'Extracted document text', { title: 'Doc' }, 'text');
      expect(result).toEqual({ success: true, status: 'completed', textLength: 23 });
    });

    it('handles a document with no text', async () => {
      (needsTextExtraction as ReturnType<typeof vi.fn>).mockReturnValue(true);
      (extractText as ReturnType<typeof vi.fn>).mockResolvedValue({
        success: true,
        text: '   ',
        textLength: 3,
      });

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', originalName: 'blank.docx' },
      };

      const result = await ingestWorker([job]);
      expect(setPageVisual).toHaveBeenCalledWith('page-1');
      expect(result).toEqual({ success: true, status: 'visual' });
    });

    it('processes a PDF (a reprocess) through the same handler as an upload', async () => {
      const bytes = Buffer.from('%PDF-1.4');
      mockFetchObjectFromS3.mockResolvedValue(bytes);
      mockProcessPdfPage.mockResolvedValue('visual');

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'scan.pdf' },
      };

      const result = await ingestWorker([job]);
      expect(mockProcessPdfPage).toHaveBeenCalledWith('page-1', VALID_HASH, expect.any(Function));
      expect(await mockProcessPdfPage.mock.calls[0][2]()).toBe(bytes);
      expect(mockFetchObjectFromS3).toHaveBeenCalledWith(VALID_HASH, extractionLimitFor('application/pdf'));
      expect(extractText).not.toHaveBeenCalled();
      expect(setPageVisual).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true, status: 'visual' });
    });

    it('settles a file over the size limit without failing or retrying it', async () => {
      mockProcessPdfPage.mockRejectedValue(new OriginalTooLargeError(200, 100));
      const qm = new QueueManager();
      await qm.initialize();

      const result = await mockBossWork.mock.calls[0][1]([
        { id: 'job-1', data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf' } },
      ]);

      expect(setPageTooLargeToExtract).toHaveBeenCalledWith('page-1', expect.objectContaining({ sizeBytes: 200, limitBytes: 100 }));
      expect(setPageFailed).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true, status: 'visual' });
    });

    it('records what a video gave, and tries again for the thumbnail when there is none', async () => {
      vi.mocked(processVideo).mockResolvedValueOnce({ success: true, duration: 10 });
      const qm = new QueueManager();
      await qm.initialize();

      const video = mockBossWork.mock.calls[3][1]([{ id: 'job-1', data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'video/mp4' } }]);

      await expect(video).rejects.toThrow('No thumbnail');
      expect(setPageVideoProcessed).toHaveBeenCalledWith('page-1', expect.objectContaining({ duration: 10 }));
    });

    it('does not retry a PDF that ran out of time, which would hold up the line again', async () => {
      mockFetchObjectFromS3.mockResolvedValue(Buffer.from('%PDF-1.4'));
      const error = new FileTimeLimitError('PDF', 'read', 5 * 60_000);
      mockProcessPdfPage.mockRejectedValue(error);
      const qm = new QueueManager();
      await qm.initialize();
      const ingestHandler = mockBossWork.mock.calls[0][1];

      // A throw is what makes pg-boss try again.
      await expect(ingestHandler([{
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'slow.pdf' },
      }])).resolves.toEqual({ success: false, status: 'failed' });
      expect(setPageFailed).toHaveBeenCalledWith('page-1', error.message);
    });

    it('reports a PDF with real text as completed', async () => {
      mockFetchObjectFromS3.mockResolvedValue(Buffer.from('%PDF-1.4'));
      mockProcessPdfPage.mockResolvedValue('completed');

      const qm = new QueueManager();
      await qm.initialize();

      const result = await ingestWorker([{
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'doc.pdf' },
      }]);
      expect(result).toEqual({ success: true, status: 'completed' });
    });

    it('queues OCR for scanned PDFs when ENABLE_OCR=true', async () => {
      process.env.ENABLE_OCR = 'true';
      mockFetchObjectFromS3.mockResolvedValue(Buffer.from('%PDF-1.4'));
      mockProcessPdfPage.mockResolvedValue('visual');

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/pdf', originalName: 'scan.pdf' },
      };

      await ingestWorker([job]);
      expect(mockBossSend).toHaveBeenCalledWith(
        'ocr-process',
        expect.objectContaining({ contentHash: VALID_HASH, fileId: 'page-1' }),
        expect.objectContaining({ retryLimit: 3 })
      );

      delete process.env.ENABLE_OCR;
    });

    it('handles unsupported file types with visual fallback', async () => {
      (needsTextExtraction as ReturnType<typeof vi.fn>).mockReturnValue(false);

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/zip', originalName: 'archive.zip' },
      };

      const result = await ingestWorker([job]);
      expect(setPageVisual).toHaveBeenCalledWith('page-1');
      expect(result).toEqual({ success: true, status: 'visual' });
    });

    it('throws and calls setPageFailed on error', async () => {
      (setPageProcessing as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('DB error'));

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'image/jpeg', originalName: 'photo.jpg' },
      };

      await expect(ingestWorker([job])).rejects.toThrow('DB error');
      expect(setPageFailed).toHaveBeenCalledWith('page-1', 'DB error');
    });

    it('says an image is too large instead of queueing work that cannot say it', async () => {
      (setPageProcessing as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
      vi.mocked(requireReadableImage).mockRejectedValueOnce(new OriginalTooLargeError(200, 100));
      const qm = new QueueManager();
      await qm.initialize();
      mockBossSend.mockClear();

      await ingestWorker([{ id: 'job-1', data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'image/jpeg', originalName: 'photo.jpg' } }]);

      expect(setPageTooLargeToExtract).toHaveBeenCalledWith('page-1', expect.objectContaining({ sizeBytes: 200, limitBytes: 100 }));
      expect(setPageVisual).not.toHaveBeenCalled();
      expect(mockBossSend).not.toHaveBeenCalled();
    });

    it.each(['image/jpeg', 'video/mp4'])('does not call a %s page visual when its follow-up job cannot be queued', async (mimeType) => {
      (setPageProcessing as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
      const qm = new QueueManager();
      await qm.initialize();
      mockBossSend.mockResolvedValue(null);

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType, originalName: 'a' },
      };

      await expect(ingestWorker([job])).rejects.toThrow('Failed to queue job');
      expect(setPageVisual).not.toHaveBeenCalled();
      expect(setPageFailed).toHaveBeenCalledWith('page-1', expect.stringContaining('Failed to queue job'));
    });

    it('throws an error pg-boss can store when the original message quotes NUL bytes', async () => {
      (setPageProcessing as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new SyntaxError('Unexpected token \0'));

      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1', mimeType: 'application/json', originalName: 'a.json' },
      };

      await expect(ingestWorker([job])).rejects.toMatchObject({ name: 'SyntaxError', message: 'Unexpected token ' });
    });

    it('throws for missing fileId or contentHash', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: null, fileId: null, mimeType: 'image/jpeg', originalName: 'photo.jpg' },
      };

      await expect(ingestWorker([job])).rejects.toThrow('Invalid ingest-file job');
    });
  });

  describe('image-optimize worker', () => {
    let imageWorker: (jobs: unknown[]) => Promise<unknown>;

    beforeEach(async () => {
      mockBossWork.mockImplementation((queueName: string, handler: (jobs: unknown[]) => Promise<unknown>) => {
        if (queueName === 'image-optimize') {
          imageWorker = handler;
        }
        return Promise.resolve(undefined);
      });
    });

    it('calls processImage with job data', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, preset: 'ai-chat', fileId: 'page-1' },
      };

      const result = await imageWorker([job]);
      expect(processImage).toHaveBeenCalledWith(job.data);
      expect(result).toEqual({ success: true, cached: false, url: '/cache/hash/preset' });
    });

    it('does not retry an image that ran out of time, but does retry any other failure', async () => {
      await new QueueManager().initialize();
      const job = { id: 'job-1', data: { contentHash: VALID_HASH, preset: 'ai-chat', fileId: 'page-1' } };
      const error = new FileTimeLimitError('image', 'process', 5 * 60_000);

      vi.mocked(processImage).mockRejectedValueOnce(error);
      await expect(imageWorker([job])).resolves.toEqual({ success: false, error: error.message });

      vi.mocked(processImage).mockRejectedValueOnce(new Error('S3 down'));
      await expect(imageWorker([job])).rejects.toThrow('S3 down');
    });
  });

  describe('ocr-process worker', () => {
    let ocrWorker: (jobs: unknown[]) => Promise<unknown>;

    beforeEach(async () => {
      mockBossWork.mockImplementation((queueName: string, handler: (jobs: unknown[]) => Promise<unknown>) => {
        if (queueName === 'ocr-process') {
          ocrWorker = handler;
        }
        return Promise.resolve(undefined);
      });
    });

    it('calls processOCR with job data', async () => {
      const qm = new QueueManager();
      await qm.initialize();

      const job = {
        id: 'job-1',
        data: { contentHash: VALID_HASH, fileId: 'page-1' },
      };

      await ocrWorker([job]);
      expect(processOCR).toHaveBeenCalledWith(job.data);
    });

    it('does not retry an image that ran out of time', async () => {
      await new QueueManager().initialize();
      const error = new FileTimeLimitError('image', 'read', 10 * 60_000);
      vi.mocked(processOCR).mockRejectedValueOnce(error);

      await expect(ocrWorker([{ id: 'job-1', data: { contentHash: VALID_HASH, fileId: 'page-1' } }]))
        .resolves.toEqual({ success: false, error: error.message });
    });
  });
});
