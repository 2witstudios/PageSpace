// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildDesktopExchangeDeepLink,
  desktopExchangeDeepLink,
  desktopExchangePath,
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

  it('omits state when none is provided (web / older desktop builds)', () => {
    expect(buildDesktopExchangeDeepLink('abc123')).not.toContain('state=');
    expect(buildDesktopExchangeDeepLink('abc123', null)).not.toContain('state=');
    expect(buildDesktopExchangeDeepLink('abc123', '')).not.toContain('state=');
  });

  it('forwards the desktop-instance state for exact-match binding (L9)', () => {
    const url = buildDesktopExchangeDeepLink('abc123', 'deadbeef');
    expect(url).toContain('state=deadbeef');
    expect(url).toContain('code=abc123');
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
  const withBeginExchange = (beginExchange: () => Promise<string>) =>
    Object.defineProperty(window, 'electron', { configurable: true, value: { auth: { beginExchange } } });

  it('carries the state of the flow this desktop instance began', async () => {
    withBeginExchange(vi.fn().mockResolvedValue('state-1'));
    expect(await desktopExchangeDeepLink('abc')).toContain('state=state-1');
  });

  it('carries none in a browser, or when the flow could not begin', async () => {
    expect(await desktopExchangeDeepLink('abc')).not.toContain('state=');
    withBeginExchange(vi.fn().mockRejectedValue(new Error('ipc')));
    expect(await desktopExchangeDeepLink('abc')).not.toContain('state=');
  });
});
