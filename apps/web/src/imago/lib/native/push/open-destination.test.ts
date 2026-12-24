// @vitest-environment jsdom
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { openDestination } from './open-destination';

const spies = vi.hoisted(() => ({ native: false, external: vi.fn(), push: vi.fn(), assign: vi.fn() }));
vi.mock('@/lib/capacitor-bridge', () => ({ isCapacitorApp: () => spies.native }));
vi.mock('@/lib/navigation/app-navigation', () => ({ openExternalUrl: spies.external }));

const realLocation = window.location;
const calls = () => ({ push: spies.push.mock.calls, assign: spies.assign.mock.calls, external: spies.external.mock.calls });

beforeEach(() => {
  vi.clearAllMocks();
  spies.native = false;
  Object.defineProperty(window, 'location', { configurable: true, value: { origin: 'https://pagespace.test', assign: spies.assign } });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

describe('openDestination()', () => {
  test('an Imago screen', () => {
    openDestination({ kind: 'route', href: '/p/p1' }, spies);
    assert({ given: 'a route', should: 'go there in Imago', actual: calls(), expected: { push: [['/p/p1']], assign: [], external: [] } });
  });

  test('a legal document on the web', () => {
    openDestination({ kind: 'page', href: '/terms' }, spies);
    assert({ given: 'a page outside Imago', should: 'load it', actual: calls(), expected: { push: [], assign: [['/terms']], external: [] } });
  });

  test('a legal document in the iOS app', () => {
    spies.native = true;
    openDestination({ kind: 'page', href: '/terms' }, spies);
    assert({
      given: 'a marketing page in the native app',
      should: 'open the version without the marketing navigation in the browser sheet, never in the app',
      actual: calls(),
      expected: { push: [], assign: [], external: [['https://pagespace.test/terms?embed=1']] },
    });
  });
});
