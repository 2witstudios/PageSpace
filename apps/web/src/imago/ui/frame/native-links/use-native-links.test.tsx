// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('@/imago/routing/navigation', () => ({ useRouter: () => router }));
const openExternalUrl = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/imago/retained/lib/navigation/app-navigation', () => ({ openExternalUrl }));

const { useNativeLinks } = await import('./use-native-links');

function Probe({ href, prevent = false }: { href: string; prevent?: boolean }) {
  useNativeLinks();
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={prevent ? (event) => event.preventDefault() : undefined}>
      <span>link</span>
    </a>
  );
}

type CapacitorWindow = Window & { Capacitor?: { isNativePlatform: () => boolean; getPlatform: () => string } };

const setNative = (native: boolean) => {
  (window as CapacitorWindow).Capacitor = native ? { isNativePlatform: () => true, getPlatform: () => 'ios' } : undefined;
};

/** Clicks the link's inner span, as a tap does, and reports whether the browser would still follow it. */
const tap = (container: HTMLElement): boolean => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
  container.querySelector('span')?.dispatchEvent(event);
  return !event.defaultPrevented;
};

beforeEach(() => {
  router.push.mockReset();
  openExternalUrl.mockClear();
});

afterEach(() => {
  unmountAll();
  setNative(false);
});

describe('useNativeLinks()', () => {
  test('in the iOS app', () => {
    setNative(true);
    const external = tap(mount(<Probe href="https://example.com/x" />));
    const internal = tap(mount(<Probe href={`${window.location.origin}/imago/d1/files/p1`} />));

    assert({
      given: 'new-tab links tapped in the native app',
      should: 'keep both out of Safari: the other site in the in-app browser, the imago page routed in place',
      actual: { external, internal, opened: openExternalUrl.mock.calls, routed: router.push.mock.calls },
      expected: {
        external: false,
        internal: false,
        opened: [['https://example.com/x']],
        routed: [['/d1/files/p1']],
      },
    });
  });

  test('a link its component already handled', () => {
    setNative(true);
    tap(mount(<Probe href="https://example.com/x" prevent />));

    assert({
      given: 'a link whose own click handler prevented the default (classic surfaces route themselves)',
      should: 'do nothing more',
      actual: { opened: openExternalUrl.mock.calls.length, routed: router.push.mock.calls.length },
      expected: { opened: 0, routed: 0 },
    });
  });

  test('in a browser', () => {
    setNative(false);
    const followed = tap(mount(<Probe href="https://example.com/x" />));

    assert({
      given: 'a new-tab link in a plain browser, where a new tab carries the session',
      should: 'leave it to the browser',
      actual: { followed, opened: openExternalUrl.mock.calls.length, routed: router.push.mock.calls.length },
      expected: { followed: true, opened: 0, routed: 0 },
    });
  });
});
