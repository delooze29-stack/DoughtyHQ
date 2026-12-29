// Doughty HQ service worker: makes the app open fast and work offline.
const CACHE = 'dhq-v180';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './icon-180.png', './badge-96.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // leave Firebase alone
  if (e.request.mode === 'navigate') {
    // Always try for the newest page, fall back to the saved one offline
    e.respondWith(
      fetch(e.request)
        .then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); return r; })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});

// alerts sent from the Doughty HQ server (arrive even when the app is closed)
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Doughty HQ', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Doughty HQ', { body: d.body || '', icon: 'icon-192.png', badge: 'badge-96.png', tag: (d.tag || 'dhq') + '-' + Date.now(), data: { go: d.go || '' } }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const go = e.notification.data?.go || '';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
      if (cs.length) { cs[0].postMessage({ go }); return cs[0].focus(); }
      return self.clients.openWindow('./' + (go ? '#go=' + encodeURIComponent(go) : ''));
    })
  );
});
