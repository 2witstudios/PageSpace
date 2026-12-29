import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
const toast = vi.hoisted(() => ({ loading: vi.fn(), dismiss: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { MIN_PART_BYTES, SINGLE_PUT_MAX_BYTES } from '@pagespace/lib/services/multipart-upload-core';
import { uploadInParts } from '../multipart-client';
import { uploadFileToS3 } from '../orchestrator';
import { uploadAttachment } from '../attachment-client';
import { UploadCancelledError, type UploadProgress } from '../upload-progress';

const SIZE = SINGLE_PUT_MAX_BYTES + 10;
const PAGE = { id: 'page-1' };
const slices: Array<[number, number]> = [];
const file = {
  name: 'film.mp4', type: 'video/mp4', size: SIZE,
  slice: (from: number, to: number) => {
    slices.push([from, to]);
    // Stands in for the real bytes, at their size.
    return Object.defineProperty(new Blob([`bytes ${from}-${to}`]), 'size', { value: to - from });
  },
  arrayBuffer: () => { throw new Error('read the whole file'); },
} as unknown as File;

type Answer = { status: number; body: unknown } | 'network';
let answers: Record<string, (body: Record<string, unknown>) => Answer>;
let requests: Array<{ step: string; body: Record<string, unknown> }>;
let put: (url: string, xhr: FakeXHR) => number | 'network' | 'hang';
let signed = 0;

class FakeXHR {
  static sent: string[] = [];
  upload = { onprogress: null as ((e: { loaded: number }) => void) | null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  url = '';
  open(_method: string, url: string) { this.url = url; }
  headers: Record<string, string> = {};
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.onabort?.(); }
  send(body: { size: number }) {
    FakeXHR.sent.push(this.url);
    queueMicrotask(() => {
      const result = put(this.url, this);
      if (result === 'hang') return;
      if (result === 'network') return this.onerror?.();
      this.upload.onprogress?.({ loaded: body.size });
      this.status = result;
      this.onload?.();
    });
  }
}
const partOf = (url: string) => Number(new URL(url).searchParams.get('part'));

beforeEach(() => {
  vi.useFakeTimers();
  fetchWithAuth.mockReset();
  toast.loading.mockReset().mockReturnValue('t');
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  // jsdom's cannot be read.
  vi.stubGlobal('Blob', NodeBlob);
  FakeXHR.sent = [];
  slices.length = 0;
  requests = [];
  put = () => 200;
  answers = {
    start: () => ({ status: 200, body: { jobId: 'job-1' } }),
    parts: (body) => ({
      status: 200,
      body: {
        parts: (body.partNumbers as number[]).map((partNumber) => ({ partNumber, url: `https://storage/x?part=${partNumber}&s=${++signed}` })),
        headers: { 'x-signed': 'yes' },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }),
    finish: () => ({ status: 202, body: { status: 'verifying' } }),
    status: () => ({ status: 200, body: { status: 'done', page: PAGE, file: { id: 'f' } } }),
    cancel: () => ({ status: 200, body: { success: true } }),
  };
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const step = url.split('/').at(-1)?.split('?')[0] as string;
    const body = init?.body ? JSON.parse(init.body as string) : {};
    requests.push({ step, body });
    const answer = answers[step](body);
    if (answer === 'network') throw new TypeError('Failed to fetch');
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const steps = () => requests.map((r) => r.step);

/** Runs the clock until `work` settles, so waits between attempts take no time. */
async function settle<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  const done = work.finally(() => { settled = true; });
  done.catch(() => undefined);
  while (!settled) await vi.advanceTimersByTimeAsync(1000);
  return done;
}
/** Runs the clock until `reached`: hashing takes real time. */
async function until(reached: () => boolean): Promise<void> {
  while (!reached()) await vi.advanceTimersByTimeAsync(1);
}
const upload = (options: Parameters<typeof uploadInParts>[1] = {}) =>
  uploadInParts({ startUrl: '/api/upload/multipart/start', target: { driveId: 'd' }, filename: 'film.mp4', mimeType: 'video/mp4', file }, options);

describe('uploadInParts', () => {
  it('sends each slice of the file once, never reading it whole, then waits for the check', async () => {
    let polls = 0;
    answers.status = () => ({ status: 202, body: { status: ++polls < 3 ? 'verifying' : 'done', page: PAGE } });
    const progress: UploadProgress[] = [];
    put = (_url, xhr) => {
      // What the server says was signed, and nothing else.
      expect(xhr.headers).toEqual({ 'x-signed': 'yes' });
      return 200;
    };

    expect((await settle(upload({ onProgress: (p) => progress.push(p) }))).page).toEqual(PAGE);

    expect(slices.sort(([a], [b]) => a - b)).toEqual([0, 1, 2, 3, 4].map((i) => [i * MIN_PART_BYTES, Math.min(SIZE, (i + 1) * MIN_PART_BYTES)]));
    expect(steps()).toEqual(['start', 'parts', 'finish', 'status', 'status', 'status']);
    const digests = [0, 1, 2, 3, 4].map((i) => sha(`job-1bytes ${i * MIN_PART_BYTES}-${Math.min(SIZE, (i + 1) * MIN_PART_BYTES)}`));
    expect(requests[2].body).toEqual({ jobId: 'job-1', proof: sha(digests.join('')) });
    expect(requests[0].body).toEqual({ driveId: 'd', filename: 'film.mp4', mimeType: 'video/mp4', fileSize: SIZE });
    const percents = progress.flatMap((p) => (p.phase === 'uploading' ? [p.percent] : []));
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(percents.at(-1)).toBe(100);
    expect(progress.at(-1)).toEqual({ phase: 'checking' });
  });

  it.each([['the connection drops', 'network'], ['its URL has expired', 403], ['storage has an error', 503]] as const)(
    'sends only the failed part again, with a new URL, when %s',
    async (_name, failure) => {
      let failed = '';
      put = (url) => {
        if (failed || partOf(url) !== 3) return 200;
        failed = url;
        return failure;
      };
      await settle(upload());
      expect(FakeXHR.sent).toHaveLength(6);
      const third = FakeXHR.sent.filter((url) => partOf(url) === 3);
      expect(third).toHaveLength(2);
      expect(third[1]).not.toBe(failed);
    },
  );

  it('tries again when a part sends nothing for a minute', async () => {
    let hung = false;
    put = (url) => {
      if (hung || partOf(url) !== 1) return 200;
      hung = true;
      return 'hang';
    };
    await settle(upload());
    expect(FakeXHR.sent).toHaveLength(6);
  });

  it('survives the web app being away for a while at every step after the start', async () => {
    const away = { parts: 2, finish: 2, status: 2 } as Record<string, number>;
    for (const step of Object.keys(away)) {
      const answer = answers[step];
      answers[step] = (body) => (away[step]-- > 0 ? (away[step] ? 'network' : { status: 502, body: {} }) : answer(body));
    }
    expect((await settle(upload())).status).toBe('done');
    expect(FakeXHR.sent).toHaveLength(5);
  });

  it('sends the parts the server says did not arrive', async () => {
    let finishes = 0;
    answers.finish = () => (++finishes === 1 ? { status: 409, body: { error: 'missing', missingParts: [2, 5] } } : { status: 202, body: {} });
    await settle(upload());
    expect(FakeXHR.sent.slice(5).map(partOf).sort()).toEqual([2, 5]);
    const proofs = requests.filter((r) => r.step === 'finish').map((r) => r.body.proof);
    expect(proofs).toEqual([proofs[0], proofs[0]]);
  });

  it('drops the upload when a part the server missed cannot be sent again', async () => {
    answers.finish = () => {
      put = () => 'network';
      return { status: 409, body: { error: 'missing', missingParts: [2] } };
    };
    await expect(settle(upload())).rejects.toThrow('The connection was lost');
    expect(steps().at(-1)).toBe('cancel');
  });

  it('gives up on a part that never goes through, stops the others and drops the upload', async () => {
    put = (url) => (partOf(url) === 2 ? 'network' : 200);
    await expect(settle(upload())).rejects.toThrow('The connection was lost');
    expect(steps().at(-1)).toBe('cancel');
    expect(steps()).not.toContain('finish');
  });

  it('cancelling stops the parts on their way and drops the upload', async () => {
    put = () => 'hang';
    const controller = new AbortController();
    const work = upload({ signal: controller.signal });
    work.catch(() => undefined);
    await until(() => FakeXHR.sent.length === 4);
    controller.abort();
    await expect(settle(work)).rejects.toBeInstanceOf(UploadCancelledError);
    expect(FakeXHR.sent).toHaveLength(4);
    expect(steps().at(-1)).toBe('cancel');
  });

  it('cancelled while it is being started sends nothing, and drops what was started', async () => {
    const controller = new AbortController();
    answers.start = () => {
      controller.abort();
      return { status: 200, body: { jobId: 'job-1' } };
    };
    await expect(settle(upload({ signal: controller.signal }))).rejects.toBeInstanceOf(UploadCancelledError);
    expect(steps()).toEqual(['start', 'cancel']);
    expect(FakeXHR.sent).toEqual([]);
  });

  it.each(['parts', 'finish', 'status'])('cancelling does not wait for a %s request that hangs', async (step) => {
    const answer = fetchWithAuth.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
    let hanging = false;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.split('?')[0].endsWith(step)) return answer(url, init);
      return new Promise((_, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (init?.signal?.aborted) abort();
        init?.signal?.addEventListener('abort', abort);
        hanging = true;
      });
    });
    const controller = new AbortController();
    const work = upload({ signal: controller.signal });
    work.catch(() => undefined);
    await until(() => hanging);
    controller.abort();
    await expect(settle(work)).rejects.toBeInstanceOf(UploadCancelledError);
    expect(steps().at(-1)).toBe('cancel');
  });

  it('is left to the server when no answer comes to its finish, which may have arrived', async () => {
    answers.finish = () => 'network';
    await expect(settle(upload())).rejects.toThrow('Failed to fetch');
    expect(steps()).not.toContain('cancel');

    answers.finish = () => ({ status: 403, body: { error: 'No permission' } });
    await expect(settle(upload())).rejects.toThrow('No permission');
    expect(steps().at(-1)).toBe('cancel');
  });

  it('reports why the check refused the file, without a cancel', async () => {
    answers.status = () => ({ status: 200, body: { status: 'failed', error: 'This file type is not allowed' } });
    await expect(settle(upload())).rejects.toThrow('This file type is not allowed');
    expect(steps()).not.toContain('cancel');
  });

  it('a refusal to start is reported at once', async () => {
    answers.start = () => ({ status: 413, body: { error: 'Not enough storage' } });
    await expect(settle(upload())).rejects.toThrow('Not enough storage');
    expect(steps()).toEqual(['start']);
  });
});

describe('what uses it', () => {
  it.each([
    ['drive file', (small: File) => uploadFileToS3(small, { driveId: 'd' }), (work: Promise<unknown>) => expect(work).rejects.toBeInstanceOf(UploadCancelledError)],
    ['attachment', (small: File) => uploadAttachment('/api/channels/c1/upload', small), (work: Promise<unknown>) => expect(work).resolves.toMatchObject({ ok: false, cancelled: true })],
  ])('a small %s that is stored already can still be cancelled', async (_what, send, outcome) => {
    const small = Object.assign(new NodeBlob(['hello']), { name: 'a.txt' }) as unknown as File;
    // The person clicks Cancel in the toast before the server answers.
    answers.presign = () => {
      vi.advanceTimersByTime(1000);
      toast.loading.mock.lastCall?.[1].action.onClick();
      return { status: 200, body: { alreadyExists: true, jobId: 'job-1' } };
    };
    await outcome(settle<unknown>(send(small)));
    expect(steps()).toEqual(['presign', 'cancel']);
  });

  it('a large file dropped into a drive goes where it was dropped', async () => {
    expect(await settle(uploadFileToS3(file, { driveId: 'd', parentId: 'folder', position: 'after', afterNodeId: 'x' }))).toEqual(PAGE);
    expect(requests[0].body).toMatchObject({ driveId: 'd', title: 'film.mp4', parentId: 'folder', position: 'after', afterNodeId: 'x' });
  });

  it('a large attachment starts at its own address, and a refusal is worded for the person', async () => {
    expect(await settle(uploadAttachment('/api/channels/c1/upload', file))).toEqual({ ok: true, attachment: { id: 'f' } });
    expect(fetchWithAuth.mock.calls[0][0]).toBe('/api/channels/c1/upload/multipart/start');
    answers.start = () => ({ status: 413, body: { error: 'Exceeds your plan' } });
    expect(await settle(uploadAttachment('/api/channels/c1/upload', file))).toEqual({ ok: false, errorMessage: 'Exceeds your plan' });
  });
});
