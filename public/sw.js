// Service worker. It only exists so the app can be installed and always runs the latest deploy (there are no notifications).
// v3: never caches the app. On activate it wipes every cache left behind by older versions of this site
// (e.g. the old "e-browser-v1" shell) so every device always runs the latest deploy.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
);

// Browsers only offer "Install app" when the worker has a fetch handler. This one never caches:
// page loads go straight to the network, so every device always gets the latest deploy.
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request));
});
