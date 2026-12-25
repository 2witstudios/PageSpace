import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const publishingDrives = vi.hoisted(() => vi.fn());
vi.mock('../../repositories/still-published', () => ({ publishingDrives }));

import { DRIVE_SITE_REMOVAL_PATH, removeDriveSitesViaWeb } from '../drive-site-removal-client';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('WEB_APP_INTERNAL_URL', 'http://web:3000');
  vi.stubEnv('SERVICE_API_SECRET', 'test-secret');
  publishingDrives.mockResolvedValue(['d1']);
  fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('removeDriveSitesViaWeb', () => {
  it('asks the web app, as the acting user', async () => {
    await removeDriveSitesViaWeb('d1', 'u1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://web:3000${DRIVE_SITE_REMOVAL_PATH}`);
    expect(init).toMatchObject({ method: 'POST', body: '{"driveId":"d1"}', headers: { 'x-service-secret': 'test-secret', 'x-service-user-id': 'u1' } });
  });

  it('needs no setup for a drive with nothing published', async () => {
    publishingDrives.mockResolvedValue([]);
    vi.stubEnv('WEB_APP_INTERNAL_URL', undefined);
    vi.stubEnv('NEXT_PUBLIC_WEB_APP_URL', undefined);
    await removeDriveSitesViaWeb('d1', 'u1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when the files may still be there', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 502 }));
    await expect(removeDriveSitesViaWeb('d1', 'u1')).rejects.toThrow('502');

    fetchMock.mockRejectedValueOnce(new Error('unreachable'));
    await expect(removeDriveSitesViaWeb('d1', 'u1')).rejects.toThrow('unreachable');

    vi.stubEnv('SERVICE_API_SECRET', '');
    await expect(removeDriveSitesViaWeb('d1', 'u1')).rejects.toThrow('not set');
  });
});
