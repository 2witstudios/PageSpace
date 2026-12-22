// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ post, fetchJSON: vi.fn() }));

import { completeEmailedReauthentication, REAUTH_RETURN_PATH } from '../session-reauthentication';
import { isSafeNextPath, SIGNIN_NEXT_ALLOWED_PREFIXES } from '../url-utils';
import { REAUTHENTICATE_PATH } from '@/lib/imago/dashboard-redirect';

beforeEach(() => {
  vi.clearAllMocks();
  post.mockResolvedValue({});
});

describe('the emailed step-up link (D-OW-45)', () => {
  it('may land on its page: the link’s next= is refused unless it is allow-listed', () => {
    expect(isSafeNextPath({ path: REAUTH_RETURN_PATH, allowedPrefixes: SIGNIN_NEXT_ALLOWED_PREFIXES })).toBe(true);
    expect(REAUTH_RETURN_PATH).toBe(REAUTHENTICATE_PATH);
  });

  it('takes the token out of the address before it spends it on this session', async () => {
    const steps: string[] = [];
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation((_state, _unused, url) => { steps.push(String(url)); });
    post.mockImplementation(async (url: string, body: unknown) => { steps.push(`${url} ${JSON.stringify(body)}`); });
    expect(await completeEmailedReauthentication({ hash: '#step_up_token=grant-1', pathname: REAUTH_RETURN_PATH })).toBe(true);
    expect(steps).toEqual(['/auth/reauthenticate', '/api/auth/reauthenticate {"stepUpToken":"grant-1"}']);
    replaceState.mockRestore();
  });

  it('has nothing to finish without a token', async () => {
    expect(await completeEmailedReauthentication({ hash: '', pathname: REAUTH_RETURN_PATH })).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});
