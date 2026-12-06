'use strict';
const CACHE = 'shipping-shell-v26';
const SHELL = ['/', '/index.html', '/assets/styles.css?v=27', '/assets/calc.js?v=27', '/assets/app.js?v=27'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window' }).then(clients => clients.forEach(c => c.postMessage({ type: 'sw-updated', cache: CACHE }))))
  );
});
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return; // API: شبكة فقط؛ البيانات الأوفلاين في IndexedDB
  event.respondWith(
    fetch(event.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(cache => cache.put(event.request, copy));
      return res;
    }).catch(() => caches.match(event.request).then(hit => hit || caches.match('/index.html')))
  );
});
