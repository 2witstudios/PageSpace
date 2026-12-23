/**
 * What the service worker may answer for. Its storage belongs to the browser and outlives a session, so only
 * the app's own public files may be in it; navigations stay with the browser (OAuth callbacks, custom schemes).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { classifyRequest, PUBLIC_STATIC_FILES } from '../../public/sw-router.js';

const get = (path: string, mode = 'cors') => classifyRequest({ mode, method: 'GET', url: `http://localhost${path}` });

describe('sw-router classifyRequest', () => {
  test.each([
    '/api/auth/me',
    '/api/drives',
    '/api/files/p1/view',
    '/api/avatar/u1/photo.png',
    '/api/drives/d1/avatar/icon.jpg',
    '/api/files/manifest.json',
  ])('given the API answer %s, should leave it to the browser', (path) => {
    expect(get(path)).toBe('not-intercepted');
  });

  test.each(['/', '/offline', '/d', '/d/d1/files/p1', '/d/d1?_rsc=abc', '/auth/signin'])(
    'given the page or its RSC payload %s, should leave it to the browser',
    (path) => {
      expect(get(path)).toBe('not-intercepted');
      expect(get(path, 'navigate')).toBe('not-intercepted');
    },
  );

  test.each(['/uploads/photo.png', '/someone.svg', '/_next/static/chunks/main.js', '/_next/image?url=x.png'])(
    'given %s, which is not on the list, should leave it to the browser whatever its extension',
    (path) => {
      expect(get(path, 'no-cors')).toBe('not-intercepted');
    },
  );

  test.each(PUBLIC_STATIC_FILES)('given the public file %s, should store it, but not own a navigation to it', (path) => {
    expect(existsSync(join(__dirname, '../../public', path)), 'a file the app ships').toBe(true);
    expect(get(path, 'no-cors')).toBe('cache-first');
    expect(get(path, 'navigate')).toBe('not-intercepted');
  });

  test('given a navigation to an OAuth callback, should leave the redirect to pagespace:// to the browser', () => {
    expect(get('/api/auth/google/callback?code=x', 'navigate')).toBe('not-intercepted');
  });

  test('given anything but a GET, should not intercept it', () => {
    expect(classifyRequest({ mode: 'cors', method: 'POST', url: 'http://localhost/manifest.json' })).toBe('not-intercepted');
  });
});
