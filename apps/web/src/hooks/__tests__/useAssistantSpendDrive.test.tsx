// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import { isAssistantLocationKey, useAssistantSpendDrive } from '../useAssistantSpendDrive';

const wrapper = ({ children }: { children: ReactNode }) => <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>;
const at = (place: ContextRef | null) => renderHook(() => useAssistantSpendDrive(place), { wrapper });

afterEach(() => vi.clearAllMocks());

describe('useAssistantSpendDrive', () => {
  it('should answer the drive the server names for a channel, and nothing before that', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ driveId: 'd1' }) });
    const { result } = at({ routeType: 'channel', pageId: 'c1' });
    expect(result.current).toEqual({ driveId: null, isResolving: true });
    await waitFor(() => expect(result.current).toEqual({ driveId: 'd1', isResolving: false }));
    const [url] = fetchWithAuth.mock.calls[0];
    expect(url).toBe('/api/ai/global/location?routeType=channel&pageId=c1');
    expect(isAssistantLocationKey(url)).toBe(true);
  });

  it('should not take the client’s word for a drive', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ driveId: null }) });
    const { result } = at({ routeType: 'drive', driveId: 'switched-off' });
    await waitFor(() => expect(result.current).toEqual({ driveId: null, isResolving: false }));
  });

  it('should keep waiting when the read fails', async () => {
    fetchWithAuth.mockResolvedValue({ ok: false, status: 503 });
    const { result } = at({ routeType: 'drive', driveId: 'd1' });
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(result.current).toEqual({ driveId: null, isResolving: true });
  });

  it.each([[null], [{ routeType: 'other' }], [{ routeType: 'dm', dmConversationId: 'x' }], [{ routeType: 'drive' }]] as const)('should ask nothing for %j', (place) => {
    expect(at(place).result.current).toEqual({ driveId: null, isResolving: false });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
