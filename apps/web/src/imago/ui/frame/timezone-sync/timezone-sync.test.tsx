// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ put: vi.fn() }));

import { put } from '@/imago/retained/lib/auth/auth-fetch';
import { TimezoneSync } from './timezone-sync';

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe('TimezoneSync (SLP-2.4, Imago shell)', () => {
  beforeEach(() => {
    vi.mocked(put).mockReset();
    vi.mocked(put).mockResolvedValue({});
    window.sessionStorage.clear();
  });
  afterEach(() => cleanup());

  test('reports the browser timezone once per tab', async () => {
    render(<TimezoneSync />);
    await waitFor(() => expect(put).toHaveBeenCalledWith('/api/settings/timezone', { timezone: ZONE, mode: 'sync' }));
    cleanup();
    render(<TimezoneSync />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(put).toHaveBeenCalledTimes(1);
  });

  test('given the report failed, should try again on the next load', async () => {
    vi.mocked(put).mockRejectedValueOnce(new Error('offline'));
    render(<TimezoneSync />);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    cleanup();
    render(<TimezoneSync />);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  });
});
