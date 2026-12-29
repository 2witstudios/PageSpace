// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

import { downloadFile } from '../download-file';

const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
const leaving = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  click.mockReset();
  document.body.innerHTML = '';
});

describe('downloadFile', () => {
  it('goes to the storage URL itself, never reading the file into the page', async () => {
    fetchWithAuth.mockResolvedValue(Response.json({ url: 'https://storage.test/file?signed' }));
    const fetched = vi.spyOn(globalThis, 'fetch');
    let went = '';
    click.mockImplementation(function (this: HTMLAnchorElement) { went = this.href; });

    await downloadFile('file-1', 'a b.mov');

    expect(fetchWithAuth.mock.calls[0][0]).toBe('/api/files/file-1/download?filename=a%20b.mov');
    expect(went).toBe('https://storage.test/file?signed');
    expect(fetched).not.toHaveBeenCalled();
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

  it('fails when the app gives no URL', async () => {
    fetchWithAuth.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(downloadFile('file-1')).rejects.toThrow('do not have access');
    expect(click).not.toHaveBeenCalled();
  });
});
