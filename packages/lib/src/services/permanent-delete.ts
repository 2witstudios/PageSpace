/**
 * Deleting stored objects for good. Storage may keep what is deleted for some
 * days: Tigris with soft delete, or any versioned bucket. A takedown may not
 * leave that behind, so it deletes through here.
 */

import { DeleteObjectCommand, ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';
import { loggers } from '../logging/logger-config';

interface KeptVersion {
  key: string;
  versionId: string;
  etag?: string;
}

/** Tigris lists and removes what it keeps only for requests with this header. Other storage ignores it. */
function forDeletedObjects<T extends ListObjectVersionsCommand | DeleteObjectCommand>(command: T): T {
  // Both commands take this the same way; the compiler can't call a union of their signatures.
  (command as DeleteObjectCommand).middlewareStack.add(
    (next) => (args) => {
      (args.request as { headers: Record<string, string> }).headers['x-tigris-soft-delete'] = 'true';
      return next(args);
    },
    { step: 'build', name: 'tigrisSoftDeleteHeader' },
  );
  return command;
}

/**
 * What storage keeps under a prefix of objects that were deleted or replaced.
 * Never the object being served: storage without versions lists that one too, as
 * the latest, with the version "null".
 */
async function listKeptVersions(client: S3Client, bucket: string, prefix: string): Promise<KeptVersion[]> {
  const kept: KeptVersion[] = [];
  let KeyMarker: string | undefined;
  let VersionIdMarker: string | undefined;
  for (;;) {
    let page;
    try {
      page = await client.send(forDeletedObjects(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker })));
    } catch (err) {
      // Storage that has no versions at all keeps none.
      if ((err as { name?: string })?.name === 'NotImplemented') return [];
      throw err;
    }
    for (const { Key, VersionId, IsLatest, ETag } of page.Versions ?? []) {
      if (Key?.startsWith(prefix) && VersionId && VersionId !== 'null' && IsLatest === false) kept.push({ key: Key, versionId: VersionId, etag: ETag });
    }
    if (!page.IsTruncated || !page.NextKeyMarker) return kept;
    if (page.NextKeyMarker === KeyMarker && page.NextVersionIdMarker === VersionIdMarker) throw new Error('Storage repeated a page of versions');
    KeyMarker = page.NextKeyMarker;
    VersionIdMarker = page.NextVersionIdMarker;
  }
}

/** One at a time: Tigris refuses this in a batch. */
async function purge(client: S3Client, bucket: string, versions: readonly KeptVersion[]): Promise<void> {
  for (const { key, versionId } of versions) {
    await client.send(forDeletedObjects(new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId })));
  }
}

export interface DeletedObject {
  key: string;
  etag?: string;
}

export interface PermanentDelete {
  client: S3Client;
  bucket: string;
  /** Where the objects are. Each ends in "/", so it can't match a neighbour that merely starts the same. */
  folders: readonly string[];
  /**
   * The exact objects `remove` deletes: only versions of these that it leaves
   * behind are purged, and with an `etag` only if they are still that one.
   */
  objects: readonly DeletedObject[];
}

export interface PermanentDeleteOutcome<T> {
  result: T;
  /** False when storage may still keep what was deleted. */
  purged: boolean;
  /** Versions that were already there, and are left to expire: no one has read them. A retry counts what its last attempt left. */
  earlier: number;
}

/**
 * Run `remove`, and then purge what storage kept of the objects it deleted.
 *
 * `remove` failing throws. What comes after can't be retried by running it again,
 * as the objects are gone by then: a failure there is logged, and `purged` is
 * false, for the caller to record.
 */
export async function deletePermanently<T>({ client, bucket, folders, objects }: PermanentDelete, remove: () => Promise<T>): Promise<PermanentDeleteOutcome<T>> {
  if (folders.some((folder) => !folder.endsWith('/'))) throw new Error('A folder must end in "/"');
  const list = async () => (await Promise.all(folders.map((folder) => listKeptVersions(client, bucket, folder)))).flat();
  const failed = (error: unknown): void => {
    loggers.security.error('Deleted objects may stay in storage until its own retention ends', error instanceof Error ? error : new Error(String(error)));
  };

  let before: Set<string> | null = null;
  try {
    before = new Set((await list()).map(idOf));
  } catch (error) {
    failed(error);
  }
  const result = await remove();
  // Without knowing what was there before, nothing can be told apart from it.
  if (!before) return { result, purged: false, earlier: 0 };
  const known = before;
  const outcome = { result, earlier: known.size };
  const etags = new Map(objects.map(({ key, etag }) => [key, etag]));
  try {
    const left = (await list()).filter((version) => !known.has(idOf(version)));
    const own = left.filter(({ key, etag }) => etags.has(key) && (!etags.get(key) || etags.get(key) === etag));
    await purge(client, bucket, own);
    // Anything else was stored after the listing: bytes no one has read, so they are left to expire.
    return { ...outcome, purged: own.length === left.length };
  } catch (error) {
    failed(error);
    return { ...outcome, purged: false };
  }
}

const idOf = ({ key, versionId }: KeptVersion): string => `${key}\n${versionId}`;
