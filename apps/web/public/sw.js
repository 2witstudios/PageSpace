/**
 * PageSpace has no service worker any more. This file removes the one a browser may still have.
 *
 * Nothing registers it. A browser that installed an earlier version keeps it, and asks this address
 * for an update when it opens the app, so keep serving this file: without it, or behind a redirect
 * to sign-in, such a browser would run its old worker for good.
 */

self.addEventListener('install', () => {
  // Replace the worker before it at once, not when its last tab closes.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.map((name) => caches.delete(name)));
      await self.registration.unregister();
    })()
  );
});
