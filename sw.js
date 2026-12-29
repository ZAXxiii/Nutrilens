// NutriLens Web Push Service Worker
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let payload = { title: 'NutriLens Reminder', body: 'Time to log your meal or water!', url: './' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    }
  } catch (e) {
    if (event.data) payload.body = event.data.text();
  }

  const iconSvg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'%3E%3Crect width='128' height='128' rx='28' fill='%23059669'/%3E%3Cpath d='M36 48V38a6 6 0 0 1 6-6h10M92 48V38a6 6 0 0 0-6-6H76M36 80v10a6 6 0 0 0 6 6h10M92 80v10a6 6 0 0 1-6 6H76' stroke='%23fff' stroke-width='8' stroke-linecap='round' fill='none'/%3E%3Cline x1='30' y1='64' x2='98' y2='64' stroke='%23a7f3d0' stroke-width='8' stroke-linecap='round'/%3E%3C/svg%3E";

  event.waitUntil(
    self.registration.showNotification(payload.title || 'NutriLens', {
      body: payload.body || '',
      icon: iconSvg,
      badge: iconSvg,
      tag: payload.tag || 'nutrilens-reminder',
      renotify: true,
      data: { url: payload.url || './' }
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});