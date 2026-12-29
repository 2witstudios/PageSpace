import { loggers } from '@pagespace/lib/logging/logger-config';
import { contentStore } from '../server';
import { detectContentType } from '../services/processing-pipeline';
import { documentLine } from '../services/document-line';
import { readStoredVideo } from '../services/video-reader';
import type { VideoProcessJobData, VideoProcessResult } from '../types';

/**
 * Reprocess a video: read its metadata and thumbnail again.
 *
 * The page's MIME type is only what was declared for it, so the stored bytes
 * decide whether ffmpeg gets to open the file.
 */
export async function processVideo(data: VideoProcessJobData): Promise<VideoProcessResult> {
  const { contentHash, fileId } = data;

  const stored = await contentStore.sampleOriginal(contentHash);
  if (!stored) throw new Error(`Original file not found: ${contentHash}`);

  const detected = await detectContentType(stored.sample);
  if (!isVideo(detected.mimeType)) {
    loggers.processor.warn('Video processing skipped: the file is not a video', { contentHash, fileId, label: detected.label });
    return { success: false, error: `Not a video: ${detected.label}` };
  }

  const reading = await documentLine.run(() => readStoredVideo(contentHash, stored.encrypted));
  // Thrown, to be tried again: storage may have been unreachable.
  if (Object.keys(reading).length === 0) throw new Error('The video could not be read');
  loggers.processor.info('Video processing succeeded', { contentHash, fileId, ...reading });
  return { success: true, ...reading };
}

export function isVideo(mimeType: string): boolean {
  return mimeType.startsWith('video/');
}
