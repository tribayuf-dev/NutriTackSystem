// NutriTrack Service Worker (PWA Offline Shell + 24/7 Background Web Push Service)
// Handles offline app-shell fallback as well as background push notifications on Lock Screen & Dynamic Island.

const SW_VERSION = 'nutritrack-sw-v3.0';
const SHELL_CACHE = 'nutritrack-shell-v3';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest?v=20261213',
  '/icon-192.png?v=20261213',
  '/icon-512.png?v=20261213',
  '/favicon.png?v=20261213',
  '/apple-touch-icon.png?v=20261213',
  '/nutribot-avatar.png',
  '/splash-clean.jpg?v=20261121_userimg',
  '/splash-screen.jpg?v=20261121_userimg'
];

// 1. Install & Activate Lifecycle (precache shell & clean old caches)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => {
        console.log('[SW] NutriTrack Service Worker activated:', SW_VERSION);
      })
  );
});

// 1b. Network-First for HTML/navigation (always fresh online, opens safely offline!), never cache /api/*
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(SHELL_CACHE).then((c) => {
              c.put('/', copy.clone()).catch(() => {});
              c.put('/index.html', copy).catch(() => {});
            }).catch(() => {});
          }
          return resp;
        })
        .catch(async () => {
          const cached = await caches.match('/') || await caches.match('/index.html');
          return cached || Response.error();
        })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req).then((resp) => {
        if (resp && resp.ok && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return resp;
      }).catch(() => cached);
      return cached || net;
    })
  );
});

// 2. Background Push Event (Wakes up even when phone is locked or app is closed)
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'NutriTrack 🥗', body: event.data.text() };
    }
  }

  const title = data.title || 'NutriTrack 🥗';
  const options = {
    body: data.body || 'Pengingat nutrisi & hidrasi harian untukmu.',
    icon: data.icon || '/icon-192.png?v=20261213',
    badge: data.badge || '/icon-192.png?v=20261213',
    tag: data.tag || ('nutritrack_' + Date.now()),
    renotify: true,
    vibrate: [200, 100, 200, 100, 250],
    data: {
      url: data.url || '/',
      date: new Date().toISOString()
    }
  };

  event.waitUntil(
    self.registration.showNotification(title, options)
  );
});

// 3. Notification Click Interaction (Focuses existing PWA or opens target route)
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      const fullTarget = new URL(targetUrl, self.location.origin).href;
      for (const client of clientList) {
        if ('focus' in client && client.url.startsWith(self.location.origin)) {
          if (targetUrl && targetUrl !== '/' && 'navigate' in client) {
            return client.navigate(fullTarget).then(() => client.focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(fullTarget);
      }
    })
  );
});
