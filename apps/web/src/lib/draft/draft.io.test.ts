import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => api);

import { fetchDraft } from './draft.io';

beforeEach(() => vi.clearAllMocks());

describe('fetchDraft', () => {
  it.each([
    ['the draft', { content: 'kept' }, 'kept'],
    ['null when there is none', { content: null }, null],
  ])('answers %s', async (_what, body, expected) => {
    api.fetchWithAuth.mockResolvedValue(Response.json(body));
    expect(await fetchDraft('ai:c1')).toBe(expected);
  });

  it.each([401, 500])('does not take a %i for an account without a draft', async (status) => {
    api.fetchWithAuth.mockResolvedValue(Response.json({ error: 'no' }, { status }));
    expect(await fetchDraft('ai:c1')).toBeUndefined();
  });

  it('does not take a lost connection for one either', async () => {
    api.fetchWithAuth.mockRejectedValue(new TypeError('offline'));
    expect(await fetchDraft('ai:c1')).toBeUndefined();
  });
});
