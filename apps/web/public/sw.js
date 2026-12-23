/**
 * PageSpace has no service worker any more. This file removes the one a browser may still have.
 *
 * Nothing registers it. A browser that installed an earlier version keeps it, and asks this address
 * for an update when it opens the app, so keep serving this file, without a session. The root
 * layouts remove the worker as well (src/lib/remove-service-worker.ts), usually sooner.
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
