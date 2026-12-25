// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, render } from '@testing-library/react';

const mounted = vi.hoisted(() => new Set<string>());
vi.mock('./push/push-registration', () => ({ PushNotificationManager: () => (mounted.add('push registration'), null) }));
vi.mock('./push/push-taps', () => ({ PushTapHandler: () => (mounted.add('push taps'), null) }));
vi.mock('./desktop/return-after-sign-in', () => ({ ReturnAfterSignIn: () => (mounted.add('desktop return'), null) }));
vi.mock('./tap-outside', () => ({ useTapOutsideClosesKeyboard: () => void mounted.add('tap outside') }));
vi.mock('./badge/use-native-badge-sync', () => ({ useNativeBadgeSync: () => void mounted.add('app badge') }));

import { NativeBootstrap } from './native-bootstrap';

afterEach(() => {
  cleanup();
  mounted.clear();
});

describe('NativeBootstrap', () => {
  test('mounts what classic’s layouts mount for the native app', () => {
    const view = render(
      <NativeBootstrap accountId="ana">
        <p>page</p>
      </NativeBootstrap>,
    );
    assert({
      given: 'a signed-in page',
      should: 'register for push, handle push taps, and sync the app badge, close the keyboard on a tap outside, and go back to the screen a desktop sign-in was for, around the page',
      actual: [[...mounted].sort(), view.container.textContent],
      expected: [['app badge', 'desktop return', 'push registration', 'push taps', 'tap outside'], 'page'],
    });
  });
});
