import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createUserServiceToken = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/services/validated-service-token', () => ({ createUserServiceToken }));

import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { ErasureNotQueuedError, enqueueAccountErasure } from '../enqueue';

const fetchMock = vi.fn();
const enqueue = () => enqueueAccountErasure({ requestId: 'r1', userId: 'u1', caller: credentialActor('u1', null) });
const failed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  createUserServiceToken.mockReset().mockResolvedValue({ token: 't' });
});
afterEach(() => vi.unstubAllGlobals());

describe('enqueueAccountErasure', () => {
  it('returns the job', async () => {
    fetchMock.mockResolvedValue(Response.json({ jobId: 'job-1' }));
    expect(await enqueue()).toBe('job-1');
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])('is sure there is no job when it never connected: %s', async (code) => {
    fetchMock.mockRejectedValue(failed(code));
    await expect(enqueue()).rejects.toBeInstanceOf(ErasureNotQueuedError);
  });

  it('is sure there is no job when the processor refused, or without a token', async () => {
    fetchMock.mockResolvedValue(new Response('no', { status: 401 }));
    await expect(enqueue()).rejects.toBeInstanceOf(ErasureNotQueuedError);
    createUserServiceToken.mockRejectedValue(new Error('no access'));
    await expect(enqueue()).rejects.toBeInstanceOf(ErasureNotQueuedError);
  });

  it.each([
    ['the connection broke', () => fetchMock.mockRejectedValue(failed('ECONNRESET'))],
    ['the processor failed', () => fetchMock.mockResolvedValue(new Response('late', { status: 500 }))],
    ['the answer names no job', () => fetchMock.mockResolvedValue(Response.json({}))],
  ])('is not sure when %s', async (_name, arrange) => {
    arrange();
    const error = await enqueue().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ErasureNotQueuedError);
  });
});
