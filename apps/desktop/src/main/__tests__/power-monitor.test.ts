import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, () => void>());
const retry = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ powerMonitor: { on: (event: string, handler: () => void) => { handlers.set(event, handler); }, getSystemIdleTime: () => 0 } }));
vi.mock('../local-bridge', () => ({ retryUnreadableBridgeKeys: retry }));
vi.mock('../auth-session', () => ({ preloadAuthSession: vi.fn() }));
vi.mock('../state', () => ({ mainWindow: null, isSuspended: false, suspendTime: null, setIsSuspended: vi.fn(), setSuspendTime: vi.fn(), setCachedSession: vi.fn() }));
vi.mock('../logger', () => ({ logger: { debug: vi.fn(), info: vi.fn() } }));

import { setupPowerMonitor } from '../power-monitor';

describe('power monitor', () => {
  beforeEach(() => {
    handlers.clear();
    retry.mockClear();
    setupPowerMonitor();
  });

  it.each(['resume', 'unlock-screen'])('on %s, tries again at once to connect computers whose key could not be read', (event) => {
    handlers.get(event)?.();
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each(['suspend', 'lock-screen'])('on %s, leaves them alone', (event) => {
    handlers.get(event)?.();
    expect(retry).not.toHaveBeenCalled();
  });
});
