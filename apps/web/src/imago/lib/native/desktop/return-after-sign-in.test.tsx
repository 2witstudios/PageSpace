// @vitest-environment jsdom
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { render } from '@testing-library/react';

const desktop = vi.hoisted(() => ({ is: true }));
vi.mock('@/lib/desktop-auth', () => ({ isDesktopPlatform: () => desktop.is }));

import { imagoAddress } from '@pagespace/lib/imago/imago-routes';
import { homeSectionPath } from '@/imago/lib/home-section-path';
import { rememberDesktopReturn, takeDesktopReturn } from '@/lib/auth/desktop-return';
import { useAuthStore } from '@/stores/useAuthStore';
import { ReturnAfterSignIn } from './return-after-sign-in';

const load = vi.fn();

beforeEach(() => {
  load.mockClear();
  desktop.is = true;
  sessionStorage.clear();
  takeDesktopReturn('ana');
  window.history.replaceState(null, '', '/d/home');
});

const visits = () => load.mock.calls.map(([to]) => to);

describe('ReturnAfterSignIn', () => {
  test('a screen was asked for before signing in', () => {
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'two signed-in loads', should: 'go to that screen once', actual: visits(), expected: ['/d/drive/files/page'] });
  });

  test('the Coder app, which starts at the Agents console', () => {
    window.history.replaceState(null, '', imagoAddress(homeSectionPath('home', 'agents', { auth: 'success' })));
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'the page its start address ends on', should: 'go to the screen', actual: visits(), expected: ['/d/drive/files/page'] });
  });

  test('a screen opened by hand in the meantime', () => {
    window.history.replaceState(null, '', '/d/drive/settings');
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    window.history.replaceState(null, '', '/d/home');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'another screen, then Home', should: 'stay, and forget the saved one', actual: visits(), expected: [] });
  });

  test('the old session ended for good', () => {
    useAuthStore.setState({ authFailedPermanently: true });
    rememberDesktopReturn('/account/display');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({
      given: 'a screen that asks to sign in while that is remembered',
      should: 'forget it before going there',
      actual: [visits(), useAuthStore.getState().authFailedPermanently],
      expected: [['/account/display'], false],
    });
  });

  test('the old session ended on Home', () => {
    const loadSession = vi.fn(async () => {});
    useAuthStore.setState({ authFailedPermanently: true, loadSession });
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({
      given: 'no screen to go to',
      should: 'forget it, stay, and load who is signed in, once',
      actual: [visits(), useAuthStore.getState().authFailedPermanently, loadSession.mock.calls],
      expected: [[], false, [[true]]],
    });
  });

  test('the sign-in already ended on that screen', () => {
    window.history.replaceState(null, '', '/d/home?scope=all');
    rememberDesktopReturn('/d/home');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'the screen itself', should: 'stay', actual: visits(), expected: [] });
  });

  test('Coder, whose session ended on the console it starts at', () => {
    window.history.replaceState(null, '', imagoAddress(homeSectionPath('home', 'agents', { auth: 'success' })));
    rememberDesktopReturn('/d/home/agents?scope=all');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'the screen itself, with the mark sign-in adds', should: 'stay', actual: visits(), expected: [] });
  });

  test('another view of the screen the sign-in ended on', () => {
    window.history.replaceState(null, '', '/d/home/agents?auth=success&scope=all');
    rememberDesktopReturn('/d/home/agents?workspace=w1&scope=all');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'a session open in the console', should: 'go to it', actual: visits(), expected: ['/d/home/agents?workspace=w1&scope=all'] });
  });

  test('someone else signed in', () => {
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn accountId="ben" load={load} />);
    assert({ given: 'a different account', should: 'stay', actual: visits(), expected: [] });
  });

  test('a browser', () => {
    desktop.is = false;
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'no desktop app', should: 'stay', actual: visits(), expected: [] });
  });

  test('no screen was asked for', () => {
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'an ordinary load', should: 'stay', actual: visits(), expected: [] });
  });
});
