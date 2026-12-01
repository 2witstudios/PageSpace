import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const { putMock } = vi.hoisted(() => ({ putMock: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ put: putMock }));

import { useAuthStore } from '@/stores/useAuthStore';
import { TimezoneSync } from '../TimezoneSync';

const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe('TimezoneSync (SLP-2.4: save the timezone on authenticated app load)', () => {
  beforeEach(() => {
    putMock.mockReset();
    putMock.mockResolvedValue({});
    window.sessionStorage.clear();
    useAuthStore.setState({ user: null, isLoading: false });
  });

  it('given a confirmed session, should report the browser timezone once', async () => {
    useAuthStore.setState({ user: { id: 'u-1' } as never, isLoading: false });
    const { rerender } = render(<TimezoneSync />);

    await waitFor(() => expect(putMock).toHaveBeenCalledWith('/api/settings/timezone', { timezone: BROWSER_ZONE, mode: 'sync' }));
    rerender(<TimezoneSync />);
    render(<TimezoneSync />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(putMock).toHaveBeenCalledTimes(1);
  });

  it('given no signed-in person, or a session still being confirmed, should not call the server', async () => {
    render(<TimezoneSync />);
    useAuthStore.setState({ user: { id: 'u-2' } as never, isLoading: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(putMock).not.toHaveBeenCalled();
  });

  it('given the report failed, should try again on the next load', async () => {
    putMock.mockRejectedValueOnce(new Error('offline'));
    useAuthStore.setState({ user: { id: 'u-3' } as never, isLoading: false });
    const first = render(<TimezoneSync />);
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<TimezoneSync />);
    await waitFor(() => expect(putMock).toHaveBeenCalledTimes(2));
  });
});
