/**
 * Uploading a large file in parts. See the operations' own comment
 * (operations/uploads.ts) for the protocol; `uploadFile` is the way in.
 *
 * One part per worker is in memory at a time. A part that fails is sent again on
 * its own, so a dropped connection costs one part, not the file.
 */
import type { z } from 'zod';
import { isNetworkError, isPageSpaceError, isRateLimitError, isServerError, isTimeoutError } from '../errors.js';
import {
  cancelMultipartUpload,
  finishMultipartUpload,
  getMultipartUploadStatus,
  signUploadParts,
  startMultipartUpload,
} from '../operations/uploads.js';
import { computeContentHash } from './upload-file.js';
import type { OperationInvoker, UploadBytes, UploadFileInput, UploadFileResult } from './upload-file.js';

/** Files above this go up in parts. */
export const MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024;

const PARTS_AT_ONCE = 4;
const URLS_PER_REQUEST = 16;
/** With the delays below, a dropped connection has several minutes to come back. */
const MAX_ATTEMPTS = 12;
const MAX_DELAY_MS = 30_000;
const URL_MARGIN_MS = 5 * 60_000;
const MAX_FINISH_ROUNDS = 3;
const POLL_MS = 2_000;
const MAX_POLL_MS = 10_000;

export type UploadProgress =
  | { readonly phase: 'uploading'; readonly sentBytes: number; readonly totalBytes: number }
  | { readonly phase: 'checking' };

/** The server took the bytes and then refused the file. The message is its reason. */
export class LargeUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LargeUploadError';
  }
}

type StartedUpload = z.infer<typeof startMultipartUpload.outputSchema>;

export function startLargeUpload(client: OperationInvoker, input: UploadFileInput, fileSize: number): Promise<StartedUpload> {
  return client.invoke(startMultipartUpload, {
    driveId: input.driveId,
    filename: input.filename,
    mimeType: input.mimeType,
    fileSize,
    title: input.title ?? input.filename,
    parentId: input.parentId,
    position: input.position,
    afterNodeId: input.afterNodeId,
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isWorthRetrying = (error: unknown): boolean =>
  isNetworkError(error) || isTimeoutError(error) || isServerError(error) || isRateLimitError(error);

async function withRetries<T>(work: () => Promise<T>, retryable: (error: unknown) => boolean): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !retryable(error)) throw error;
      await sleep(Math.min(MAX_DELAY_MS, 1_000 * 2 ** (attempt - 1)));
    }
  }
}

async function readSlice(bytes: UploadBytes, start: number, end: number): Promise<Uint8Array> {
  if (bytes instanceof Blob) return new Uint8Array(await bytes.slice(start, end).arrayBuffer());
  return bytes instanceof Uint8Array ? bytes.subarray(start, end) : new Uint8Array(bytes, start, end - start);
}

interface LargeUploadEffects {
  /** Sends one part to storage. Throws on any refusal. */
  readonly put: (url: string, part: Uint8Array, headers: Record<string, string>) => Promise<void>;
  readonly onProgress?: (progress: UploadProgress) => void;
}

export async function uploadLargeFile(
  client: OperationInvoker,
  bytes: UploadBytes,
  fileSize: number,
  { jobId, partSize, partCount }: StartedUpload,
  { put, onProgress }: LargeUploadEffects,
): Promise<UploadFileResult> {
  const endOf = (partNumber: number): number => Math.min(fileSize, partNumber * partSize);
  const startOf = (partNumber: number): number => (partNumber - 1) * partSize;
  /** One for each part, for the proof `finishMultipart` asks for. */
  const digests: string[] = new Array<string>(partCount);

  const sendParts = async (partNumbers: readonly number[]): Promise<void> => {
    let sentBytes = fileSize - partNumbers.reduce((sum, n) => sum + endOf(n) - startOf(n), 0);
    let failed = false;
    const sendBatch = async (batch: readonly number[]): Promise<void> => {
      const urls = new Map<number, string>();
      let headers: Record<string, string> = {};
      let expiresAt = 0;
      const sign = async (): Promise<void> => {
        const signed = await withRetries(() => client.invoke(signUploadParts, { jobId, partNumbers: [...batch] }), isWorthRetrying);
        for (const part of signed.parts) urls.set(part.partNumber, part.url);
        headers = signed.headers;
        expiresAt = Date.parse(signed.expiresAt);
      };
      await sign();

      let next = 0;
      const work = async (): Promise<void> => {
        for (let i = next++; i < batch.length && !failed; i = next++) {
          const partNumber = batch[i];
          await withRetries(async () => {
            if (expiresAt - Date.now() < URL_MARGIN_MS) await sign();
            const url = urls.get(partNumber);
            if (!url) throw new LargeUploadError(`The server signed no target for part ${partNumber}`);
            const part = await readSlice(bytes, startOf(partNumber), endOf(partNumber));
            digests[partNumber - 1] ??= await computeContentHash(new Blob([jobId, part as unknown as BlobPart]));
            await put(url, part, headers).catch((error: unknown) => {
              // Storage may have refused the URL itself, so the next attempt gets a new one.
              expiresAt = 0;
              throw error;
            });
            // Another part giving up ends this one's retries; whether bytes may go to this host never changes.
          }, (error) => !failed && !isPageSpaceError(error) && (error as Error | null)?.name !== 'InsecureStorageTargetError' && !(error instanceof LargeUploadError));
          sentBytes += endOf(partNumber) - startOf(partNumber);
          onProgress?.({ phase: 'uploading', sentBytes, totalBytes: fileSize });
        }
      };
      const workers = await Promise.allSettled(Array.from({ length: Math.min(PARTS_AT_ONCE, batch.length) }, () =>
        work().catch((error: unknown) => {
          failed = true;
          throw error;
        }),
      ));
      const failure = workers.find((worker) => worker.status === 'rejected');
      if (failure) throw failure.reason;
    };
    for (let i = 0; i < partNumbers.length; i += URLS_PER_REQUEST) await sendBatch(partNumbers.slice(i, i + URLS_PER_REQUEST));
  };

  const all = Array.from({ length: partCount }, (_, i) => i + 1);
  let finished = false;
  /** A finish that got no answer may have arrived: then the server is checking the file. */
  let mayBeChecking = false;
  try {
    let wanted: readonly number[] = all;
    for (let round = 1; !finished; round++) {
      await sendParts(wanted);
      const proof = await computeContentHash(new Blob(digests));
      try {
        await withRetries(() => client.invoke(finishMultipartUpload, { jobId, proof }), isWorthRetrying);
        finished = true;
      } catch (error) {
        mayBeChecking = isWorthRetrying(error);
        if (mayBeChecking || round >= MAX_FINISH_ROUNDS) throw error;
        const { received } = await withRetries(
          () => client.invoke(signUploadParts, { jobId, partNumbers: [], includeReceived: true }),
          isWorthRetrying,
        );
        const arrived = new Set(received);
        wanted = all.filter((n) => !arrived.has(n));
        // Nothing to send again, so the refusal was about something else.
        if (wanted.length === 0) throw error;
      }
    }
  } catch (error) {
    if (mayBeChecking) throw error;
    // Best-effort, as for a small upload: it must not replace the real cause.
    try {
      await client.invoke(cancelMultipartUpload, { jobId });
    } catch {
      // discarded on purpose
    }
    throw error;
  }

  onProgress?.({ phase: 'checking' });
  for (let delay = POLL_MS; ; delay = Math.min(MAX_POLL_MS, delay * 1.25)) {
    const answer = await withRetries(() => client.invoke(getMultipartUploadStatus, { jobId }), isWorthRetrying);
    if (answer.status === 'failed') throw new LargeUploadError(answer.error ?? 'Upload failed');
    if (answer.status === 'done' && answer.page) {
      return { page: answer.page, contentHash: answer.contentHash ?? answer.page.contentHash ?? '', deduplicated: false };
    }
    await sleep(delay);
  }
}
