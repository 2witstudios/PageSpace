import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DesktopStorage } from '../desktop-storage';

const clearAuth = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  clearAuth.mockClear();
  vi.stubGlobal('window', { electron: { auth: { clearAuth } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DesktopStorage.clearSession', () => {
  it('passes an expired login on to Desktop, which keeps paired computers connected', async () => {
    await new DesktopStorage().clearSession('expired');
    expect(clearAuth).toHaveBeenCalledWith('expired');
  });

  it('sends no reason otherwise, so a sign-out still disconnects paired computers', async () => {
    await new DesktopStorage().clearSession();
    expect(clearAuth).toHaveBeenCalledTimes(1);
    expect(clearAuth.mock.calls[0][0]).toBeUndefined();
  });
});
