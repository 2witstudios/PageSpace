// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';

const mounted = vi.hoisted(() => new Set<string>());
vi.mock('./push/push-registration', () => ({ PushNotificationManager: () => (mounted.add('push registration'), null) }));
vi.mock('./push/push-taps', () => ({ PushTapHandler: () => (mounted.add('push taps'), null) }));
vi.mock('./deep-links/deep-link-handler', () => ({ DeepLinkHandler: () => (mounted.add('universal links'), null) }));
vi.mock('./badge/use-native-badge-sync', () => ({ useNativeBadgeSync: () => void mounted.add('app badge') }));

import { NativeBootstrap } from './native-bootstrap';

afterEach(() => {
  cleanup();
  mounted.clear();
});

describe('NativeBootstrap', () => {
  test('mounts what classic’s layouts mount for the native app', () => {
    const view = render(
      <NativeBootstrap>
        <p>page</p>
      </NativeBootstrap>,
    );
    assert({
      given: 'Imago’s root layout, which mounted none of classic’s native wiring',
      should: 'register for push, handle push taps and universal links, and sync the app badge, around the page',
      actual: [[...mounted].sort(), view.container.textContent],
      expected: [['app badge', 'push registration', 'push taps', 'universal links'], 'page'],
    });
  });
});
