import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchWithAuth, withDeviceTokenLock } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), withDeviceTokenLock: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/lib/auth/device-token-lock', () => ({ withDeviceTokenLock }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { RevokeAllDevicesDialog } from '../RevokeAllDevicesDialog';

beforeEach(() => localStorage.setItem('deviceToken', 'old'));
afterEach(() => localStorage.clear());

it('asks and stores the new token in its turn at the device token', async () => {
  let takeTurn = () => {};
  const turn = new Promise<void>((resolve) => { takeTurn = resolve; });
  let storedByTheEnd: string | null = null;
  withDeviceTokenLock.mockImplementation(async (_kind: string, work: () => Promise<void>) => {
    await turn;
    await work();
    storedByTheEnd = localStorage.getItem('deviceToken');
  });
  fetchWithAuth.mockResolvedValue(Response.json({ deviceToken: 'new', deviceId: 'dev-1' }));
  const onSuccess = vi.fn();
  render(<RevokeAllDevicesDialog open onOpenChange={vi.fn()} onSuccess={onSuccess} deviceCount={3} />);

  fireEvent.click(screen.getAllByRole('button').find((button) => button.textContent !== 'Cancel')!);
  await waitFor(() => expect(withDeviceTokenLock).toHaveBeenCalledWith('replace', expect.any(Function)));
  expect(fetchWithAuth).not.toHaveBeenCalled();

  takeTurn();
  await waitFor(() => expect(onSuccess).toHaveBeenCalled());
  expect(storedByTheEnd).toBe('new');
});
