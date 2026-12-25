import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logging/logger-config', () => ({ loggers: { realtime: { error: vi.fn() } } }));
vi.mock('../../auth/broadcast-auth', () => ({ createSignedBroadcastHeaders: (body: string) => ({ signed: body }) }));

import { loggers } from '../../logging/logger-config';
import { recheckDriveRooms } from '../recheck-client';

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('INTERNAL_REALTIME_URL', 'http://realtime.test');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('recheckDriveRooms', () => {
  it('should send one signed request that names the drive', async () => {
    fetchMock.mockResolvedValue(new Response('{}'));
    await recheckDriveRooms('drive1');
    const body = '{"driveId":"drive1"}';
    expect(fetchMock.mock.calls).toEqual([['http://realtime.test/api/recheck-drive', expect.objectContaining({ method: 'POST', body, headers: { signed: body } })]]);
    expect(loggers.realtime.error).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['refuses', () => fetchMock.mockResolvedValue(new Response('{}', { status: 500 }))],
    ['cannot be reached', () => fetchMock.mockRejectedValue(new Error('down'))],
  ])('should log and not throw when the server %s', async (_name, arrange) => {
    arrange();
    await expect(recheckDriveRooms('drive1')).resolves.toBeUndefined();
    expect(loggers.realtime.error).toHaveBeenCalledTimes(1);
  });

  it('should do nothing without a realtime server', async () => {
    vi.stubEnv('INTERNAL_REALTIME_URL', '');
    await recheckDriveRooms('drive1');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
