// Endistotle self-destructing ServiceWorker.
//
// Purpose: replace a stuck/unwanted ServiceWorker on an origin YOU control.
// Deploy this file at the same URL+scope as the old worker (e.g. /sw.js).
// Browsers byte-compare the SW script on every navigation; serving this new
// body makes them install it, and it then tears itself (and its caches) down.
//
// This only affects its own origin/scope — same browser security boundary
// as the page tool. You cannot deploy it onto someone else's origin.

self.addEventListener('install', (event) => {
  // Don't wait for old clients to close.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 1. Delete every cache this origin owns.
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch (_) { /* ignore */ }

    // 2. Unregister self.
    try {
      await self.registration.unregister();
    } catch (_) { /* ignore */ }

    // 3. Take control of open pages and force-reload them so no controlled
    //    client is left talking to a dead worker.
    try {
      await self.clients.claim();
      const clients = await self.clients.matchAll({ type: 'window' });
      for (const client of clients) {
        try { client.navigate(client.url); } catch (_) { /* some clients disallow */ }
      }
    } catch (_) { /* ignore */ }
  })());
});

// Optional: the page tool posts this to active workers before unregistering.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'ENDISTOTLE_TERMINATE') {
    self.registration.unregister().catch(() => {});
  }
});

// Serve nothing from cache — pass every request straight to the network.
self.addEventListener('fetch', () => { /* no-op: default network behavior */ });
