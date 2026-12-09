// Guarda a tela para abrir rápido e sem rede (os dados sempre vêm do PC, ao vivo).
const CACHE = 'central-vmxfxek6e';
const FILES = ['./', 'index.html', 'styles.css', 'metrics.js', 'link.js', 'fallback.js', 'relay.js', 'clean.js', 'auto.js', 'ias.js', 'avatars.js', 'team.js', 'adapter.js', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Rede primeiro (pega versão nova), cache se estiver sem rede.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        const copy = r.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
