import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, test, expect, vi } from 'vitest';
import { classifyRequest } from '../../public/sw-router.js';

const ORIGIN = 'https://app.example';
const read = (path: string) => readFileSync(join(__dirname, '..', '..', path), 'utf8');

/** Runs public/sw.js as the browser would, over a Cache Storage already holding `stored`. */
function worker(stored: Record<string, string[]> = {}, answer: (url: string) => Partial<Response> = () => ({})) {
  const storage = new Map(Object.entries(stored).map(([name, urls]) => [name, new Map(urls.map((url) => [url, 'stored']))]));
  const caches = {
    keys: async () => [...storage.keys()],
    delete: async (name: string) => storage.delete(name),
    open: async (name: string) => {
      if (!storage.has(name)) storage.set(name, new Map());
      const entries = storage.get(name)!;
      return {
        match: async (request: { url: string }) => entries.get(request.url),
        put: async (request: { url: string }) => void entries.set(request.url, 'stored'),
      };
    },
  };
  const handlers: Record<string, (event: unknown) => void> = {};
  const self = {
    location: { origin: ORIGIN },
    classifyRequest,
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => {}) },
    addEventListener: (type: string, handler: (event: unknown) => void) => void (handlers[type] = handler),
  };
  const fetch = vi.fn(async (request: { url: string }) => ({ ok: true, redirected: false, clone: () => 'copy', ...answer(request.url) }));
  runInNewContext(read('public/sw.js'), { self, caches, fetch, URL, importScripts: () => {} });

  return {
    self,
    fetch,
    entries: () => Object.fromEntries([...storage].map(([name, entries]) => [name, [...entries.keys()]])),
    fire: async (type: string, event: Record<string, unknown> = {}) => {
      const waits: unknown[] = [];
      const respondWith = vi.fn((response: unknown) => void waits.push(response));
      handlers[type]({ ...event, waitUntil: (wait: unknown) => void waits.push(wait), respondWith });
      await Promise.all(waits);
      return respondWith;
    },
    request: (path: string, mode = 'cors') => ({ request: { url: path.startsWith('http') ? path : ORIGIN + path, method: 'GET', mode } }),
  };
}

describe('service worker', () => {
  test('given an earlier worker with stored answers, should take over at once and delete everything it stored', async () => {
    const sw = worker({ 'pagespace-v3': [`${ORIGIN}/api/drives`, `${ORIGIN}/`], 'pagespace-static-v3': [`${ORIGIN}/api/avatar/u1/a.png`] });
    await sw.fire('install');
    await sw.fire('activate');
    expect(sw.self.skipWaiting).toHaveBeenCalled();
    expect(sw.self.clients.claim).toHaveBeenCalled();
    expect(sw.entries()).toEqual({});
  });

  test('given API answers, pages and uploaded files, should neither answer for them nor store them', async () => {
    const sw = worker();
    for (const path of ['/api/drives', '/api/avatar/u1/a.png', '/d/d1?_rsc=1', '/', 'https://files.example/favicon.ico']) {
      expect(await sw.fire('fetch', sw.request(path))).not.toHaveBeenCalled();
    }
    expect(sw.fetch).not.toHaveBeenCalled();
    expect(sw.entries()).toEqual({});
  });

  test('given a public file, should fetch it once and then answer from storage', async () => {
    const sw = worker();
    await sw.fire('fetch', sw.request('/manifest.json'));
    await sw.fire('fetch', sw.request('/manifest.json'));
    expect(sw.fetch).toHaveBeenCalledTimes(1);
    expect(sw.entries()).toEqual({ 'pagespace-static-v4': [`${ORIGIN}/manifest.json`] });
  });

  test.each([{ redirected: true }, { ok: false }])('given a public file answered with %o, should not store it', async (answer) => {
    const sw = worker({}, () => answer);
    await sw.fire('fetch', sw.request('/manifest.json'));
    expect(sw.entries()).toEqual({ 'pagespace-static-v4': [] });
  });

  test("should keep the same cache as the page's own cleanup", () => {
    const name = /STATIC_CACHE_NAME = '([^']+)'/.exec(read('public/sw.js'))![1];
    expect(read('src/app/(classic)/layout.tsx')).toContain(`name !== '${name}'`);
  });
});
