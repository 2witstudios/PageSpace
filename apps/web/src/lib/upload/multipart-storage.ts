import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PART_HEADERS } from '@pagespace/lib/services/multipart-upload-core';
import { getPartSigningClient, getS3Bucket, getS3Client } from '@/lib/presigned-url';

/** Storage calls for multipart uploads. Every key here is a per-job staging key. */

export interface ReceivedPart {
  partNumber: number;
  size: number;
  etag: string;
}

const isMissing = (err: unknown): boolean => {
  const error = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return error?.name === 'NoSuchUpload' || error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;
};

export async function createStorageUpload(key: string, contentType: string): Promise<string> {
  const created = await getS3Client().send(new CreateMultipartUploadCommand({ Bucket: getS3Bucket(), Key: key, ContentType: contentType }));
  if (!created.UploadId) throw new Error('Storage returned no upload ID');
  return created.UploadId;
}

/**
 * A URL that takes exactly `size` bytes as one part: the length is signed, so
 * storage refuses any other. It has to be sent with PART_HEADERS. It stops working once the upload is completed or aborted.
 */
export function signPart(input: { key: string; storageUploadId: string; partNumber: number; size: number; ttlSeconds: number }): Promise<string> {
  const command = new UploadPartCommand({
    Bucket: getS3Bucket(),
    Key: input.key,
    UploadId: input.storageUploadId,
    PartNumber: input.partNumber,
    ContentLength: input.size,
  });
  command.middlewareStack.add(
    (next) => (args) => {
      Object.assign((args.request as { headers: Record<string, string> }).headers, PART_HEADERS);
      return next(args);
    },
    { step: 'build', name: 'partHeaders' },
  );
  const names = new Set(Object.keys(PART_HEADERS));
  return getSignedUrl(getPartSigningClient(), command, {
    expiresIn: input.ttlSeconds,
    signableHeaders: new Set(['host', 'content-length', ...names]),
    // In the URL instead, storage would not look at them.
    unhoistableHeaders: names,
  });
}

/** Every part storage holds, or null when it no longer knows the upload (completed or aborted). */
export async function listReceivedParts(key: string, storageUploadId: string): Promise<ReceivedPart[] | null> {
  const parts: ReceivedPart[] = [];
  let marker: string | undefined;
  for (;;) {
    let page;
    try {
      page = await getS3Client().send(new ListPartsCommand({ Bucket: getS3Bucket(), Key: key, UploadId: storageUploadId, PartNumberMarker: marker }));
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    for (const part of page.Parts ?? []) {
      if (part.PartNumber && part.ETag) parts.push({ partNumber: part.PartNumber, size: part.Size ?? 0, etag: part.ETag });
    }
    if (!page.IsTruncated || !page.NextPartNumberMarker || page.NextPartNumberMarker === marker) return parts;
    marker = page.NextPartNumberMarker;
  }
}

/** Joins the parts into the staged object. `false` when storage no longer knows the upload. */
export async function completeStorageUpload(key: string, storageUploadId: string, parts: readonly ReceivedPart[]): Promise<boolean> {
  try {
    await getS3Client().send(new CompleteMultipartUploadCommand({
      Bucket: getS3Bucket(),
      Key: key,
      UploadId: storageUploadId,
      MultipartUpload: {
        Parts: [...parts].sort((a, b) => a.partNumber - b.partNumber).map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
      },
    }));
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** Drops an upload and every part it holds. Not an error when there is nothing left to drop. */
export async function abortStorageUpload(key: string, storageUploadId: string): Promise<void> {
  try {
    await getS3Client().send(new AbortMultipartUploadCommand({ Bucket: getS3Bucket(), Key: key, UploadId: storageUploadId }));
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
}

export async function storedObjectSize(key: string): Promise<number | null> {
  try {
    const head = await getS3Client().send(new HeadObjectCommand({ Bucket: getS3Bucket(), Key: key }));
    return head.ContentLength ?? null;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export interface UnfinishedStorageUpload {
  key: string;
  storageUploadId: string;
  initiatedAt: Date;
}

/** One page of uploads under `prefix` that were neither completed nor aborted. */
export async function listUnfinishedStorageUploads(prefix: string, after?: { key: string; storageUploadId: string }): Promise<{
  uploads: UnfinishedStorageUpload[];
  next: { key: string; storageUploadId: string } | null;
}> {
  const page = await getS3Client().send(new ListMultipartUploadsCommand({
    Bucket: getS3Bucket(),
    Prefix: prefix,
    KeyMarker: after?.key,
    UploadIdMarker: after?.storageUploadId,
  }));
  const uploads = (page.Uploads ?? []).flatMap((upload) =>
    upload.Key?.startsWith(prefix) && upload.UploadId && upload.Initiated
      ? [{ key: upload.Key, storageUploadId: upload.UploadId, initiatedAt: upload.Initiated }]
      : [],
  );
  const next = page.IsTruncated && page.NextKeyMarker && page.NextUploadIdMarker
    ? { key: page.NextKeyMarker, storageUploadId: page.NextUploadIdMarker }
    : null;
  return { uploads, next };
}
