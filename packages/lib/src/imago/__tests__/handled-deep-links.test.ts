import { describe, it, expect } from 'vitest';
import { deepLinkKey, markDeepLinkHandled, wasDeepLinkHandled, HANDLED_DEEP_LINKS_KEY } from '../handled-deep-links';

const memoryStorage = () => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
};

const INVITE = '/invite/tok_a';
const MAGIC = '/auth/magic-link/ps_magic_secret';

describe('handled deep links', () => {
  it('given a routed link, should identify it by its page, without the query', () => {
    expect(deepLinkKey({ kind: 'route', path: `${MAGIC}?next=%2Fimago` })).toBe(MAGIC);
  });

  it('given a link for the browser, should identify it by its URL', () => {
    expect(deepLinkKey({ kind: 'external', url: 'https://pagespace.ai/a?b=1' })).toBe('https://pagespace.ai/a?b=1');
  });

  it('given a link nobody handled, should say so', () => {
    expect(wasDeepLinkHandled(memoryStorage(), INVITE)).toBe(false);
  });

  it('given a handled link, should remember it for the next document', () => {
    const storage = memoryStorage();
    markDeepLinkHandled(storage, INVITE);
    expect(wasDeepLinkHandled(storage, INVITE)).toBe(true);
    expect(wasDeepLinkHandled(storage, MAGIC)).toBe(false);
  });

  it('given a second link, should still remember the first (Android keeps returning the launch intent)', () => {
    const storage = memoryStorage();
    markDeepLinkHandled(storage, INVITE);
    markDeepLinkHandled(storage, MAGIC);
    expect(wasDeepLinkHandled(storage, INVITE)).toBe(true);
    expect(wasDeepLinkHandled(storage, MAGIC)).toBe(true);
  });

  it('given a sign-in link, should not leave its token in storage', () => {
    const storage = memoryStorage();
    markDeepLinkHandled(storage, MAGIC);
    expect(storage.getItem(HANDLED_DEEP_LINKS_KEY)).not.toContain('ps_magic_secret');
  });

  it.each(['not json', '{"a":1}', 'null'])('given a corrupt marker (%s), should treat the link as new and recover', (raw) => {
    const storage = memoryStorage();
    storage.setItem(HANDLED_DEEP_LINKS_KEY, raw);
    expect(wasDeepLinkHandled(storage, INVITE)).toBe(false);
    markDeepLinkHandled(storage, INVITE);
    expect(wasDeepLinkHandled(storage, INVITE)).toBe(true);
  });

  it('given no storage, or one that throws, should treat the link as new and not throw', () => {
    const broken = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    for (const storage of [null, broken]) {
      expect(() => markDeepLinkHandled(storage, INVITE)).not.toThrow();
      expect(wasDeepLinkHandled(storage, INVITE)).toBe(false);
    }
  });
});
