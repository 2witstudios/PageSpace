// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LeaveClassic } from '../LeaveClassic';

const replace = vi.fn();
const at = (pathname: string, search = '', hash = '') => vi.stubGlobal('location', { pathname, search, hash, replace });

afterEach(() => {
  vi.unstubAllGlobals();
  replace.mockClear();
});

describe('LeaveClassic', () => {
  it('loads the Imago screen for the classic address, query and fragment kept', async () => {
    at('/dashboard/d1/page1', '?a=b', '#top');
    render(<LeaveClassic />);
    expect(screen.getByRole('status').textContent).toBe('Opening PageSpace…');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d/d1/files/page1?a=b#top'));
  });

  it('opens home from anywhere else', async () => {
    at('/somewhere');
    render(<LeaveClassic />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/d'));
  });
});
