// @vitest-environment jsdom
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

const mocks = vi.hoisted(() => ({
  auth: { user: null as { id: string } | null, isLoading: false, isAuthenticated: false },
  observer: vi.fn(),
}));
const native = vi.hoisted(() => ({ app: false }));
vi.mock('@/lib/capacitor-bridge', async (original) => ({ ...(await original<object>()), isCapacitorApp: () => native.app }));
const { passthrough, nothing } = vi.hoisted(() => ({
  passthrough: ({ children }: { children?: ReactNode }) => children,
  nothing: () => null,
}));


vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/imago/retained/hooks/useAppleTransactionObserver', () => ({ useAppleTransactionObserver: mocks.observer }));
vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: { getState: () => ({ fetchDrives: vi.fn(), setCurrentDrive: vi.fn() }) },
}));
vi.mock('@/imago/routing/navigation', () => ({ useParams: () => ({}) }));
vi.mock('@/imago/lib/theme/theme-provider', () => ({ useThemePreference: () => ({ preference: 'light' }) }));
vi.mock('@/components/ui/tooltip', () => ({ TooltipProvider: passthrough }));
vi.mock('@/imago/retained/components/ui/sonner', () => ({ Toaster: nothing }));
vi.mock('@/imago/retained/components/create/QuickCreatePalette', () => ({ default: nothing }));
vi.mock('@/imago/retained/components/ai/shared/DerivedStreamingRegistrations', () => ({ DerivedStreamingRegistrations: nothing }));
vi.mock('./streaming-bridge', () => ({ StreamingBridge: nothing }));
vi.mock('@/imago/retained/lib/realtime/session-directory-listener', () => ({ SessionDirectoryListener: nothing }));
vi.mock('@/imago/retained/lib/realtime/workspace-nodes-listener', () => ({ WorkspaceNodesListener: nothing }));
vi.mock('@/contexts/VoiceSessionContext', () => ({ VoiceSessionProvider: passthrough }));
vi.mock('@/imago/retained/components/ai/voice/realtime', () => ({ VoiceSessionBridge: nothing }));
vi.mock('./chat-attachments', () => ({ ChatAttachmentsProvider: passthrough }));
vi.mock('@/imago/ui/frame/notification-toasts/notification-toasts', () => ({ NotificationToasts: nothing }));

vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));

import { useConsentStore } from '@/stores/useConsentStore';
import { RetainedProvider } from './retained-provider';

const lastObserverArg = () => mocks.observer.mock.calls.at(-1)?.[0];

describe('RetainedProvider: App Store transaction observer', () => {
  beforeEach(() => {
    cleanup();
    mocks.observer.mockReset();
  });

  test('signed in', () => {
    mocks.auth = { user: { id: 'u1' }, isLoading: false, isAuthenticated: true };
    render(<RetainedProvider>child</RetainedProvider>);

    assert({
      given: 'a signed-in viewer anywhere in Imago',
      should: 'mount the StoreKit observer so renewals, Ask to Buy approvals and refunds reach the server',
      actual: lastObserverArg(),
      expected: true,
    });
  });

  test('signed out', () => {
    mocks.auth = { user: null, isLoading: false, isAuthenticated: false };
    render(<RetainedProvider>child</RetainedProvider>);

    assert({
      given: 'no signed-in viewer',
      should: 'keep the observer off (a transaction posted now would have no account)',
      actual: lastObserverArg(),
      expected: false,
    });
  });
});

describe('RetainedProvider: cookie banner', () => {
  const banner = () => screen.queryByRole('dialog', { name: 'Cookie consent' });

  beforeEach(() => {
    cleanup();
    native.app = false;
    document.cookie = 'ps_consent=; Max-Age=0; Path=/';
    mocks.auth = { user: { id: 'u1' }, isLoading: false, isAuthenticated: true };
  });

  test('no choice made yet', () => {
    render(<RetainedProvider>child</RetainedProvider>);

    assert({
      given: 'a person who has not chosen',
      should: "ask, inside the element that carries the retained styles and theme, with analytics still off",
      actual: [banner()?.closest('#retained-portals') !== null, useConsentStore.getState().state.categories.analytics],
      expected: [true, false],
    });
  });

  test.each([
    ['Accept all', true],
    ['Reject optional', false],
  ])('%s', (button, analytics) => {
    const first = render(<RetainedProvider>child</RetainedProvider>);
    fireEvent.click(screen.getByRole('button', { name: button }));
    const afterClick = banner();
    first.unmount();
    render(<RetainedProvider>child</RetainedProvider>);

    assert({
      given: `a click on ${button}`,
      should: 'close the banner, record the choice and not ask on the next load',
      actual: [afterClick, useConsentStore.getState().state.categories.analytics, banner()],
      expected: [null, analytics, null],
    });
  });

  test('the choice saved in Privacy settings', () => {
    render(<RetainedProvider>child</RetainedProvider>);
    act(() => useConsentStore.getState().saveCustom({ analytics: false, preferences: true }));

    assert({
      given: 'a choice saved on another screen while the banner is open',
      should: 'close the banner',
      actual: banner(),
      expected: null,
    });
  });

  test('the native app', () => {
    native.app = true;
    render(<RetainedProvider>child</RetainedProvider>);

    assert({ given: 'the iPhone or Android app', should: 'never ask', actual: banner(), expected: null });
  });
});
