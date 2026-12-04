/**
 * socketStore Tests
 * Tests for Socket.IO connection management, token handling, and reconnection logic
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockSocket, createMockElectron, createWindowEventMock } from '../../test/socket-mocks';

// Mock socket.io-client before importing the store
const mockSocket = createMockSocket();
vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}));

// Mock auth-fetch module for unified refresh mechanism
const mockRefreshAuthSession = vi.fn();
const mockClearSessionCache = vi.fn();
vi.mock('@/lib/auth/auth-fetch', () => ({
  refreshAuthSession: (...args: unknown[]) => mockRefreshAuthSession(...args),
  clearSessionCache: () => mockClearSessionCache(),
}));

// Import after mocks are set up
import { useSocketStore } from '../useSocketStore';
import { io } from 'socket.io-client';

describe('useSocketStore', () => {
  const windowEventMock = createWindowEventMock();
  const originalWindow = { ...global.window };
  const originalFetch = global.fetch;

  // Helper to create mock fetch response for socket token
  const mockSocketTokenFetch = (token: string | null) => {
    return vi.fn().mockImplementation((url: string) => {
      if (url === '/api/auth/socket-token') {
        if (token) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ token, expiresAt: new Date(Date.now() + 300000).toISOString() }),
          });
        }
        return Promise.resolve({ ok: false, status: 401 });
      }
      // Default response for other endpoints (e.g., /api/auth/device/refresh)
      return Promise.resolve({ ok: true });
    });
  };

  beforeEach(() => {
    // Reset the store state
    useSocketStore.setState({
      socket: null,
      connectionStatus: 'disconnected',
      isInitialized: false,
    });

    // Reset all mocks
    vi.clearAllMocks();
    mockSocket.connected = false;
    mockSocket.auth = {};
    mockSocket.io.opts.reconnection = true;
    mockSocket._handlers.clear();

    // Reset auth-fetch mocks with default success behavior
    mockRefreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });
    mockClearSessionCache.mockClear();

    // Mock window event listeners
    Object.defineProperty(global, 'window', {
      value: {
        ...originalWindow,
        addEventListener: windowEventMock.addEventListener,
        removeEventListener: windowEventMock.removeEventListener,
        dispatchEvent: windowEventMock.dispatchEvent,
        electron: undefined,
      },
      writable: true,
    });

    // Mock fetch - default to returning a valid socket token
    global.fetch = mockSocketTokenFetch('ps_sock_test-token-123');
  });

  afterEach(() => {
    Object.defineProperty(global, 'window', {
      value: originalWindow,
      writable: true,
    });
    global.fetch = originalFetch;
  });

  describe('initial state', () => {
    it('given store is created, should have null socket', () => {
      const { socket } = useSocketStore.getState();
      expect(socket).toBeNull();
    });

    it('given store is created, should have disconnected status', () => {
      const { connectionStatus } = useSocketStore.getState();
      expect(connectionStatus).toBe('disconnected');
    });

    it('given store is created, should not be initialized', () => {
      const { isInitialized } = useSocketStore.getState();
      expect(isInitialized).toBe(false);
    });
  });

  describe('web token retrieval', () => {
    it('given web environment with valid session, should fetch socket token from endpoint', async () => {
      const mockToken = 'ps_sock_web-test-token';
      global.fetch = mockSocketTokenFetch(mockToken);

      const { connect } = useSocketStore.getState();
      await connect();

      expect(global.fetch).toHaveBeenCalledWith('/api/auth/socket-token', { credentials: 'include' });
      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        auth: { token: mockToken },
      });
    });

    it('given web environment without valid session, should pass undefined token', async () => {
      global.fetch = mockSocketTokenFetch(null);

      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        auth: { token: undefined },
      });
    });
  });

  describe('desktop token retrieval', () => {
    it('waits for desktop auth instead of opening a transport without a credential', async () => {
      Object.defineProperty(window, 'electron', { value: createMockElectron() });

      await useSocketStore.getState().connect();
      expect(io).not.toHaveBeenCalled();
      expect(useSocketStore.getState().connectionStatus).toBe('disconnected');
    });

    it('retries a rejected desktop handshake once with a newer credential without refreshing login', async () => {
      vi.useFakeTimers();
      try {
        const electron = createMockElectron();
        Object.defineProperty(window, 'electron', { value: electron });
        electron.auth.getSessionToken.mockResolvedValue('initial-fixture');
        await useSocketStore.getState().connect();

        electron.auth.getSessionToken.mockResolvedValue('newer-fixture');
        const rejection = new Error('Authentication error: Invalid token');
        mockSocket._trigger('connect_error', rejection);
        await vi.advanceTimersByTimeAsync(2100);
        mockSocket._trigger('connect_error', rejection);
        await vi.advanceTimersByTimeAsync(2100);

        expect(mockRefreshAuthSession).not.toHaveBeenCalled();
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        expect(electron.auth.getSessionToken).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('retries a transient realtime server failure once with the same desktop session', async () => {
      vi.useFakeTimers();
      try {
        const electron = createMockElectron();
        Object.defineProperty(window, 'electron', { value: electron });
        electron.auth.getSessionToken.mockResolvedValue('fixture');
        await useSocketStore.getState().connect();

        const failure = new Error('Authentication error: Server failed.');
        mockSocket._trigger('connect_error', failure);
        await vi.advanceTimersByTimeAsync(2100);
        mockSocket._trigger('connect_error', failure);
        await vi.advanceTimersByTimeAsync(2100);

        expect(mockSocket.connect).toHaveBeenCalledOnce();
        expect(mockRefreshAuthSession).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('discards a desktop retry whose token arrives while a replacement is connecting', async () => {
      vi.useFakeTimers();
      try {
        const electron = createMockElectron();
        Object.defineProperty(window, 'electron', { value: electron });
        const retryToken = Promise.withResolvers<string>();
        const replacementToken = Promise.withResolvers<string>();
        electron.auth.getSessionToken.mockResolvedValueOnce('initial-fixture')
          .mockReturnValueOnce(retryToken.promise).mockReturnValueOnce(replacementToken.promise);
        const { connect } = useSocketStore.getState();
        await connect();

        mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));
        await vi.advanceTimersByTimeAsync(2100);
        const replacement = connect(true);
        retryToken.resolve('newer-fixture');
        await Promise.resolve();
        replacementToken.resolve('replacement-fixture');
        await replacement;

        expect(mockSocket.connect).not.toHaveBeenCalled();
        expect(io).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('given Electron environment with stored session token, should retrieve token from secure storage', async () => {
      const mockToken = 'desktop-test-token';
      const mockElectron = createMockElectron();
      mockElectron.auth.getSessionToken.mockResolvedValue(mockToken);

      Object.defineProperty(global, 'window', {
        value: {
          ...global.window,
          electron: mockElectron,
          addEventListener: windowEventMock.addEventListener,
          removeEventListener: windowEventMock.removeEventListener,
        },
        writable: true,
      });

      const { connect } = useSocketStore.getState();
      await connect();

      expect(mockElectron.auth.getSessionToken).toHaveBeenCalled();
      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        auth: { token: mockToken },
      });
    });
  });

  describe('socket URL resolution', () => {
    it('given NEXT_PUBLIC_REALTIME_URL is undefined, should pass undefined as first arg to io()', async () => {
      delete process.env.NEXT_PUBLIC_REALTIME_URL;

      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[0]).toBeUndefined();
    });

    it('given NEXT_PUBLIC_REALTIME_URL is set, should pass that URL as first arg to io()', async () => {
      process.env.NEXT_PUBLIC_REALTIME_URL = 'https://rt.example.com';

      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[0]).toBe('https://rt.example.com');
    });

    it('given NEXT_PUBLIC_REALTIME_URL is empty string, should pass undefined as first arg to io()', async () => {
      process.env.NEXT_PUBLIC_REALTIME_URL = '';

      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[0]).toBeUndefined();
    });
  });

  describe('connection creation', () => {
    it('given valid token available, should create Socket.IO client with auth.token', async () => {
      const mockToken = 'ps_sock_test-token';
      global.fetch = mockSocketTokenFetch(mockToken);

      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        auth: { token: mockToken },
      });
    });

    it('given socket is created, should include withCredentials option', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        withCredentials: true,
      });
    });

    it('given socket is created, should include reconnection settings', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      const callArgs = vi.mocked(io).mock.calls[0];
      expect(callArgs[1]).toMatchObject({
        reconnection: true,
        reconnectionAttempts: 15,
        reconnectionDelay: 2000,
        reconnectionDelayMax: 30000,
      });
    });
  });

  describe('connection events', () => {
    it('given socket connects successfully, should set status to connected', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      // Trigger the connect event
      mockSocket._trigger('connect');

      const { connectionStatus } = useSocketStore.getState();
      expect(connectionStatus).toBe('connected');
    });

    it('given socket disconnects, should set status to disconnected', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket._trigger('connect');
      mockSocket._trigger('disconnect', 'io client disconnect');

      const { connectionStatus } = useSocketStore.getState();
      expect(connectionStatus).toBe('disconnected');
    });
  });

  describe('auth error handling', () => {
    it('given Authentication error in connect_error, should pause reconnection', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));

      expect(mockSocket.io.opts.reconnection).toBe(false);
    });

    it('given Authentication error on web, should first try fetching a fresh socket token', async () => {
      vi.useFakeTimers();

      const { connect } = useSocketStore.getState();
      await connect();

      // Clear initial fetch mock calls from connect()
      vi.mocked(global.fetch).mockClear();

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));

      // Fast-forward past the 2 second delay
      await vi.advanceTimersByTimeAsync(2100);

      // Web path should try getSocketToken() first (session cookie may still be valid)
      expect(global.fetch).toHaveBeenCalledWith('/api/auth/socket-token', { credentials: 'include' });
      // Since fetch returns a valid token, refreshAuthSession should NOT be called
      expect(mockRefreshAuthSession).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('given socket token fetch fails after auth error, should fall back to refreshAuthSession', async () => {
      vi.useFakeTimers();

      const { connect } = useSocketStore.getState();
      await connect();

      // Make socket-token fetch fail after auth error so it falls through
      global.fetch = mockSocketTokenFetch(null);

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));

      await vi.advanceTimersByTimeAsync(2100);

      // Should fall back to unified refreshAuthSession
      expect(mockRefreshAuthSession).toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('token refresh success', () => {
    it('given refreshAuthSession returns success, should update socket.auth with new token', async () => {
      vi.useFakeTimers();

      const newToken = 'ps_sock_refreshed-token';
      // Mock refreshAuthSession to return success
      mockRefreshAuthSession.mockResolvedValue({ success: true, shouldLogout: false });

      // Mock fetch: first call succeeds (initial connect), second fails (trigger fallback to refresh),
      // third succeeds (post-refresh token fetch)
      let callCount = 0;
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url === '/api/auth/socket-token') {
          callCount++;
          if (callCount === 1) {
            // Initial connect succeeds
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ token: 'ps_sock_initial-token', expiresAt: new Date(Date.now() + 300000).toISOString() }),
            });
          }
          if (callCount === 2) {
            // First retry after auth error fails — triggers fallback to refreshAuthSession
            return Promise.resolve({ ok: false, status: 401 });
          }
          // After refresh, return new token
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ token: newToken, expiresAt: new Date(Date.now() + 300000).toISOString() }),
          });
        }
        return Promise.resolve({ ok: true });
      });

      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));

      await vi.advanceTimersByTimeAsync(2100);

      // Verify unified refresh was called (because socket-token fetch failed)
      expect(mockRefreshAuthSession).toHaveBeenCalled();
      // Verify session cache was cleared
      expect(mockClearSessionCache).toHaveBeenCalled();
      // Verify socket gets new token and reconnects
      expect(mockSocket.auth).toEqual({ token: newToken });
      expect(mockSocket.connect).toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  it('retries web token retrieval once when the endpoint is unavailable after a refresh', async () => {
    vi.useFakeTimers();
    try {
      await useSocketStore.getState().connect();
      global.fetch = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ token: 'socket-fixture' }));

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));
      await vi.advanceTimersByTimeAsync(4100);

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));
      await vi.advanceTimersByTimeAsync(4100);

      expect(global.fetch).toHaveBeenCalledTimes(3);
      expect(mockRefreshAuthSession.mock.calls).toEqual([[{ allowSignOut: false }]]);
      expect(mockSocket.connect).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('token refresh failure', () => {
    it('given refreshAuthSession returns failure, should set status to error', async () => {
      vi.useFakeTimers();

      // Mock refreshAuthSession to return failure (but not requiring logout)
      mockRefreshAuthSession.mockResolvedValue({ success: false, shouldLogout: false });

      const { connect } = useSocketStore.getState();
      await connect();

      // Make socket-token fetch fail so it falls through to refreshAuthSession
      global.fetch = mockSocketTokenFetch(null);

      mockSocket._trigger('connect_error', new Error('Authentication error: Invalid token'));

      await vi.advanceTimersByTimeAsync(2100);

      // Verify unified refresh was attempted (after socket-token fetch failed)
      expect(mockRefreshAuthSession).toHaveBeenCalled();
      // Verify connection status is set to error
      const { connectionStatus } = useSocketStore.getState();
      expect(connectionStatus).toBe('error');

      vi.useRealTimers();
    });
  });

  describe('auth:refreshed handling', () => {
    it('given socket connected when auth:refreshed fires, should leave the live connection alone', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket.connected = true;
      mockSocket._trigger('connect');

      const disconnectsBefore = mockSocket.disconnect.mock.calls.length;
      vi.mocked(io).mockClear();

      const event = new Event('auth:refreshed');
      windowEventMock.dispatchEvent(event);

      // Token refresh on a healthy socket would cascade into chat refetches
      // (GlobalChatContext, agent multiplayer) and snap message lists to the
      // bottom mid-read. The token is consumed at handshake only, so a connected
      // socket stays authenticated — no reconnect needed.
      expect(mockSocket.disconnect.mock.calls.length).toBe(disconnectsBefore);
      expect(io).not.toHaveBeenCalled();
    });

    it('given socket disconnected when auth:refreshed fires, should reconnect with the fresh token', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket.connected = false;
      const disconnectsBefore = mockSocket.disconnect.mock.calls.length;

      const event = new Event('auth:refreshed');
      windowEventMock.dispatchEvent(event);

      // Stalled socket: fresh token unblocks the next handshake. connect(true)
      // synchronously calls disconnect on the existing socket before kicking
      // off the async re-handshake.
      expect(mockSocket.disconnect.mock.calls.length).toBe(disconnectsBefore + 1);
    });
  });

  describe('disconnect cleanup', () => {
    it('given disconnect() called, should remove auth:refreshed listener', async () => {
      const { connect, disconnect } = useSocketStore.getState();
      await connect();

      expect(windowEventMock.hasListener('auth:refreshed')).toBe(true);

      disconnect();

      // Called twice: once during connect() (dedupe cleanup) and once during disconnect()
      expect(windowEventMock.removeEventListener).toHaveBeenCalledTimes(2);
      expect(windowEventMock.removeEventListener).toHaveBeenCalledWith(
        'auth:refreshed',
        expect.any(Function),
      );
    });

    it('given disconnect() called, should set socket to null', async () => {
      const { connect, disconnect } = useSocketStore.getState();
      await connect();

      disconnect();

      const { socket } = useSocketStore.getState();
      expect(socket).toBeNull();
    });

    it('given disconnect() called, should set status to disconnected', async () => {
      const { connect, disconnect } = useSocketStore.getState();
      await connect();

      disconnect();

      const { connectionStatus } = useSocketStore.getState();
      expect(connectionStatus).toBe('disconnected');
    });
  });

  describe('force reconnect', () => {
    it('given connect(true) called while connected, should disconnect first', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket.connected = true;

      // Force reconnect
      await connect(true);

      expect(mockSocket.disconnect).toHaveBeenCalled();
    });

    it('given connect(true) called, should create new socket', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      vi.mocked(io).mockClear();

      // Force reconnect
      await connect(true);

      expect(io).toHaveBeenCalled();
    });
  });

  describe('skip reconnect when already connected', () => {
    it('given already connected and not forcing, should return without creating new socket', async () => {
      const { connect } = useSocketStore.getState();
      await connect();

      mockSocket.connected = true;
      vi.mocked(io).mockClear();

      // Try to connect again without force
      await connect(false);

      expect(io).not.toHaveBeenCalled();
    });
  });

  /**
   * REGRESSION GATE — the mount storm.
   *
   * `connect()` awaits a token fetch before it can write the Socket into the store, and about
   * thirty call sites reach this store through `useSocket()`. A dozen-plus of them mount in
   * the same React commit, so they all called `connect()` in the same tick, all read
   * `socket === null`, and all called `io()`. One landed in the store; the rest became live
   * orphans holding long-poll connections on the app's own origin until the browser's
   * six-per-origin budget was gone — at which point live delivery and ordinary `fetch` both
   * stopped. Measured on the production-accurate e2e topology: NINE `io()` calls per pane
   * open, eight of them inside the same millisecond, of which only two ever connected.
   *
   * These tests fail if a stable identity can ever mint more than one socket again.
   */
  describe('single-flight connect (the mount storm)', () => {
    beforeEach(() => {
      // Clears any in-flight guard left by an earlier test so each case starts cold.
      useSocketStore.getState().disconnect();
      vi.mocked(io).mockClear();
    });

    it('given many connect() calls in one tick, should create exactly one socket', async () => {
      const { connect } = useSocketStore.getState();

      // Twenty hooks mounting in one React commit. None of them awaits the others — that is
      // the whole point, and is exactly how the real call sites behave.
      await Promise.all(Array.from({ length: 20 }, () => connect()));

      expect(io).toHaveBeenCalledTimes(1);
    });

    it('given many connect() calls in one tick, should fetch exactly one socket token', async () => {
      const { connect } = useSocketStore.getState();

      await Promise.all(Array.from({ length: 20 }, () => connect()));

      const tokenCalls = vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) => url === '/api/auth/socket-token');
      expect(tokenCalls).toHaveLength(1);
    });

    it('given a second connect() while the first is still fetching its token, should not mint a rival socket', async () => {
      let releaseToken: () => void = () => {};
      const tokenGate = new Promise<void>((resolve) => {
        releaseToken = resolve;
      });
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/auth/socket-token') {
          await tokenGate;
          return { ok: true, json: async () => ({ token: 'ps_sock_gated' }) };
        }
        return { ok: true };
      });

      const { connect } = useSocketStore.getState();
      const first = connect();
      // The store still holds `socket: null` here — the ONLY thing that can stop this
      // caller minting a second socket is the in-flight gate.
      const second = connect();

      expect(io).not.toHaveBeenCalled();
      releaseToken();
      await Promise.all([first, second]);

      expect(io).toHaveBeenCalledTimes(1);
    });

    it('given disconnect() lands while a connect is mid-token-fetch, should not resurrect a socket', async () => {
      let releaseToken: () => void = () => {};
      const tokenGate = new Promise<void>((resolve) => {
        releaseToken = resolve;
      });
      global.fetch = vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/auth/socket-token') {
          await tokenGate;
          return { ok: true, json: async () => ({ token: 'ps_sock_gated' }) };
        }
        return { ok: true };
      });

      const { connect, disconnect } = useSocketStore.getState();
      const attempt = connect();

      // The user logs out before the token comes back.
      disconnect();

      releaseToken();
      await attempt;

      // The superseded attempt must stand down: no socket in the store, and — the part that
      // actually leaks — no live Socket created outside it either.
      expect(io).not.toHaveBeenCalled();
      expect(useSocketStore.getState().socket).toBeNull();
    });
  });
});
