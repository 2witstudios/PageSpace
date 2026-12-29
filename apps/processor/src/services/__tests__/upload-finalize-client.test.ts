import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestFinalize } from '../upload-finalize-client';

const fetchMock = vi.fn();
const INPUT = { uploadId: 'up1', userId: 'u1', published: true };

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('WEB_APP_INTERNAL_URL', 'http://web.internal:3000');
  vi.stubEnv('SERVICE_API_SECRET', 'secret');
  fetchMock.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('requestFinalize', () => {
  it('asks the web app with the service secret', async () => {
    fetchMock.mockResolvedValue(Response.json({ outcome: 'done', pageId: 'p1' }));
    expect(await requestFinalize(INPUT)).toEqual({ outcome: 'done', pageId: 'p1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('http://web.internal:3000/api/internal/uploads/finalize');
    expect(init.headers).toMatchObject({ 'x-service-secret': 'secret', 'x-service-user-id': 'u1' });
    expect(JSON.parse(init.body)).toEqual({ uploadId: 'up1', published: true });
  });

  it.each([
    ['an error', () => Response.json({ outcome: 'done' }, { status: 503 })],
    ['something else entirely', () => new Response('<html>')],
    ['an unknown outcome', () => Response.json({ outcome: 'maybe' })],
  ])('throws, so the job is retried, on %s', async (_name, answer) => {
    fetchMock.mockResolvedValue(answer());
    await expect(requestFinalize(INPUT)).rejects.toThrow();
  });

  it.each(['WEB_APP_INTERNAL_URL', 'SERVICE_API_SECRET'])('says what is wrong when %s is not set', async (name) => {
    vi.stubEnv(name, '');
    await expect(requestFinalize(INPUT)).rejects.toThrow(name);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
