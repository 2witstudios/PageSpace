import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Another browser profile on the same machine, or a later visit: the module starts over. */
const visit = async () => {
  vi.resetModules();
  return (await import('../device-fingerprint')).getOrCreateDeviceId;
};

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('getOrCreateDeviceId', () => {
  it('gives two new browsers that look alike different ids', async () => {
    const first = (await visit())();
    localStorage.clear();
    const second = (await visit())();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThan(20);
  });

  it('answers the same id on every call and on later visits', async () => {
    const getId = await visit();
    const id = getId();
    expect([getId(), (await visit())()]).toEqual([id, id]);
  });

  it.each(['browser_device_id', 'deviceId'])('keeps the id an existing browser has under %s, as its device token is bound to it', async (key) => {
    localStorage.setItem(key, 'web_1x2y3z');
    expect((await visit())()).toBe('web_1x2y3z');
    expect(localStorage.getItem(key)).toBe('web_1x2y3z');
  });

  it('answers one id for as long as the page lives where nothing can be stored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = () => { throw new Error('blocked'); };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    const getId = await visit();
    expect(getId()).toBe(getId());
  });
});
