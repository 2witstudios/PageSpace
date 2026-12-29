import crypto from 'crypto';
import { DeleteObjectCommand, GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { COPY_LIMITS, copyObject } from '@pagespace/lib/services/copy-object';
import { buildS3Key } from '@pagespace/lib/services/upload-validation';
import { buildUploadStagingKey } from '@pagespace/lib/services/multipart-upload-core';
import { HeadTailSample } from '../services/head-tail-sample';

/** A download that sends nothing for this long is not coming back. */
const STALLED_MS = 60 * 1000;

export interface InspectedUpload {
  contentHash: string;
  size: number;
  /** Its two ends, enough to detect its type. */
  sample: Buffer;
}

const isMissing = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};

/** The staged objects of large uploads: joined from parts by the web app, and written by no one after that. */
export class UploadStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly limits = { ...COPY_LIMITS, stalledMs: STALLED_MS },
  ) {}

  /** Read a staged object through once, holding none of it. Null when there is none. */
  async inspect(uploadId: string): Promise<InspectedUpload | null> {
    const stalled = new AbortController();
    const stall = () => stalled.abort(new Error('Storage stopped sending the file'));
    let watchdog = setTimeout(stall, this.limits.stalledMs);
    try {
      const response = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: buildUploadStagingKey(uploadId) }),
        { abortSignal: stalled.signal },
      );
      const hash = crypto.createHash('sha256');
      const sample = new HeadTailSample();
      for await (const chunk of (response.Body ?? []) as AsyncIterable<Uint8Array>) {
        clearTimeout(watchdog);
        watchdog = setTimeout(stall, this.limits.stalledMs);
        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        hash.update(bytes);
        sample.add(bytes);
      }
      return { contentHash: hash.digest('hex'), size: sample.size, sample: sample.bytes() };
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    } finally {
      clearTimeout(watchdog);
    }
  }

  /** Copy a staged object to the key its content is served from. False when there is no staged object. */
  async publish(uploadId: string, contentHash: string, size: number): Promise<boolean> {
    try {
      await copyObject({
        client: this.s3,
        from: { bucket: this.bucket, key: buildUploadStagingKey(uploadId) },
        to: { bucket: this.bucket, key: buildS3Key(contentHash) },
        size,
        limits: this.limits,
      });
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  async discard(uploadId: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: buildUploadStagingKey(uploadId) }));
  }
}
