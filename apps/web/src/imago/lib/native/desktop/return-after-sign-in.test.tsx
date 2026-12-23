// @vitest-environment jsdom
import { beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { render } from '@testing-library/react';

import { rememberDesktopReturn } from '@/lib/auth/desktop-return';
import { ReturnAfterSignIn } from './return-after-sign-in';

const load = vi.fn();

beforeEach(() => {
  load.mockClear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/d/home');
});

const visits = () => load.mock.calls.map(([to]) => to);

describe('ReturnAfterSignIn', () => {
  test('a screen was asked for before signing in', () => {
    rememberDesktopReturn('/d/drive/files/page');
    render(<ReturnAfterSignIn load={load} />);
    render(<ReturnAfterSignIn load={load} />);
    assert({ given: 'two signed-in loads', should: 'go to that screen once', actual: visits(), expected: ['/d/drive/files/page'] });
  });

  test('the sign-in already ended on that screen', () => {
    rememberDesktopReturn('/d/home');
    render(<ReturnAfterSignIn load={load} />);
    assert({ given: 'the screen itself', should: 'stay', actual: visits(), expected: [] });
  });

  test('no screen was asked for', () => {
    render(<ReturnAfterSignIn load={load} />);
    assert({ given: 'an ordinary load', should: 'stay', actual: visits(), expected: [] });
  });
});
