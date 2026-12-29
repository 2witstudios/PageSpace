import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { MAX_PARTS_PER_REQUEST, planParts } from '@pagespace/lib/services/multipart-upload-core';
import { computeContentHash } from './content-hash';
import { UploadCancelledError, throwIfAborted, type UploadOptions } from './upload-progress';

/**
 * Upload a large file in parts, straight to storage, holding only the parts on
 * their way in memory:
 *
 *   start → parts, four at a time, each retried on its own → finish → wait for the check
 *
 * Shared by drive files and attachments; only the URL that starts them differs.
 */

const STEPS_URL = '/api/upload/multipart';
const PARTS_AT_ONCE = 4;
/** With the delays below, a dropped connection has several minutes to come back. */
const MAX_ATTEMPTS = 12;
const MAX_DELAY_MS = 30_000;
/** A part that sends nothing for this long has lost its connection. */
const STALLED_MS = 60_000;
/** Ask for a new URL rather than start a part on one about to expire. */
const URL_MARGIN_MS = 5 * 60_000;
const POLL_MS = 2_000;
const MAX_POLL_MS = 10_000;
/** Dropping a failed upload is best-effort: the sweep does it otherwise. */
const CANCEL_TIMEOUT_MS = 15_000;

/** An answer that trying again won't change. */
class RefusedError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown>) {
    super(message);
    this.name = 'RefusedError';
  }
}

/** The finish got no answer. It may have arrived: then the upload is being checked, and must be left to that. */
class UnansweredFinishError extends Error {}

/** The status an upload endpoint refused with, for callers that word it themselves. */
export const refusalStatus = (error: unknown): number | null => (error instanceof RefusedError ? error.status : null);

const isTransient = (status: number): boolean => status === 408 || status === 425 || status >= 500;

const backoffMs = (attempt: number): number => Math.min(MAX_DELAY_MS, 1_000 * 2 ** (attempt - 1)) * (0.75 + Math.random() / 2);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new UploadCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** Try until it works, a definite refusal, a cancel, or the attempts run out. */
async function withRetries<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);
    try {
      return await work();
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof RefusedError || error instanceof UploadCancelledError || attempt >= MAX_ATTEMPTS) throw error;
      await sleep(backoffMs(attempt), signal);
    }
  }
}

async function api(url: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetchWithAuth(url, body === undefined ? { signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok) return answer;
  const message = typeof answer.error === 'string' ? answer.error : 'Upload failed';
  if (isTransient(response.status)) throw new Error(message);
  throw new RefusedError(message, response.status, answer);
}

interface PartTarget {
  url: string;
  headers: Record<string, string>;
}

/** Send one part. Any failure is worth another try, with a new URL when storage refused this one. */
function sendPart({ url, headers }: PartTarget, part: Blob, onSent: (bytes: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new UploadCancelledError());
    const xhr = new XMLHttpRequest();
    let stalled: ReturnType<typeof setTimeout>;
    const watch = () => {
      clearTimeout(stalled);
      stalled = setTimeout(() => xhr.abort(), STALLED_MS);
    };
    const cancel = () => xhr.abort();
    const settle = (finish: () => void) => {
      clearTimeout(stalled);
      signal?.removeEventListener('abort', cancel);
      finish();
    };
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      watch();
      onSent(event.loaded);
    };
    xhr.onload = () => settle(() => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed with status ${xhr.status}`))));
    xhr.onerror = () => settle(() => reject(new Error('The connection was lost while uploading')));
    xhr.onabort = () => settle(() => reject(signal?.aborted ? new UploadCancelledError() : new Error('The connection was lost while uploading')));
    signal?.addEventListener('abort', cancel, { once: true });
    watch();
    // A slice has no type, so no Content-Type is sent: none was signed.
    xhr.send(part);
  });
}

/** `digests` gains the digest of each part sent, for the proof (PROOF_PATTERN). */
async function sendParts(jobId: string, file: File, digests: Map<number, string>, partNumbers: readonly number[], { onProgress, signal }: UploadOptions): Promise<void> {
  const { partSize, partCount } = planParts(file.size);
  const lengthOf = (n: number) => (n < partCount ? partSize : file.size - partSize * (partCount - 1));

  const sent = new Map<number, number>();
  const alreadyThere = file.size - partNumbers.reduce((sum, n) => sum + lengthOf(n), 0);
  const report = (partNumber: number, bytes: number) => {
    sent.set(partNumber, bytes);
    let total = alreadyThere;
    for (const count of sent.values()) total += count;
    onProgress?.({ phase: 'uploading', percent: Math.min(100, Math.floor((total / file.size) * 100)) });
  };

  // The first part to give up stops the others.
  const stop = new AbortController();
  const cancel = () => stop.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });

  const urls = new Map<number, PartTarget & { expiresAt: number }>();
  let signing: Promise<void> | null = null;
  const signAhead = async (from: number): Promise<void> => {
    // Hashed at once, neighbours get here in any order: include those just before.
    const at = Math.max(0, partNumbers.indexOf(from) - PARTS_AT_ONCE + 1);
    const wanted = partNumbers.slice(at, at + Math.min(MAX_PARTS_PER_REQUEST, PARTS_AT_ONCE * 4)).filter((n) => !urls.has(n));
    const answer = await api(`${STEPS_URL}/parts`, { jobId, partNumbers: wanted }, stop.signal);
    const expiresAt = Date.parse(String(answer.expiresAt));
    const headers = answer.headers as Record<string, string>;
    for (const part of (answer.parts ?? []) as Array<{ partNumber: number; url: string }>) urls.set(part.partNumber, { url: part.url, headers, expiresAt });
  };
  const urlFor = async (partNumber: number): Promise<PartTarget> => {
    for (;;) {
      const known = urls.get(partNumber);
      if (known && known.expiresAt - Date.now() > URL_MARGIN_MS) return known;
      urls.delete(partNumber);
      // One request at a time: the workers want neighbouring parts, and one answer covers them all.
      if (!signing) signing = signAhead(partNumber).finally(() => { signing = null; });
      await signing;
      if (!signing && !urls.has(partNumber)) await signAhead(partNumber);
    }
  };

  let next = 0;
  const work = async (): Promise<void> => {
    for (let i = next++; i < partNumbers.length; i = next++) {
      const partNumber = partNumbers[i];
      const start = (partNumber - 1) * partSize;
      await withRetries(async () => {
        try {
          const part = file.slice(start, start + lengthOf(partNumber));
          if (!digests.has(partNumber)) digests.set(partNumber, await computeContentHash(new Blob([jobId, part])));
          await sendPart(await urlFor(partNumber), part, (bytes) => report(partNumber, bytes), stop.signal);
          report(partNumber, lengthOf(partNumber));
        } catch (error) {
          urls.delete(partNumber);
          report(partNumber, 0);
          throw error;
        }
      }, stop.signal);
    }
  };
  let failure: { error: unknown } | null = null;
  await Promise.all(Array.from({ length: Math.min(PARTS_AT_ONCE, partNumbers.length) }, () =>
    work().catch((error: unknown) => {
      failure ??= { error };
      stop.abort();
    }),
  ));
  signal?.removeEventListener('abort', cancel);
  throwIfAborted(signal);
  if (failure) throw (failure as { error: unknown }).error;
}

/** Tell the server every part is in, sending again any it says are not. */
async function finish(jobId: string, file: File, digests: Map<number, string>, options: UploadOptions): Promise<void> {
  const inOrder = [...digests].sort(([a], [b]) => a - b).map(([, digest]) => digest);
  const proof = await computeContentHash(new Blob(inOrder));
  for (let round = 1; ; round++) {
    try {
      await withRetries(() => api(`${STEPS_URL}/finish`, { jobId, proof }, options.signal), options.signal);
      return;
    } catch (error) {
      if (!(error instanceof RefusedError)) throw new UnansweredFinishError(error instanceof Error ? error.message : 'Upload failed');
      const missing = error.body.missingParts;
      if (!Array.isArray(missing) || round >= 3) throw error;
      await sendParts(jobId, file, digests, missing as number[], options);
    }
  }
}

async function waitForResult(jobId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let delay = POLL_MS;
  for (;;) {
    const answer = await withRetries(() => api(`${STEPS_URL}/status?jobId=${encodeURIComponent(jobId)}`, undefined, signal), signal);
    if (answer.status === 'done') return answer;
    if (answer.status === 'failed') throw new Error(typeof answer.error === 'string' ? answer.error : 'Upload failed');
    await sleep(delay, signal);
    delay = Math.min(MAX_POLL_MS, delay * 1.25);
  }
}

/**
 * Returns the finished upload's status answer: `page` for a drive file, `file` for
 * an attachment. Throws UploadCancelledError when `signal` was aborted. The
 * upload is dropped on every failure but one: once it is being checked, losing
 * the connection doesn't stop it.
 */
export async function uploadInParts(input: {
  startUrl: string;
  /** What the start route needs besides the file itself. */
  target?: Record<string, unknown>;
  filename: string;
  mimeType: string;
  file: File;
}, options: UploadOptions = {}): Promise<Record<string, unknown>> {
  const { file } = input;
  const { signal } = options;
  throwIfAborted(signal);
  // Not cut off by a cancel: the answer names what there is to drop.
  const { jobId } = await api(input.startUrl, { ...input.target, filename: input.filename, mimeType: input.mimeType, fileSize: file.size });
  if (typeof jobId !== 'string') throw new Error('Upload failed');

  let checking = false;
  try {
    throwIfAborted(signal);
    const { partCount } = planParts(file.size);
    const digests = new Map<number, string>();
    await sendParts(jobId, file, digests, Array.from({ length: partCount }, (_, i) => i + 1), options);
    await finish(jobId, file, digests, options);
    checking = true;
    options.onProgress?.({ phase: 'checking' });
    return await waitForResult(jobId, signal);
  } catch (error) {
    const mayBeChecking = checking || error instanceof UnansweredFinishError;
    if (!mayBeChecking || signal?.aborted) await api(`${STEPS_URL}/cancel`, { jobId }, AbortSignal.timeout(CANCEL_TIMEOUT_MS)).catch(() => undefined);
    throw signal?.aborted ? new UploadCancelledError() : error;
  }
}
