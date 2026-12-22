// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const {
  mockAddListener,
  mockRegister,
  mockCheckPermissions,
  mockRequestPermissions,
  mockPost,
  mockDel,
} = vi.hoisted(() => ({
  mockAddListener: vi.fn(),
  mockRegister: vi.fn(),
  mockCheckPermissions: vi.fn(),
  mockRequestPermissions: vi.fn(),
  mockPost: vi.fn(),
  mockDel: vi.fn(),
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: mockAddListener,
    register: mockRegister,
    checkPermissions: mockCheckPermissions,
    requestPermissions: mockRequestPermissions,
  },
}));

vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ post: mockPost, del: mockDel }));

vi.mock('@/imago/retained/lib/analytics', () => ({
  getOrCreateDeviceId: () => 'device-abc',
  getDeviceName: () => 'Pixel 8',
}));

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ isAuthenticated: true, user: { id: 'user-1' } }),
}));

type MockCapacitorState = {
  isNative: boolean;
  platform: 'ios' | 'android' | 'web';
  isIOS: boolean;
  isAndroid: boolean;
  isIPad: boolean;
  capabilities: { secureStore: boolean; nativeAuth: boolean; push: boolean; badge: boolean };
  isReady: boolean;
};

const ANDROID_STATE: MockCapacitorState = {
  isNative: true,
  platform: 'android',
  isIOS: false,
  isAndroid: true,
  isIPad: false,
  capabilities: { secureStore: true, nativeAuth: true, push: true, badge: true },
  isReady: true,
};

const WEB_STATE: MockCapacitorState = {
  isNative: false,
  platform: 'web',
  isIOS: false,
  isAndroid: false,
  isIPad: false,
  capabilities: { secureStore: false, nativeAuth: false, push: false, badge: false },
  isReady: true,
};

let mockCapacitorState: MockCapacitorState = ANDROID_STATE;

vi.mock('@/imago/retained/hooks/useCapacitor', () => ({
  useCapacitor: () => mockCapacitorState,
}));

import { usePushNotifications } from './use-push-notifications';
import { registeredPushToken, setRegisteredPushToken } from '../push-token';

/** The key usePushNotifications persists a refusal under. */
const DENIAL_KEY = 'push_permission_denied';


/**
 * Handlers captured from PushNotifications.addListener, keyed by event name.
 * Held as `unknown` because the four handlers take four different payloads;
 * each test narrows the one it fires.
 */
let listeners: Record<string, unknown>;

describe('usePushNotifications', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    listeners = {};
    mockCapacitorState = ANDROID_STATE;
    mockAddListener.mockImplementation(async (event: string, handler: unknown) => {
      listeners[event] = handler;
      return { remove: vi.fn() };
    });
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt' });
    mockRequestPermissions.mockResolvedValue({ receive: 'granted' });
    mockRegister.mockResolvedValue(undefined);
    mockPost.mockResolvedValue({ success: true, tokenId: 't1' });
    mockDel.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports supported on Android — the gate is the push capability, not a platform equality check', async () => {
    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(result.current.isSupported).toBe(true));
  });

  it('reports unsupported, and attaches no listeners, on a platform without the push capability', async () => {
    mockCapacitorState = WEB_STATE;

    const { result } = renderHook(() => usePushNotifications());
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.isSupported).toBe(false);
    expect(mockAddListener).not.toHaveBeenCalled();
  });

  it('regression: attaches all four listeners BEFORE reporting supported, so nothing downstream can register into a missing registration listener', async () => {
    let releaseListeners: () => void = () => {};
    const attached = new Promise<void>((resolve) => {
      releaseListeners = resolve;
    });
    mockAddListener.mockImplementation(async (event: string, handler: unknown) => {
      listeners[event] = handler;
      await attached;
      return { remove: vi.fn() };
    });

    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(mockAddListener).toHaveBeenCalledTimes(4));
    // All four addListener calls are in flight and none has resolved yet — if
    // isSupported were set first, a consumer could call register() here.
    expect(result.current.isSupported).toBe(false);

    await act(async () => {
      releaseListeners();
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.isSupported).toBe(true));
    expect(Object.keys(listeners).sort()).toEqual([
      'pushNotificationActionPerformed',
      'pushNotificationReceived',
      'registration',
      'registrationError',
    ]);
  });

  it('posts the FCM token to the push-token endpoint with platform "android"', async () => {
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    const onRegistration = listeners.registration as (token: { value: string }) => void;
    await act(async () => {
      onRegistration({ value: 'fcm-token-0123456789abcdef' });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith('/api/notifications/push-tokens', {
        token: 'fcm-token-0123456789abcdef',
        platform: 'android',
        deviceId: 'device-abc',
        deviceName: 'Pixel 8',
      })
    );
  });

  it('Imago: hands the token the server accepted to sign-out, which takes it back', async () => {
    setRegisteredPushToken(null);
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));
    const onRegistration = listeners.registration as (token: { value: string }) => void;

    let release: () => void = () => {};
    mockPost.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ success: true }); }));
    await act(async () => {
      onRegistration({ value: 'apns-token-accepted' });
      await Promise.resolve();
    });
    // Not before the server holds it: sign-out would DELETE a token it never stored.
    expect(registeredPushToken()).toBe(null);

    await act(async () => {
      release();
      await Promise.resolve();
    });
    await waitFor(() => expect(registeredPushToken()).toBe('apns-token-accepted'));

    await act(async () => {
      await result.current.unregisterToken();
    });
    expect(registeredPushToken()).toBe(null);
  });

  it('regression: a rotated FCM token reaches the server — registration is tracked per token, not as a one-shot boolean', async () => {
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    const onRegistration = listeners.registration as (token: { value: string }) => void;
    await act(async () => {
      onRegistration({ value: 'fcm-token-original' });
      await Promise.resolve();
    });
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));

    // FCM rotates the token while the hook stays mounted.
    await act(async () => {
      onRegistration({ value: 'fcm-token-rotated' });
      await Promise.resolve();
    });

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost).toHaveBeenLastCalledWith('/api/notifications/push-tokens', {
      token: 'fcm-token-rotated',
      platform: 'android',
      deviceId: 'device-abc',
      deviceName: 'Pixel 8',
    });
  });

  it('re-emitting the SAME token does not POST again', async () => {
    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    const onRegistration = listeners.registration as (token: { value: string }) => void;
    await act(async () => {
      onRegistration({ value: 'fcm-token-same' });
      await Promise.resolve();
    });
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));

    await act(async () => {
      onRegistration({ value: 'fcm-token-same' });
      await Promise.resolve();
    });

    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('regression: two registration events with the same token before the first POST resolves send only one request', async () => {
    let releasePost: (value: unknown) => void = () => {};
    mockPost.mockImplementation(
      () => new Promise((resolve) => { releasePost = resolve; })
    );

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    const onRegistration = listeners.registration as (token: { value: string }) => void;
    await act(async () => {
      onRegistration({ value: 'fcm-token-dup' });
      onRegistration({ value: 'fcm-token-dup' });
      await Promise.resolve();
    });

    expect(mockPost).toHaveBeenCalledTimes(1);

    await act(async () => {
      releasePost({ success: true, tokenId: 't1' });
      await Promise.resolve();
    });

    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('a failed registration does not lock the same token out of a retry', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPost.mockRejectedValueOnce(new Error('network down'));

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    const onRegistration = listeners.registration as (token: { value: string }) => void;
    await act(async () => {
      onRegistration({ value: 'fcm-token-retry' });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.error).toBe('network down'));

    mockPost.mockResolvedValue({ success: true, tokenId: 't1' });
    await act(async () => {
      onRegistration({ value: 'fcm-token-retry' });
      await Promise.resolve();
    });

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    consoleError.mockRestore();
  });

  it('records the refusal when the user denies, and does not register', async () => {
    mockRequestPermissions.mockResolvedValue({ receive: 'denied' });

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    let granted: boolean | undefined;
    await act(async () => {
      granted = await result.current.requestPermission();
    });

    expect(granted).toBe(false);
    expect(localStorage.getItem(DENIAL_KEY)).toBe('android');
    expect(mockRegister).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.hasPreviouslyDenied).toBe(true));
  });

  it('regression: a recorded refusal survives a relaunch — the next mount never re-asks the OS', async () => {
    // Android reports 'prompt-with-rationale' on the launch after a refusal,
    // and the OS would still allow the dialog, so nothing native stops a
    // re-prompt here; only the recorded denial does.
    localStorage.setItem(DENIAL_KEY, 'android');
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt-with-rationale' });

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));
    await waitFor(() => expect(result.current.hasPreviouslyDenied).toBe(true));

    let granted: boolean | undefined;
    await act(async () => {
      granted = await result.current.requestPermission();
    });

    expect(granted).toBe(false);
    expect(mockRequestPermissions).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
  });

  it("regression: the record is dropped when the OS reports 'prompt' again — Android auto-resets permissions for an unused app, and a record that outlived the refusal would lock the user out forever", async () => {
    localStorage.setItem(DENIAL_KEY, 'android');
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt' });

    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(result.current.permissionStatus).toBe('prompt'));
    expect(localStorage.getItem(DENIAL_KEY)).toBeNull();
    expect(result.current.hasPreviouslyDenied).toBe(false);

    // ...and the guard is open again, so the OS can be asked.
    let granted: boolean | undefined;
    await act(async () => {
      granted = await result.current.requestPermission();
    });

    expect(granted).toBe(true);
    expect(mockRequestPermissions).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledTimes(1);
  });

  it("regression: an OS refusal with NO local record still blocks — a user who refused on a build predating the record has exactly this state", async () => {
    // No DENIAL_KEY at all, but the OS is holding a refusal this client never
    // saw it collect. Before the OS->record direction was mirrored, the guard
    // reopened and hasPreviouslyDenied claimed the user had never said no.
    expect(localStorage.getItem(DENIAL_KEY)).toBeNull();
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt-with-rationale' });

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.hasPreviouslyDenied).toBe(true));
    expect(localStorage.getItem(DENIAL_KEY)).toBe('android');

    let granted: boolean | undefined;
    await act(async () => {
      granted = await result.current.requestPermission();
    });

    expect(granted).toBe(false);
    expect(mockRequestPermissions).not.toHaveBeenCalled();
  });

  it("regression: an OS 'denied' with no local record does the same", async () => {
    expect(localStorage.getItem(DENIAL_KEY)).toBeNull();
    mockCheckPermissions.mockResolvedValue({ receive: 'denied' });

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.hasPreviouslyDenied).toBe(true));
    expect(localStorage.getItem(DENIAL_KEY)).toBe('android');

    let granted: boolean | undefined;
    await act(async () => {
      granted = await result.current.requestPermission();
    });

    expect(granted).toBe(false);
    expect(mockRequestPermissions).not.toHaveBeenCalled();
  });

  it('the in-memory flag still blocks when storage is unavailable, so a failed write cannot reopen the guard', async () => {
    // recordDenial swallows a failed write by design; hasPreviouslyDenied is the
    // half of the answer that does not depend on storage surviving.
    //
    // The whole localStorage object is replaced rather than spied on: whether
    // jsdom routes these methods through Storage.prototype is an implementation
    // detail, and if a spy on the prototype missed, the write would succeed and
    // this test would pass vacuously — closing the guard for the ordinary
    // reason instead of the in-memory one. Replacing the object cannot miss,
    // and the setItem assertion below fails loudly if it somehow did.
    mockCheckPermissions.mockResolvedValue({ receive: 'denied' });
    const setItem = vi.fn(() => {
      throw new Error('QuotaExceededError');
    });
    const brokenStorage = {
      getItem: vi.fn((_key: string): string | null => null),
      setItem,
      removeItem: vi.fn((_key: string): void => {}),
      clear: vi.fn(),
      key: vi.fn((_index: number): string | null => null),
      length: 0,
    };
    const realStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: brokenStorage,
    });

    try {
      const { result } = renderHook(() => usePushNotifications());
      await waitFor(() => expect(result.current.hasPreviouslyDenied).toBe(true));

      expect(setItem).toHaveBeenCalledWith(DENIAL_KEY, 'android');
      expect(brokenStorage.getItem(DENIAL_KEY)).toBeNull();

      let granted: boolean | undefined;
      await act(async () => {
        granted = await result.current.requestPermission();
      });

      expect(granted).toBe(false);
      expect(mockRequestPermissions).not.toHaveBeenCalled();
    } finally {
      if (realStorage) Object.defineProperty(window, 'localStorage', realStorage);
    }
  });

  it("regression: 'prompt-with-rationale' does NOT drop the record — the refusal still stands there", async () => {
    localStorage.setItem(DENIAL_KEY, 'android');
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt-with-rationale' });

    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(result.current.permissionStatus).toBe('prompt-with-rationale'));
    expect(localStorage.getItem(DENIAL_KEY)).toBe('android');
    expect(result.current.hasPreviouslyDenied).toBe(true);
  });

  it('drops the recorded refusal when the OS reports the permission granted (enabled from system settings)', async () => {
    localStorage.setItem(DENIAL_KEY, 'android');
    mockCheckPermissions.mockResolvedValue({ receive: 'granted' });

    const { result } = renderHook(() => usePushNotifications());

    await waitFor(() => expect(result.current.permissionStatus).toBe('granted'));
    expect(localStorage.getItem(DENIAL_KEY)).toBeNull();
    expect(result.current.hasPreviouslyDenied).toBe(false);
  });

  it('registerToken() with a recorded refusal falls through to requestPermission and stays blocked', async () => {
    localStorage.setItem(DENIAL_KEY, 'android');
    mockCheckPermissions.mockResolvedValue({ receive: 'prompt-with-rationale' });

    const { result } = renderHook(() => usePushNotifications());
    await waitFor(() => expect(result.current.isSupported).toBe(true));

    let registered: boolean | undefined;
    await act(async () => {
      registered = await result.current.registerToken();
    });

    expect(registered).toBe(false);
    expect(mockRegister).not.toHaveBeenCalled();
  });
});
