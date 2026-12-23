import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import useSWR, { SWRConfig } from 'swr';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import { useDriveMemberNames } from '../useDriveMemberNames';

const body = {
  members: [
    { userId: 'u1', user: { name: 'Jono Account' }, profile: { displayName: 'Jono' } },
    { userId: 'u2', user: { name: 'Sam Okafor' }, profile: null },
    { userId: 'u3', user: null, profile: null },
  ],
};
const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 60_000, shouldRetryOnError: false }}>{children}</SWRConfig>
);
/** An app whose SWR retries failures, almost at once. */
const retrying = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: true, errorRetryInterval: 1 }}>{children}</SWRConfig>
);

describe('useDriveMemberNames', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
  });

  it('should name members by display name, then account name', async () => {
    fetchWithAuth.mockResolvedValue(Response.json(body));
    const { result } = renderHook(() => useDriveMemberNames('d1'), { wrapper });
    await waitFor(() => expect(result.current).toEqual({ u1: 'Jono', u2: 'Sam Okafor' }));
  });

  it('should leave the full member list to another reader of the same address', async () => {
    fetchWithAuth.mockResolvedValue(Response.json(body));
    const { result } = renderHook(() => {
      const names = useDriveMemberNames('d1');
      const { data } = useSWR<typeof body>('/api/drives/d1/members', async () => body);
      return { names, members: data?.members };
    }, { wrapper });
    await waitFor(() => expect(result.current.names).toEqual({ u1: 'Jono', u2: 'Sam Okafor' }));
    expect(result.current.members).toEqual(body.members);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('should give no names, and ask only once, when the members cannot be read', async () => {
    fetchWithAuth.mockResolvedValue(new Response(null, { status: 403 }));
    const { result } = renderHook(() => {
      const names = useDriveMemberNames('d1');
      return { names, error: useSWR('/api/drives/d1/members', null).error as Error | undefined };
    }, { wrapper: retrying });
    await waitFor(() => expect(result.current.error?.message).toContain('403'));
    expect(result.current.names).toEqual({});
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('should ask again after a server error, so one brief failure does not leave people unnamed', async () => {
    fetchWithAuth.mockResolvedValueOnce(new Response(null, { status: 503 })).mockImplementation(async () => Response.json(body));
    const { result } = renderHook(() => useDriveMemberNames('d1'), { wrapper: retrying });
    await waitFor(() => expect(result.current).toEqual({ u1: 'Jono', u2: 'Sam Okafor' }));
  });
});
