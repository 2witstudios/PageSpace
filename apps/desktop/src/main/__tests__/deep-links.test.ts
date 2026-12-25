import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type DidFinishLoadCb = () => void;

const mocks = vi.hoisted(() => {
  const webContents = {
    send: vi.fn(),
    isLoading: vi.fn(() => false),
    once: vi.fn(),
  };
  const mainWindow = {
    webContents,
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    loadURL: vi.fn(),
  };
  const state: { current: typeof mainWindow | null } = { current: mainWindow };
  const createWindow = vi.fn(() => {
    state.current = mainWindow;
  });
  return { webContents, mainWindow, state, createWindow };
});

vi.mock('electron', () => ({
  app: {
    setAsDefaultProtocolClient: vi.fn(),
  },
  session: {
    defaultSession: {
      cookies: {
        set: vi.fn(async () => undefined),
      },
    },
  },
}));

vi.mock('../state', () => ({
  get mainWindow() {
    return mocks.state.current;
  },
  setCachedSession: vi.fn(),
}));

vi.mock('../window', () => ({
  createWindow: mocks.createWindow,
}));

vi.mock('../auth-storage', () => ({
  saveAuthSession: vi.fn(async () => undefined),
}));

vi.mock('../app-url', () => ({
  getAppOrigin: vi.fn(() => 'https://pagespace.ai'),
  getStartUrl: vi.fn(() => 'https://pagespace.ai/dashboard'),
}));

vi.mock('../../shared/current-app-identity', () => ({
  APP_IDENTITY: {
    variant: 'pagespace',
    protocolScheme: 'pagespace',
    deepLinkScheme: 'pagespace:',
    deepLinkPrefix: 'pagespace://',
    startPath: '/dashboard',
  },
}));

vi.mock('../logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { handleDeepLink } from '../deep-links';
import {
  beginAuthExchangeFlow,
  beginBoundExchangeFlow,
  clearAuthExchangeState,
} from '../auth-exchange-state';

describe('handleDeepLink dispatcher', () => {
  beforeEach(() => {
    mocks.webContents.send.mockReset();
    mocks.webContents.isLoading.mockReset().mockReturnValue(false);
    mocks.webContents.once.mockReset();
    mocks.mainWindow.focus.mockReset();
    mocks.mainWindow.show.mockReset();
    mocks.mainWindow.restore.mockReset();
    mocks.mainWindow.isMinimized.mockReset().mockReturnValue(false);
    mocks.mainWindow.loadURL.mockReset();
    mocks.createWindow.mockReset().mockImplementation(() => {
      mocks.state.current = mocks.mainWindow;
    });
    mocks.state.current = mocks.mainWindow;
    clearAuthExchangeState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('given pagespace://passkey-registered', () => {
    it('should focus the main window and broadcast passkey:registered without any HTTP call', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      await handleDeepLink('pagespace://passkey-registered');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.mainWindow.focus).toHaveBeenCalledTimes(1);
      expect(mocks.webContents.send).toHaveBeenCalledWith('passkey:registered');
    });

    it('when main window is minimized, should restore it before focusing', async () => {
      vi.stubGlobal('fetch', vi.fn());
      mocks.mainWindow.isMinimized.mockReturnValue(true);

      await handleDeepLink('pagespace://passkey-registered');

      expect(mocks.mainWindow.restore).toHaveBeenCalled();
      expect(mocks.mainWindow.focus).toHaveBeenCalled();
    });

    it('when no main window exists (macOS all-windows-closed), should create one and defer the IPC until did-finish-load', async () => {
      vi.stubGlobal('fetch', vi.fn());
      mocks.state.current = null;
      mocks.webContents.isLoading.mockReturnValue(true);

      await handleDeepLink('pagespace://passkey-registered');

      expect(mocks.createWindow).toHaveBeenCalledTimes(1);
      expect(mocks.webContents.send).not.toHaveBeenCalledWith('passkey:registered');
      expect(mocks.webContents.once).toHaveBeenCalledWith(
        'did-finish-load',
        expect.any(Function),
      );

      const onceCall = mocks.webContents.once.mock.calls[0];
      const deferred = onceCall[1] as DidFinishLoadCb;
      deferred();

      expect(mocks.webContents.send).toHaveBeenCalledWith('passkey:registered');
    });
  });

  describe('given pagespace://auth-exchange (regression)', () => {
    it('should still POST to /api/auth/desktop/exchange when a desktop flow is in progress', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          sessionToken: 'sess_abc',
          csrfToken: 'csrf_abc',
          deviceToken: 'dev_abc',
        }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      // A desktop-initiated login is in progress (e.g. via auth:open-external).
      beginAuthExchangeFlow();
      await handleDeepLink('pagespace://auth-exchange?code=code123&provider=google');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/desktop/exchange'),
        expect.objectContaining({ method: 'POST' }),
      );

      expect(mocks.webContents.send).not.toHaveBeenCalledWith('passkey:registered');
    });
  });

  describe('given pagespace://auth-exchange with no flow in progress (L9 CSRF guard)', () => {
    it('rejects the unsolicited exchange without making any token request', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      // No beginAuthExchangeFlow() — simulates a drive-by deep link.
      await handleDeepLink('pagespace://auth-exchange?code=attacker-code&provider=google');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: expect.stringContaining('blocked') }),
      );
    });

    it('rejects an exchange whose state does not match the in-progress flow', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      beginAuthExchangeFlow(); // stored state is random; attacker guesses wrong
      await handleDeepLink(
        'pagespace://auth-exchange?code=c&provider=google&state=not-the-real-state',
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: expect.stringContaining('blocked') }),
      );
    });

    it('consumes the flow so a replayed deep link is rejected', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          sessionToken: 'sess_abc',
          csrfToken: 'csrf_abc',
          deviceToken: 'dev_abc',
        }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      beginAuthExchangeFlow();
      await handleDeepLink('pagespace://auth-exchange?code=code123&provider=google');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Replay: the flow was single-use, so the second attempt is rejected.
      fetchSpy.mockClear();
      await handleDeepLink('pagespace://auth-exchange?code=code123&provider=google');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('given a bound OAuth flow (the return must carry its state)', () => {
    it('accepts and exchanges a return carrying the matching state', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({ sessionToken: 'sess', csrfToken: 'csrf', deviceToken: 'dev' }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      const state = beginBoundExchangeFlow();
      await handleDeepLink(
        `pagespace://auth-exchange?code=code123&provider=google&state=${state}`,
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/desktop/exchange'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('rejects a return that omits the state, with a start-again message', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      beginBoundExchangeFlow();
      await handleDeepLink('pagespace://auth-exchange?code=code123&provider=google');

      expect(fetchSpy).not.toHaveBeenCalled();
      // A state-required flow with no state back reads as the person's own
      // superseded sign-in, so the message asks them to start again rather than
      // implying the request was hostile.
      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: expect.stringContaining('start sign-in again') }),
      );
    });

    // One in-progress slot, last-started-wins: a magic-link flow (unbound) begun
    // first, then a bound OAuth flow, leaves only the bound flow pending. The
    // emailed magic link then returns with no state and is refused — deliberately
    // — with the start-again message.
    it('a bound flow started after an unbound one supersedes it (last-started-wins)', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      beginAuthExchangeFlow(); // magic-link flow (unbound)
      beginBoundExchangeFlow(); // Google clicked after; overwrites the single slot

      // The emailed magic link returns from the browser with no state.
      await handleDeepLink('pagespace://auth-exchange?code=magic-code&provider=magic-link');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: expect.stringContaining('start sign-in again') }),
      );
    });

    it('an unbound flow started after a bound one accepts a stateless return (last-started-wins)', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({ sessionToken: 'sess', csrfToken: 'csrf', deviceToken: 'dev' }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      beginBoundExchangeFlow(); // Google (bound)
      beginAuthExchangeFlow(); // magic link started after; overwrites with an unbound flow

      await handleDeepLink('pagespace://auth-exchange?code=magic-code&provider=magic-link');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects a replay of the matching state (single-use)', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({ sessionToken: 'sess', csrfToken: 'csrf', deviceToken: 'dev' }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      const state = beginBoundExchangeFlow();
      await handleDeepLink(
        `pagespace://auth-exchange?code=code123&provider=google&state=${state}`,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Replay the SAME matching state: the flow was consumed on acceptance.
      fetchSpy.mockClear();
      await handleDeepLink(
        `pagespace://auth-exchange?code=code123&provider=google&state=${state}`,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: expect.stringContaining('blocked') }),
      );
    });
  });

  describe('given pagespace://auth-error', () => {
    it('forwards the error to the renderer', async () => {
      vi.stubGlobal('fetch', vi.fn());

      await handleDeepLink('pagespace://auth-error?error=access_denied');

      expect(mocks.webContents.send).toHaveBeenCalledWith(
        'auth-error',
        expect.objectContaining({ error: 'access_denied' }),
      );
    });

    it('leaves an in-progress sign-in unchanged', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({ sessionToken: 'sess', csrfToken: 'csrf', deviceToken: 'dev' }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      // A bound sign-in is in progress when an auth-error return arrives.
      const state = beginBoundExchangeFlow();
      await handleDeepLink('pagespace://auth-error?error=access_denied');

      // The genuine return still completes: the flow was left pending.
      await handleDeepLink(
        `pagespace://auth-exchange?code=code123&provider=google&state=${state}`,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/desktop/exchange'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  describe('given an unknown pagespace:// URL', () => {
    it('should fall through to the generic deep-link IPC channel and not crash', async () => {
      vi.stubGlobal('fetch', vi.fn());

      await handleDeepLink('pagespace://foo-bar');

      expect(mocks.webContents.send).toHaveBeenCalledWith('deep-link', 'pagespace://foo-bar');
      expect(mocks.webContents.send).not.toHaveBeenCalledWith('passkey:registered');
    });
  });
});
