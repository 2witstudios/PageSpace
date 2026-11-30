import { describe, expect, it } from 'vitest';
import { endLiveSignIns, registerLiveBrowserSignOut } from '../live-browser-sign-out';

describe('endLiveSignIns', () => {
  it('given no browser runtime in this process, should do nothing; given one, should hand it every sign-out', async () => {
    const before = await endLiveSignIns({ allowedOrigins: ['https://shop.example:443'], userId: 'user_1' });
    const seen: unknown[] = [];
    registerLiveBrowserSignOut(async (input) => {
      seen.push(input);
    });
    await endLiveSignIns({ allowedOrigins: ['https://shop.example:443'], userId: null });
    expect({ before, seen }).toEqual({ before: undefined, seen: [{ allowedOrigins: ['https://shop.example:443'], userId: null }] });
  });
});
