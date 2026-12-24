import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const {
  mockPush,
  mockReplace,
  mockPathname,
  mockAddListener,
  mockGetLaunchUrl,
  mockRemove,
  mockOpenExternalUrl,
  mockIsCapacitorApp,
} = vi.hoisted(() => ({
  mockPush: vi.fn(),
  mockReplace: vi.fn(),
  mockPathname: vi.fn(),
  mockAddListener: vi.fn(),
  mockGetLaunchUrl: vi.fn(),
  mockRemove: vi.fn(),
  mockOpenExternalUrl: vi.fn(),
  mockIsCapacitorApp: vi.fn(),
}));

// One router object, as Next returns: a new one per render would re-run the effect.
const router = { push: mockPush, replace: mockReplace };
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => mockPathname() }));

// Spread the real module: other imports pull getPlatform etc. from here.
vi.mock('@/lib/capacitor-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/capacitor-bridge')>()),
  isCapacitorApp: () => mockIsCapacitorApp(),
}));

vi.mock('@/lib/navigation/app-navigation', () => ({ openExternalUrl: mockOpenExternalUrl }));

vi.mock('@capacitor/app', () => ({
  App: { getLaunchUrl: mockGetLaunchUrl, addListener: mockAddListener },
}));

import { DeepLinkHandler } from '../DeepLinkHandler';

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
    mockPathname.mockReturnValue('/auth/signin');
    mockGetLaunchUrl.mockResolvedValue(null);
    mockAddListener.mockResolvedValue({ remove: mockRemove });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes a magic link tapped while the app is running', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/auth/magic-link/ps_magic_warm' });
    expect(mockPush).toHaveBeenCalledWith('/auth/magic-link/ps_magic_warm');
    expect(mockOpenExternalUrl).not.toHaveBeenCalled();
  });

  it('routes the launch URL on a cold start', async () => {
    // The launch URL is already spent by mount time, so a listener alone would
    // never see it.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/cold' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/invite/cold'));
  });

  it('routes a link that arrives while already running', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://pagespace.ai/invite/warm' });
    expect(mockPush).toHaveBeenCalledWith('/invite/warm');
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
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('ignores a URL from another host', async () => {
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockAddListener).toHaveBeenCalled());
    warmStartHandler()({ url: 'https://evil.example/invite/x' });
    expect(mockPush).not.toHaveBeenCalled();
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
    // appUrlOpen event; pushing twice would leave a duplicate history entry.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/dup' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    warmStartHandler()({ url: 'https://pagespace.ai/invite/dup' });
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('given the link page was reached, should not open the link again in a later document', async () => {
    // getLaunchUrl() answers with the same URL for the life of the app process, and
    // Imago and the sign-in pages are separate documents: without a memory that
    // outlives the page, landing on Imago after an invite would reopen the invite.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/once' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    mockPathname.mockReturnValue('/invite/once');
    first.rerender(<DeepLinkHandler />);
    first.unmount();

    mockPathname.mockReturnValue('/auth/signin');
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('given Imago loaded the link page itself, should not push it a second time', async () => {
    mockPathname.mockReturnValue('/auth/magic-link/ps_magic_cold');
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/auth/magic-link/ps_magic_cold?next=%2Fimago' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalled());
    await Promise.resolve();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('given the navigation to the link never arrived, should open it again in the next document', async () => {
    // Sign-in recovery can replace the page while the push is still loading.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/invite/interrupted' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(2));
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
    expect(mockPush).toHaveBeenCalledTimes(2);
  });

  it('opens an app screen from a cold start once, not again in the next document', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, pathname: '/auth/signup', search: '' });
    // Signed out, the screen redirects to sign-in, where the launch URL is read again.
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/d/d1/files/p1' });
    const first = render(<DeepLinkHandler />);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/d/d1/files/p1'));
    first.unmount();

    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(assign).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it.each([
    ['the sign-in page', '/auth/signin', '?invite=i1&next=%2Fd', '/auth/signin?invite=i1&next=%2Fdm%2Fc1'],
    ['sign-in shown in place at /dashboard', '/dashboard', '', '/auth/signin?next=%2Fdm%2Fc1'],
  ])('given %s, should make a linked screen where signing in leads, without a page load', async (_label, pathname, search, expected) => {
    const assign = vi.fn();
    vi.stubGlobal('location', { assign, pathname, search });
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/dm/c1' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith(expected));
    expect(assign).not.toHaveBeenCalled();
    // Imago still opens it if session recovery had already chosen home.
    expect(sessionStorage.length).toBe(0);
    vi.unstubAllGlobals();
  });

  it('given sign-in already leads to the linked screen, should leave it alone', async () => {
    vi.stubGlobal('location', { assign: vi.fn(), pathname: '/auth/signin', search: '?next=%2Fdm%2Fc1' });
    mockGetLaunchUrl.mockResolvedValue({ url: 'https://pagespace.ai/dm/c1' });
    render(<DeepLinkHandler />);
    await waitFor(() => expect(mockGetLaunchUrl).toHaveBeenCalled());
    await Promise.resolve();
    expect(mockReplace).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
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
    expect(mockPush).not.toHaveBeenCalled();
  });
});
