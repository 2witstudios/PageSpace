import { describe, expect, it } from 'vitest';
import { endLiveSignIns, registerLiveBrowserSignOut } from '../live-browser-sign-out';

describe('endLiveSignIns', () => {
  it('given no browser runtime in this process, should do nothing; given one, should hand it every sign-out', async () => {
    const before = await endLiveSignIns({ loginAccountId: 'acct_login_1', userId: 'user_1' });
    const seen: unknown[] = [];
    registerLiveBrowserSignOut(async (input) => {
      seen.push(input);
    });
    await endLiveSignIns({ loginAccountId: 'acct_login_1', userId: null });
    expect({ before, seen }).toEqual({ before: undefined, seen: [{ loginAccountId: 'acct_login_1', userId: null }] });
  });
});
