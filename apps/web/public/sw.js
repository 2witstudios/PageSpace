/**
 * PageSpace Service Worker
 *
 * Stores the app's own public icons and manifest, and nothing else. This storage belongs to the
 * browser, not to an account, and outlives a session, so no answer that can depend on who is signed
 * in (API answers, pages, RSC payloads, uploaded files, avatars) may enter it.
 *
 * What may is decided by classifyRequest in sw-router.js, tested in isolation.
 */

// The version makes the browser fetch the router with a changed worker, not reuse a stored one.
importScripts('/sw-router.js?v=4');

// The page's own cleanup (app/(classic)/layout.tsx) names this too.
const STATIC_CACHE_NAME = 'pagespace-static-v4';

self.addEventListener('install', () => {
  // Replace the worker before it at once, not when its last tab closes.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== STATIC_CACHE_NAME).map((name) => caches.delete(name)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (new URL(request.url).origin !== self.location.origin) return;

  const classification = self.classifyRequest({ mode: request.mode, method: request.method, url: request.url });

  // Returning without event.respondWith hands the request back to the browser. That is not the same
  // as event.respondWith(fetch(request)): that would move redirect following into the fetch API,
  // which cannot dispatch to custom schemes like pagespace:// and would break desktop OAuth.
  if (classification !== 'cache-first') return;
  event.respondWith(cacheFirst(request));
});

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  // A redirect here leads to a page, such as sign-in, not to the file.
  if (response.ok && !response.redirected) await cache.put(request, response.clone());
  return response;
}
