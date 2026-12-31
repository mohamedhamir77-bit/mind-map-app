// Scoped to Quick Add only. Never cache API calls, credentials or task data.
const CACHE = 'quick-add-shell-v2';
const PAGE = new URL('./quick-add.html', self.location.href).href;
const SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll([
      new Request(PAGE, {cache:'reload'}),
      new Request(SDK, {mode:'cors', credentials:'omit', cache:'reload'})
    ]);
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('quick-add-shell-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.mode === 'navigate' && new URL(req.url).origin === new URL(PAGE).origin &&
      new URL(req.url).pathname === new URL(PAGE).pathname) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(req);
        if (response.ok) {
          await cache.put(PAGE, response.clone());
          return response;
        }
        return (await cache.match(PAGE)) || response;
      } catch {
        return (await cache.match(PAGE)) || Response.error();
      }
    })());
  } else if (req.url === SDK) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(SDK)) || fetch(req);
    })());
  }
});
