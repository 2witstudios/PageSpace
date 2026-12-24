// @vitest-environment jsdom
// Classic's DeepLinkHandler tests, for Imago's handler: the invite and magic-link pages are
// classic's, outside Imago's router, so a routed link is a page navigation (location.assign).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const {
  mockPush,
  mockAssign,
  mockAddListener,
  mockGetLaunchUrl,
  mockRemove,
  mockOpenExternalUrl,
  mockIsCapacitorApp,
} = vi.hoisted(() => ({
  mockPush: vi.fn(),
  mockAssign: vi.fn(),
  mockAddListener: vi.fn(),
  mockGetLaunchUrl: vi.fn(),
  mockRemove: vi.fn(),
  mockOpenExternalUrl: vi.fn(),
  mockIsCapacitorApp: vi.fn(),
}));

// One router object, as Next returns: a new one per render would re-run the effect.
const router = { push: mockPush };
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => router }));

// Spread the real module: other imports pull getPlatform etc. from here.
vi.mock('@/lib/capacitor-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/capacitor-bridge')>()),
  isCapacitorApp: () => mockIsCapacitorApp(),
}));

vi.mock('@/lib/navigation/app-navigation', () => ({ openExternalUrl: mockOpenExternalUrl }));

vi.mock('@capacitor/app', () => ({
  App: { getLaunchUrl: mockGetLaunchUrl, addListener: mockAddListener },
}));

import { markDeepLinkHandled } from '@pagespace/lib/imago/handled-deep-links';
import { DeepLinkHandler } from './deep-link-handler';

/** Hand back the `appUrlOpen` handler the component registered. */
function warmStartHandler(): (event: { url: string }) => void {
  const call = mockAddListener.mock.calls.find(([event]) => event === 'appUrlOpen');
  if (!call) throw new Error('no appUrlOpen listener was registered');
  return call[1] as (event: { url: string }) => void;
}

describe('DeepLinkHandler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    mockIsCapacitorApp.mockReturnValue(true);
    mockGetLaunchUrl.mockResolvedValue(null);
    mockAddListener.mockResolvedValue({ remove: mockRemove });
    Object.defineProperty(window, 'location', { configurable: true, value: { assign: mockAssign } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes a magic link tapped while the app is running', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/auth/magic-link/ps_magic_warm' });
    expect(mockAssign).toHaveBeenCalledWith('/auth/magic-link/ps_magic_warm');
    expect(mockOpenExternalUrl).not.toHaveBeenCalled();
  });

  it('routes the launch URL on a cold start', async () => {
    // The launch URL is already spent by mount time, so a listener alone would
    // never see it.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/cold' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAssign).toHaveBeenCalledWith('/invite/cold'));
  });

  it('routes a link that arrives while already running', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/invite/warm' });
    expect(mockAssign).toHaveBeenCalledWith('/invite/warm');
  });

  it('registers the warm-start listener even when there is no launch URL', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() =>
      expect(mockAddListener).toHaveBeenCalledWith('appUrlOpen', expect.any(Function)),
    );
  });

  it('hands an unrouted claimed URL to the browser instead of swallowing it', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/pricing' });
    expect(mockOpenExternalUrl).toHaveBeenCalledWith('https://pagespace.ai/pricing');
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('ignores a URL from another host', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://evil.example/invite/x' });
    expect(mockAssign).not.toHaveBeenCalled();
    expect(mockOpenExternalUrl).not.toHaveBeenCalled();
  });

  it('does nothing at all on web', async () => {
    mockIsCapacitorApp.mockReturnValue(false);
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).not.toHaveBeenCalled());
    expect(mockAddListener).not.toHaveBeenCalled();
  });

  it('registers the warm-start listener before awaiting the launch URL', async () => {
    // An appUrlOpen that fires while getLaunchUrl() is pending would otherwise
    // land with nothing listening.
    const order: string[] = [];
    mockAddListener.mockImplementation(async () => {
      order.push('addListener');
      return { remove: mockRemove };
    });
    mockGetLaunchUrl.mockImplementation(async () => {
      order.push('getLaunchUrl');
      return null;
    });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(order).toEqual(['addListener', 'getLaunchUrl']));
  });

  it('acts once when a launching link arrives through both paths', async () => {
    // A link that launches the app can surface as both the launch URL and an
    // appUrlOpen event; navigating twice would load the page twice.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/dup' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(1));
    warmStartHandler()({ url: 'https://pagespace.ai/invite/dup' });
    expect(mockAssign).toHaveBeenCalledTimes(1);
  });

  it('given a link whose page was reached, should not open it again', async () => {
    // getLaunchUrl() answers with the same URL for the life of the app process, and
    // web's handler records the invite page on arrival: without that, landing back on
    // Imago after an invite would reopen the invite.
    markDeepLinkHandled(sessionStorage, '/invite/once');
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/once' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalled());
    await Promise.resolve();
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('given the page load never arrived (offline, then Retry), should open the link again', async () => {
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/interrupted' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAssign).toHaveBeenCalledTimes(2));
  });

  it('given a link handed to the browser, should not reopen the browser in a later document', async () => {
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/pricing' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockOpenExternalUrl).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(mockOpenExternalUrl).toHaveBeenCalledTimes(1);
  });

  it('given the page went away before the browser opened, should hand the link over again', async () => {
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/pricing' });
    mockOpenExternalUrl.mockReturnValueOnce(new Promise(() => {}));
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockOpenExternalUrl).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockOpenExternalUrl).toHaveBeenCalledTimes(2));
  });

  it('given the person taps the same link again in a later document, should open it', async () => {
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/invite/again' });
    first.unmount();
    mockAddListener.mockClear();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/invite/again' });
    expect(mockAssign).toHaveBeenCalledTimes(2);
  });

  it('opens an app screen from a cold start once, not again in the next document', async () => {
    // Signed out, the screen redirects to sign-in, where the launch URL is read again.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/d/d1/files/p1' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/d1/files/p1'));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('given sign-in already led to the linked screen, should not open it again, then or later', async () => {
    Object.defineProperty(window, 'location', { configurable: true, value: { assign: mockAssign, pathname: '/dm/c1' } });
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/dm/c1' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(sessionStorage.length).toBe(1));
    first.unmount();

    Object.defineProperty(window, 'location', { configurable: true, value: { assign: mockAssign, pathname: '/d' } });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('opens a screen in place through the router, by its own path', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/dashboard/d1/p1' });
    warmStartHandler()({ url: 'https://pagespace.ai/dm/c1' });
    expect(mockPush.mock.calls).toEqual([['/d1/files/p1'], ['/dm/c1']]);
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('given the same link tapped again later, should open it again', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/p/p1' });
    warmStartHandler()({ url: 'https://pagespace.ai/p/p1' });
    expect(mockPush).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_010_000);
    warmStartHandler()({ url: 'https://pagespace.ai/p/p1' });
    expect(mockPush).toHaveBeenCalledTimes(2);
  });

  it('removes the listener on unmount', async () => {
    const { unmount } = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    unmount();
    await waitFor(() => expect(mockRemove).toHaveBeenCalled());
  });

  it('survives the plugin failing to load', async () => {
    mockGetLaunchUrl.mockRejectedValue(new Error('plugin unavailable'));
    expect(() => render(<DeepLinkHandler />)).not.toThrow();
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalled());
    expect(mockAssign).not.toHaveBeenCalled();
  });
});
