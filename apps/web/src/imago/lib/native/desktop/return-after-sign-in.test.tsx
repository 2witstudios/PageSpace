// @vitest-environment jsdom
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { render } from '@testing-library/react';

const desktop = vi.hoisted(() => ({ is: true }));
vi.mock('@/lib/desktop-auth', () => ({ isDesktopPlatform: () => desktop.is }));

import { rememberDesktopReturn, takeDesktopReturn } from '@/lib/auth/desktop-return';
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

  test('the sign-in already ended on that screen', () => {
    rememberDesktopReturn('/d/home');
    render(<ReturnAfterSignIn accountId="ana" load={load} />);
    assert({ given: 'the screen itself', should: 'stay', actual: visits(), expected: [] });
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
