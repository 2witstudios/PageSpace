// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Socket } from 'socket.io-client';
import { SWRConfig } from 'swr';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, put: vi.fn() }));
const handlers = new Map<string, () => void>();
const socket = { handlers, on: vi.fn((event: string, run: () => void) => { handlers.set(event, run); }), off: vi.fn((event: string) => { handlers.delete(event); }) } as unknown as Socket & { handlers: typeof handlers };

import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { forgetPageOutdated } from '@/lib/ai/shared/page-outdated';
import { isAssistantLocationKey, useAssistantSpendDrive } from '../useAssistantSpendDrive';

const answer = (driveId: string | null) => ({ ok: true, json: async () => ({ driveId }) });
const RESOLVING = { driveId: null, isResolving: true };
const at = (place: ContextRef | null) => {
  const cache = new Map();
  const wrapper = ({ children }: { children: ReactNode }) => <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, shouldRetryOnError: false }}>{children}</SWRConfig>;
  return renderHook(({ place }) => useAssistantSpendDrive(place, socket), { wrapper, initialProps: { place } });
};
/** The next read waits until it is answered. */
const heldRead = () => {
  let settle: (response: unknown) => void = () => {};
  fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
  return (response: unknown) => act(async () => settle(response));
};

beforeEach(() => { fetchWithAuth.mockReset(); socket.handlers.clear(); });
afterEach(() => { vi.clearAllMocks(); act(forgetPageOutdated); });

describe('useAssistantSpendDrive', () => {
  it('should answer the drive the server names for a channel, and nothing before that', async () => {
    fetchWithAuth.mockResolvedValue(answer('d1'));
    const { result } = at({ routeType: 'channel', pageId: 'c1' });
    expect(result.current).toEqual(RESOLVING);
    await waitFor(() => expect(result.current).toEqual({ driveId: 'd1', isResolving: false }));
    const [url] = fetchWithAuth.mock.calls[0];
    expect(url).toBe('/api/ai/global/location?routeType=channel&pageId=c1');
    expect(isAssistantLocationKey(url)).toBe(true);
  });

  it('should not take the client’s word for a drive', async () => {
    fetchWithAuth.mockResolvedValue(answer(null));
    const { result } = at({ routeType: 'drive', driveId: 'switched-off' });
    await waitFor(() => expect(result.current).toEqual({ driveId: null, isResolving: false }));
  });

  it('should offer another try when the read fails, and answer once it succeeds', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 503 });
    const { result } = at({ routeType: 'drive', driveId: 'd1' });
    await waitFor(() => expect(result.current.retry).toBeTypeOf('function'));
    expect(result.current).toMatchObject(RESOLVING);
    fetchWithAuth.mockResolvedValue(answer('d1'));
    act(() => result.current.retry?.());
    await waitFor(() => expect(result.current).toEqual({ driveId: 'd1', isResolving: false }));
  });

  it('should name nothing, and offer no other try, once this page is outdated', async () => {
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 410 });
    const { result } = at({ routeType: 'drive', driveId: 'd1' });
    await waitFor(() => expect(result.current).toEqual({ ...RESOLVING, isOutdated: true }));
    // A place that asks nothing is not held.
    expect(at(null).result.current).toEqual({ driveId: null, isResolving: false });
  });

  it('should name nothing while the assistant’s access, changed in any window, is read again', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer('d1'));
    const { result } = at({ routeType: 'drive', driveId: 'd1' });
    await waitFor(() => expect(result.current.driveId).toBe('d1'));
    const settle = heldRead();
    act(() => socket.handlers.get('spend:preferences')?.());
    await waitFor(() => expect(result.current).toEqual(RESOLVING));
    await settle(answer(null));
    expect(result.current).toEqual({ driveId: null, isResolving: false });
  });

  it('should not fall back to the earlier answer when reading again fails', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer('d1'));
    const { result } = at({ routeType: 'drive', driveId: 'd1' });
    await waitFor(() => expect(result.current.driveId).toBe('d1'));
    fetchWithAuth.mockResolvedValueOnce({ ok: false, status: 503 });
    act(() => socket.handlers.get('spend:preferences')?.());
    await waitFor(() => expect(result.current.retry).toBeTypeOf('function'));
    expect(result.current).toMatchObject(RESOLVING);
  });

  it('should name nothing for a place visited before until it is read again', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer('d1')).mockResolvedValueOnce(answer('d2'));
    const first: ContextRef = { routeType: 'drive', driveId: 'd1' };
    const { result, rerender } = at(first);
    await waitFor(() => expect(result.current.driveId).toBe('d1'));
    rerender({ place: { routeType: 'drive', driveId: 'd2' } });
    expect(result.current).toEqual(RESOLVING);
    await waitFor(() => expect(result.current.driveId).toBe('d2'));
    const settle = heldRead();
    rerender({ place: first });
    await waitFor(() => expect(result.current).toEqual(RESOLVING));
    await settle(answer(null));
    expect(result.current).toEqual({ driveId: null, isResolving: false });
  });

  it.each([[null], [{ routeType: 'other' }], [{ routeType: 'dm', dmConversationId: 'x' }], [{ routeType: 'drive' }]] as const)('should ask nothing for %j', (place) => {
    expect(at(place).result.current).toEqual({ driveId: null, isResolving: false });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
