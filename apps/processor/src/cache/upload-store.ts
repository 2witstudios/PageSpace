import crypto from 'crypto';
import { DeleteObjectCommand, GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { COPY_LIMITS, copyObject } from '@pagespace/lib/services/copy-object';
import { buildS3Key } from '@pagespace/lib/services/upload-validation';
import { buildUploadStagingKey } from '@pagespace/lib/services/multipart-upload-core';
import { HeadTailSample } from '../services/head-tail-sample';

/** A download that sends nothing for this long is not coming back. */
const STALLED_MS = 60 * 1000;
const DELETE_TIMEOUT_MS = 60 * 1000;

export interface InspectedUpload {
  contentHash: string;
  size: number;
  /** The proof (PROOF_PATTERN) an uploader who has these bytes can give. */
  proof: string;
  /** Its two ends, enough to detect its type. */
  sample: Buffer;
}

const isMissing = (err: unknown): boolean => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;
};

/** Works out the proof (PROOF_PATTERN) from the bytes as they stream by. */
class PartDigests {
  private readonly digests: string[] = [];
  private part: crypto.Hash | null = null;
  private room = 0;

  constructor(private readonly uploadId: string, private readonly partSize: number) {}

  update(bytes: Buffer): void {
    for (let at = 0; at < bytes.length; ) {
      if (!this.part) {
        this.part = crypto.createHash('sha256').update(this.uploadId);
        this.room = this.partSize;
      }
      const taken = bytes.subarray(at, at + this.room);
      this.part.update(taken);
      at += taken.length;
      this.room -= taken.length;
      if (this.room === 0) this.close();
    }
  }

  proof(): string {
    this.close();
    return crypto.createHash('sha256').update(this.digests.join('')).digest('hex');
  }

  private close(): void {
    if (this.part) this.digests.push(this.part.digest('hex'));
    this.part = null;
  }
}

/** The staged objects of large uploads: joined from parts by the web app, and written by no one after that. */
export class UploadStore {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly limits = { ...COPY_LIMITS, stalledMs: STALLED_MS },
  ) {}

  /** Read a staged object through once, holding none of it. Null when there is none. Throws once `signal` aborts. */
  async inspect(uploadId: string, partSize: number, signal?: AbortSignal): Promise<InspectedUpload | null> {
    const stalled = new AbortController();
    const stall = () => stalled.abort(new Error('Storage stopped sending the file'));
    let watchdog = setTimeout(stall, this.limits.stalledMs);
    const abortSignal = signal ? AbortSignal.any([stalled.signal, signal]) : stalled.signal;
    try {
      const response = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: buildUploadStagingKey(uploadId) }),
        { abortSignal },
      );
      const hash = crypto.createHash('sha256');
      const parts = new PartDigests(uploadId, partSize);
      const sample = new HeadTailSample();
      for await (const chunk of (response.Body ?? []) as AsyncIterable<Uint8Array>) {
        abortSignal.throwIfAborted();
        clearTimeout(watchdog);
        watchdog = setTimeout(stall, this.limits.stalledMs);
        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        hash.update(bytes);
        parts.update(bytes);
        sample.add(bytes);
      }
      return { contentHash: hash.digest('hex'), size: sample.size, proof: parts.proof(), sample: sample.bytes() };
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
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: buildUploadStagingKey(uploadId) }), { abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS) });
  }
}
