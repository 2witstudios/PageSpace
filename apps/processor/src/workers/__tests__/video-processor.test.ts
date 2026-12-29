import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sampleOriginal: vi.fn(),
  detectContentType: vi.fn(),
  readStoredVideo: vi.fn(),
}));

vi.mock('../../server', () => ({ contentStore: { sampleOriginal: mocks.sampleOriginal } }));
vi.mock('../../services/processing-pipeline', () => ({ detectContentType: mocks.detectContentType }));
vi.mock('../../services/video-reader', () => ({ readStoredVideo: mocks.readStoredVideo }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  loggers: { processor: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } },
}));

import { processVideo, isVideo } from '../video-processor';

const HASH = 'a'.repeat(64);
const JOB = { contentHash: HASH, fileId: 'page-1', mimeType: 'video/mp4' };
const SAMPLE = Buffer.from('ftyp');

describe('processVideo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sampleOriginal.mockResolvedValue({ sample: SAMPLE, encrypted: false });
    mocks.detectContentType.mockResolvedValue({ label: 'mp4', mimeType: 'video/mp4' });
    mocks.readStoredVideo.mockResolvedValue({ duration: 120.5, width: 1920, height: 1080 });
  });

  it('reads the stored video when its bytes are a video', async () => {
    expect(await processVideo(JOB)).toEqual({ success: true, duration: 120.5, width: 1920, height: 1080 });
    expect(mocks.detectContentType).toHaveBeenCalledWith(SAMPLE);
    expect(mocks.readStoredVideo).toHaveBeenCalledWith(HASH, false);
  });

  it('does not open a file that only claims to be a video', async () => {
    mocks.detectContentType.mockResolvedValue({ label: 'm3u', mimeType: 'application/octet-stream' });
    expect(await processVideo(JOB)).toMatchObject({ success: false });
    expect(mocks.readStoredVideo).not.toHaveBeenCalled();
  });

  it('is no success when nothing could be read, so what the page has stays', async () => {
    mocks.readStoredVideo.mockResolvedValue({});
    expect(await processVideo(JOB)).toMatchObject({ success: false });
  });

  it('throws, to be tried again, when storage fails or the file is not there', async () => {
    mocks.sampleOriginal.mockRejectedValueOnce(new Error('connection reset'));
    await expect(processVideo(JOB)).rejects.toThrow('connection reset');
    mocks.sampleOriginal.mockResolvedValueOnce(null);
    await expect(processVideo(JOB)).rejects.toThrow('not found');
  });
});

describe('isVideo', () => {
  it('returns true for video/mp4', () => expect(isVideo('video/mp4')).toBe(true));
  it('returns true for video/quicktime', () => expect(isVideo('video/quicktime')).toBe(true));
  it('returns false for image/jpeg', () => expect(isVideo('image/jpeg')).toBe(false));
});
