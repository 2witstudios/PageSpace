import { beforeEach, describe, expect, it } from 'vitest';
import { DESKTOP_RETURN_KEY, DESKTOP_RETURN_TTL_MS, rememberDesktopReturn, takeDesktopReturn } from '../desktop-return';

describe('desktop return address', () => {
  beforeEach(() => sessionStorage.clear());

  it('gives back the screen sign-in was asked for, once', () => {
    rememberDesktopReturn('/d/drive/files/page?view=1');
    expect(takeDesktopReturn()).toBe('/d/drive/files/page?view=1');
    expect(takeDesktopReturn()).toBeNull();
  });

  it('keeps no fragment, which can hold a step-up grant', () => {
    rememberDesktopReturn('/account/security#step_up_token=secret');
    expect(sessionStorage.getItem(DESKTOP_RETURN_KEY)).not.toContain('secret');
    expect(takeDesktopReturn()).toBe('/account/security');
  });

  it.each([undefined, '/d'])('forgets an earlier screen when sign-in was asked for %s', (next) => {
    rememberDesktopReturn('/d/drive/files');
    rememberDesktopReturn(next);
    expect(takeDesktopReturn()).toBeNull();
  });

  it('forgets a screen left too long ago', () => {
    rememberDesktopReturn('/d/drive/files', sessionStorage, 0);
    expect(takeDesktopReturn(sessionStorage, DESKTOP_RETURN_TTL_MS + 1)).toBeNull();
  });

  it.each(['//evil.example', 'https://evil.example/d', '/auth/signin', 'not json'])('never goes to %s', (next) => {
    sessionStorage.setItem(DESKTOP_RETURN_KEY, next === 'not json' ? next : JSON.stringify({ next, at: Date.now() }));
    expect(takeDesktopReturn()).toBeNull();
  });

  it('works without storage', () => {
    expect(() => rememberDesktopReturn('/d', null)).not.toThrow();
    expect(takeDesktopReturn(null)).toBeNull();
  });
});
