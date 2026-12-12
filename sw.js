/* TrailDash service worker: app disponibile offline */
const APP_CACHE = 'td-app-v3';
const TILE_CACHE = 'td-tiles-v1';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'lib/leaflet.js', 'lib/leaflet.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== APP_CACHE && k !== TILE_CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    // prima la cache, poi aggiorna in sottofondo quando c'è rete
    e.respondWith(caches.open(APP_CACHE).then(async (c) => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then((r) => { if (r && r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || (req.mode === 'navigate' ? c.match('index.html') : Response.error());
    }));
    return;
  }
  if (/\/\d+\/\d+\/\d+\.(png|jpg|jpeg|webp)/.test(url.pathname)) {
    e.respondWith(caches.open(TILE_CACHE).then(async (c) => (await c.match(req.url)) || fetch(req).catch(() => Response.error())));
  }
});
