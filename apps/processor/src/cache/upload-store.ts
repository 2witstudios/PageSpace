import crypto from 'crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  UploadPartCopyCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { buildS3Key } from '@pagespace/lib/services/upload-validation';
import { buildUploadStagingKey } from '@pagespace/lib/services/multipart-upload-core';
import { HeadTailSample } from '../services/head-tail-sample';

const GIB = 1024 * 1024 * 1024;
/** The most one CopyObject may copy. */
const SINGLE_COPY_MAX_BYTES = 5 * GIB;
const COPY_PART_BYTES = GIB;
const COPIES_AT_ONCE = 4;
/** A download that sends nothing for this long is not coming back. */
const STALLED_MS = 60 * 1000;
/** Copying happens inside storage; one request taking longer than this is stuck. */
const COPY_TIMEOUT_MS = 30 * 60 * 1000;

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
    private readonly limits = { singleCopyMaxBytes: SINGLE_COPY_MAX_BYTES, copyPartBytes: COPY_PART_BYTES, stalledMs: STALLED_MS },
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
    const CopySource = `${this.bucket}/${buildUploadStagingKey(uploadId)}`;
    const Key = buildS3Key(contentHash);
    try {
      if (size <= this.limits.singleCopyMaxBytes) {
        await this.s3.send(new CopyObjectCommand({ Bucket: this.bucket, Key, CopySource }), { abortSignal: AbortSignal.timeout(COPY_TIMEOUT_MS) });
      } else {
        await this.copyInParts(CopySource, Key, size);
      }
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  private async copyInParts(CopySource: string, Key: string, size: number): Promise<void> {
    const target = { Bucket: this.bucket, Key };
    const { UploadId } = await this.s3.send(new CreateMultipartUploadCommand(target));
    if (!UploadId) throw new Error('Storage returned no upload ID');
    try {
      const partCount = Math.ceil(size / this.limits.copyPartBytes);
      const etags = new Array<string>(partCount);
      let next = 0;
      const copyNext = async (): Promise<void> => {
        for (let i = next++; i < partCount; i = next++) {
          const from = i * this.limits.copyPartBytes;
          const to = Math.min(size, from + this.limits.copyPartBytes) - 1;
          const copied = await this.s3.send(
            new UploadPartCopyCommand({ ...target, UploadId, PartNumber: i + 1, CopySource, CopySourceRange: `bytes=${from}-${to}` }),
            { abortSignal: AbortSignal.timeout(COPY_TIMEOUT_MS) },
          );
          const etag = copied.CopyPartResult?.ETag;
          if (!etag) throw new Error('Storage copied a part without an ETag');
          etags[i] = etag;
        }
      };
      // Settled, not raced: an abort while a part is still being copied can leave that part behind.
      const copies = await Promise.allSettled(Array.from({ length: Math.min(COPIES_AT_ONCE, partCount) }, copyNext));
      const failed = copies.find((copy) => copy.status === 'rejected');
      if (failed) throw failed.reason;
      await this.s3.send(new CompleteMultipartUploadCommand({
        ...target,
        UploadId,
        MultipartUpload: { Parts: etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
      }));
    } catch (err) {
      await this.s3.send(new AbortMultipartUploadCommand({ ...target, UploadId })).catch(() => undefined);
      throw err;
    }
  }

  async discard(uploadId: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: buildUploadStagingKey(uploadId) }));
  }
}
