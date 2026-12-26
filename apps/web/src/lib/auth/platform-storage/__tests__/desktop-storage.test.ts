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

describe('DesktopStorage.signingOut', () => {
  it('tells Desktop that the owner is signing out', async () => {
    const signingOut = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { electron: { auth: { clearAuth, signingOut } } });
    await new DesktopStorage().signingOut();
    expect(signingOut).toHaveBeenCalledOnce();
    expect(clearAuth).not.toHaveBeenCalled();
  });

  it('does nothing on an earlier Desktop version, which cannot be told', async () => {
    await expect(new DesktopStorage().signingOut()).resolves.toBeUndefined();
  });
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
