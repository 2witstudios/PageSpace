import { beforeEach, describe, expect, it } from 'vitest';
import { DESKTOP_RETURN_KEY, DESKTOP_RETURN_TTL_MS, rememberDesktopReturn, takeDesktopReturn } from '../desktop-return';

const ANA = 'ana';
const BEN = 'ben';

describe('desktop return address', () => {
  beforeEach(() => {
    sessionStorage.clear();
    takeDesktopReturn(ANA);
  });

  it('gives back the screen sign-in was asked for, once', () => {
    rememberDesktopReturn('/d/drive/files/page?view=1');
    expect(takeDesktopReturn(ANA)).toBe('/d/drive/files/page?view=1');
    expect(takeDesktopReturn(ANA)).toBeNull();
  });

  it('keeps no fragment, which can hold a step-up grant', () => {
    rememberDesktopReturn('/account/security#step_up_token=secret');
    expect(sessionStorage.getItem(DESKTOP_RETURN_KEY)).not.toContain('secret');
    expect(takeDesktopReturn(ANA)).toBe('/account/security');
  });

  it.each([undefined, '/d', '/d?auth=success', '/dashboard'])('forgets an earlier screen when sign-in was asked for %s', (next) => {
    rememberDesktopReturn('/d/drive/files');
    rememberDesktopReturn(next);
    expect(takeDesktopReturn(ANA)).toBeNull();
  });

  it('forgets a screen left too long ago', () => {
    rememberDesktopReturn('/d/drive/files', sessionStorage, 0);
    expect(takeDesktopReturn(ANA, sessionStorage, DESKTOP_RETURN_TTL_MS + 1)).toBeNull();
  });

  it.each(['//evil.example', 'https://evil.example/d', '/auth/signin', 'not json'])('never goes to %s', (next) => {
    sessionStorage.setItem(DESKTOP_RETURN_KEY, next === 'not json' ? next : JSON.stringify({ next, at: Date.now() }));
    expect(takeDesktopReturn(ANA)).toBeNull();
  });

  it('drops the screen when a different account signs in, for good', () => {
    rememberDesktopReturn('/d/drive/files/page');
    expect(takeDesktopReturn(BEN)).toBeNull();
    expect(takeDesktopReturn(ANA)).toBeNull();
  });

  it('drops the screen when nothing says who was here before', () => {
    sessionStorage.clear();
    rememberDesktopReturn('/d/drive/files/page');
    expect(takeDesktopReturn(ANA)).toBeNull();
  });

  it('works without storage', () => {
    expect(() => rememberDesktopReturn('/d', null)).not.toThrow();
    expect(takeDesktopReturn(ANA, null)).toBeNull();
  });
});
