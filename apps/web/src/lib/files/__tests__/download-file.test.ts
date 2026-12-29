// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import { downloadFile } from '../download-file';

const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
const leaving = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

const storage = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', storage);
  storage.mockReset().mockImplementation(async () => new Response('bytes'));
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  click.mockReset();
  document.body.innerHTML = '';
});

describe('downloadFile', () => {
  it('goes to the storage URL itself, never reading the file into the page', async () => {
    fetchWithAuth.mockResolvedValue(Response.json({ url: 'https://storage.test/file?signed' }));
    let went = '';
    click.mockImplementation(function (this: HTMLAnchorElement) { went = this.href; });

    await downloadFile('file-1', 'a b.mov');

    expect(fetchWithAuth.mock.calls[0][0]).toBe('/api/files/file-1/download?filename=a%20b.mov');
    expect(went).toBe('https://storage.test/file?signed');
    // Asked whether it is there, then left.
    expect(storage).toHaveBeenCalledTimes(1);
    expect(storage.mock.calls[0][1].signal.aborted).toBe(true);
    expect(document.querySelector('a')).toBeNull();
  });

  it('does not make the browser ask whether to leave, and asks again afterwards', async () => {
    fetchWithAuth.mockResolvedValue(Response.json({ url: 'https://storage.test/file' }));
    const ask = (event: Event) => event.preventDefault();
    window.addEventListener('beforeunload', ask);
    click.mockImplementation(() => undefined);

    await downloadFile('file-1');
    expect(leaving()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(leaving()).toBe(false);
    window.removeEventListener('beforeunload', ask);
  });

  it.each([
    ['refuses it', () => Promise.resolve(new Response('<Error/>', { status: 403 }))],
    ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('stays on the page when storage %s', async (_how, answer) => {
    fetchWithAuth.mockResolvedValue(Response.json({ url: 'https://storage.test/file' }));
    storage.mockImplementation(answer);
    await expect(downloadFile('file-1')).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it('fails when the app gives no URL', async () => {
    fetchWithAuth.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(downloadFile('file-1')).rejects.toThrow('do not have access');
    expect(click).not.toHaveBeenCalled();
  });
});
