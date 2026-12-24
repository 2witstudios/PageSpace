// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildDesktopExchangeDeepLink,
  desktopExchangeDeepLink,
  desktopExchangePath,
  mayFinishDesktopExchange,
  parseDesktopExchange,
} from '../desktop-exchange';
import { authHomePath } from '@/lib/imago/auth-home';

afterEach(() => {
  Reflect.deleteProperty(window, 'electron');
});

describe('buildDesktopExchangeDeepLink', () => {
  it('builds a pagespace:// deep link with the exchange code', () => {
    const url = buildDesktopExchangeDeepLink('abc123');
    expect(url).toContain('pagespace://auth-exchange');
    expect(url).toContain('code=abc123');
    expect(url).toContain('provider=magic-link');
  });

  it('carries the code alone', () => {
    expect(buildDesktopExchangeDeepLink('abc123')).not.toContain('state=');
  });
});

describe('the edge page address', () => {
  const searchOf = (path: string) => new URL(path, 'http://localhost').search;

  it('round-trips the code and a next path that has its own query', () => {
    const path = desktopExchangePath('a+b/c', '/imago/d1?auth=success&welcome=true');
    expect(path.startsWith('/auth/desktop-exchange?')).toBe(true);
    expect(parseDesktopExchange(searchOf(path))).toEqual({ code: 'a+b/c', next: '/imago/d1?auth=success&welcome=true' });
  });

  it.each(['//evil.com', 'https://evil.com/x', 'javascript:alert(1)'])('never continues to %s', (next) => {
    expect(parseDesktopExchange(searchOf(desktopExchangePath('c', next))).next).toBe(authHomePath());
  });

  it('has no code when the parameter is missing or empty', () => {
    expect(parseDesktopExchange('')).toEqual({ code: null, next: authHomePath() });
    expect(parseDesktopExchange('?code=').code).toBeNull();
  });
});

describe('desktopExchangeDeepLink', () => {
  it('carries the exchange code', () => {
    const url = desktopExchangeDeepLink('abc');
    expect(url).toContain('code=abc');
    expect(url).not.toContain('state=');
  });
});

describe('mayFinishDesktopExchange', () => {
  it('finishes in the system browser', () => {
    expect(mayFinishDesktopExchange(false)).toBe(true);
  });

  it('does not finish inside the desktop app', () => {
    expect(mayFinishDesktopExchange(true)).toBe(false);
  });
});
