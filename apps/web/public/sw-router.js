/**
 * PageSpace service worker routing classifier.
 *
 * Pure decision function extracted from sw.js so it can be unit-tested
 * without faking FetchEvent. Consumed two ways:
 *   - In the service worker via importScripts('/sw-router.js'), which
 *     attaches classifyRequest to `self`.
 *   - In vitest via `import { classifyRequest } from '../../public/sw-router.js'`,
 *     which reads the CommonJS module.exports assignment below.
 *
 * The worker answers for a fixed list of public files and leaves everything else to the browser:
 *   1. Top-level navigations must stay browser-owned, so that OAuth callbacks and redirects to
 *      custom schemes like pagespace:// dispatch natively.
 *   2. An answer that can depend on who is signed in must never be stored. A list of what may be
 *      stored holds that for addresses added later, too; a file extension or path prefix does not
 *      (an avatar's address can end in .png).
 */

/** The app's own files in public/, the same for everyone. */
const PUBLIC_STATIC_FILES = [
  '/manifest.json',
  '/favicon.ico',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/apple-touch-icon.png',
  '/android-chrome-192x192.png',
  '/android-chrome-512x512.png',
];

/**
 * @param {{ mode: string, method: string, url: string }} input
 * @returns {'not-intercepted' | 'cache-first'}
 */
function classifyRequest(input) {
  const { mode, method, url } = input;
  if (method !== 'GET' || mode === 'navigate') return 'not-intercepted';

  // Base is only consulted by unit tests that pass relative-ish URLs;
  // production SW callers always pass absolute same-origin URLs.
  const { pathname } = new URL(url, 'http://localhost');
  return PUBLIC_STATIC_FILES.includes(pathname) ? 'cache-first' : 'not-intercepted';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { classifyRequest, PUBLIC_STATIC_FILES };
}
if (typeof self !== 'undefined') {
  self.classifyRequest = classifyRequest;
}
