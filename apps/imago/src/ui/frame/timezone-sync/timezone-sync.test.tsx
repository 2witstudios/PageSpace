// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

vi.mock('@/retained/lib/auth/auth-fetch', () => ({ put: vi.fn() }));

import { put } from '@/retained/lib/auth/auth-fetch';
import { TimezoneSync } from './timezone-sync';

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe('TimezoneSync (SLP-2.4, Imago shell)', () => {
  beforeEach(() => {
    vi.mocked(put).mockReset();
    vi.mocked(put).mockResolvedValue({});
    window.sessionStorage.clear();
  });
  afterEach(() => cleanup());

  test('reports the browser timezone once per viewer in a tab', async () => {
    render(<TimezoneSync userId="u1" />);
    await waitFor(() => expect(put).toHaveBeenCalledWith('/api/settings/timezone', { timezone: ZONE, mode: 'sync' }));
    cleanup();
    render(<TimezoneSync userId="u1" />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(put).toHaveBeenCalledTimes(1);
  });

  test('reports again for another viewer', async () => {
    render(<TimezoneSync userId="u1" />);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    render(<TimezoneSync userId="u2" />);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
  });
});
