// NutriTrack Service Worker (PWA & 24/7 Background Web Push Service)
// Handles background push notifications on Lock Screen & Dynamic Island
// even when the phone is locked or the app/browser is completely closed.

const SW_VERSION = 'nutritrack-sw-v2.1';

// 1. Install & Activate Lifecycle
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    self.clients.claim().then(() => {
      console.log('[SW] NutriTrack Service Worker activated:', SW_VERSION);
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
