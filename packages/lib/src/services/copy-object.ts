import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCopyCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

const GIB = 1024 * 1024 * 1024;
const COPIES_AT_ONCE = 4;
/** For requests that only name things. */
const CONTROL_TIMEOUT_MS = 60 * 1000;
/** Copying happens inside storage; one request taking longer than this is stuck. */
const COPY_TIMEOUT_MS = 30 * 60 * 1000;

export const COPY_LIMITS = {
  /** The most one CopyObject may copy. */
  singleCopyMaxBytes: 5 * GIB,
  copyPartBytes: GIB,
};

export interface CopyObjectParams {
  /** Must be able to read the source and write the target. */
  client: S3Client;
  from: { bucket: string; key: string };
  to: { bucket: string; key: string };
  /** The source's size in bytes. */
  size: number;
  limits?: typeof COPY_LIMITS;
}

/**
 * Copy an object of any size inside storage; its bytes never come here. One larger than a
 * single copy may take is copied in ranges, and does not keep the source's stored content type.
 */
export async function copyObject({ client, from, to, size, limits = COPY_LIMITS }: CopyObjectParams): Promise<void> {
  const target = { Bucket: to.bucket, Key: to.key };
  const CopySource = `${from.bucket}/${from.key}`;
  if (size <= limits.singleCopyMaxBytes) {
    await client.send(new CopyObjectCommand({ ...target, CopySource }), { abortSignal: AbortSignal.timeout(COPY_TIMEOUT_MS) });
    return;
  }

  const { UploadId } = await client.send(new CreateMultipartUploadCommand(target), { abortSignal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) });
  if (!UploadId) throw new Error('Storage returned no upload ID');
  try {
    const partCount = Math.ceil(size / limits.copyPartBytes);
    const etags = new Array<string>(partCount);
    let next = 0;
    const copyNext = async (): Promise<void> => {
      for (let i = next++; i < partCount; i = next++) {
        const first = i * limits.copyPartBytes;
        const last = Math.min(size, first + limits.copyPartBytes) - 1;
        const copied = await client.send(
          new UploadPartCopyCommand({ ...target, UploadId, PartNumber: i + 1, CopySource, CopySourceRange: `bytes=${first}-${last}` }),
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
    await client.send(new CompleteMultipartUploadCommand({
      ...target,
      UploadId,
      MultipartUpload: { Parts: etags.map((ETag, i) => ({ ETag, PartNumber: i + 1 })) },
    }), { abortSignal: AbortSignal.timeout(COPY_TIMEOUT_MS) });
  } catch (err) {
    await client.send(new AbortMultipartUploadCommand({ ...target, UploadId }), { abortSignal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) }).catch(() => undefined);
    throw err;
  }
}
