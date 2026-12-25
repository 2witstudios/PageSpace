// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const complete = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/session-reauthentication', () => ({ completeEmailedReauthentication: complete }));

import ReauthenticatePage from '../page';

beforeEach(() => vi.clearAllMocks());

describe('the emailed "confirm it’s you" page (D-OW-45)', () => {
  it('confirms this session once and says so', async () => {
    complete.mockResolvedValue(true);
    render(<ReauthenticatePage />);
    expect(await screen.findByText('Confirmed')).toBeTruthy();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: 'Go to PageSpace' })).toBeTruthy();
  });

  it.each([
    ['there is no grant in the address', () => complete.mockResolvedValue(false)],
    ['the server refuses the grant', () => complete.mockRejectedValue(new Error('expired'))],
  ])('never claims success when %s', async (_, arrange) => {
    arrange();
    render(<ReauthenticatePage />);
    expect(await screen.findByText('That link could not be used here')).toBeTruthy();
    expect(screen.queryByText('Confirmed')).toBeNull();
  });
});
