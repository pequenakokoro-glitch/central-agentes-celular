// Guarda a tela para abrir rápido e sem rede (os dados sempre vêm do PC, ao vivo).
const CACHE = 'central-vmxg0m5q5';
const FILES = ['./', 'index.html', 'styles.css', 'metrics.js', 'link.js', 'fallback.js', 'relay.js', 'clean.js', 'auto.js', 'ias.js', 'avatars.js', 'team.js', 'adapter.js', 'app.js', 'manifest.webmanifest', 'icon-v2-192.png', 'icon-v2-512.png', 'badge-96.png', 'icon.svg'];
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

// Aviso que o PC mandou por Web Push (chega mesmo com a Central do celular fechada).
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = { body: e.data ? e.data.text() : '' };
  }
  e.waitUntil(self.registration.showNotification(d.title || 'Central dos Agentes', { body: d.body || '', icon: 'icon-v2-192.png', badge: 'badge-96.png', tag: d.tag || 'central', renotify: true, timestamp: d.at || Date.now(), vibrate: [120, 60, 120] }));
});
// Tocar na notificação abre a Central do celular (ou traz para a frente).
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => c.url.startsWith(self.registration.scope));
      return open ? open.focus() : self.clients.openWindow('./');
    }),
  );
});
