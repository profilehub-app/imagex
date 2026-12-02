/* ImageX Service Worker: Web Push notifications + strict static App Shell cache for offline Music Lab.
 *
 * Security & Isolation Rules:
 * - NEVER cache /api/*, /ws/*, cross-origin requests, Range requests, or audio/video streams.
 * - Cache ONLY static build assets (/, /index.html, /assets/*, manifest, icons, fonts) so the PWA
 *   can reopen and play IndexedDB offline tracks even when the PC/backend is powered off.
 */

const APP_SHELL_CACHE = 'imagex-app-shell-v1';
const APP_SHELL_PRECACHE = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png'];

function shouldBypassCache(request, url) {
  if (!request || request.method !== 'GET') return true;
  if (url.origin !== self.location.origin) return true;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return true;
  if (request.headers && request.headers.has('range')) return true;
  if (request.destination === 'audio' || request.destination === 'video') return true;
  return false;
}

function isStaticShellAsset(url) {
  if (url.pathname.startsWith('/assets/')) return true;
  return (
    url.pathname === '/' ||
    url.pathname === '/index.html' ||
    url.pathname === '/manifest.webmanifest' ||
    /^\/icon-\d+\.png$/i.test(url.pathname) ||
    /\.(?:woff2?|ttf|svg|png|ico)$/i.test(url.pathname)
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_SHELL_CACHE)
      .then((cache) =>
        Promise.allSettled(
          APP_SHELL_PRECACHE.map((path) =>
            fetch(path, { cache: 'no-cache' }).then((res) => {
              if (res && res.ok) return cache.put(path, res);
              return undefined;
            }),
          ),
        ),
      )
      .catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('imagex-app-shell-') && key !== APP_SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (shouldBypassCache(request, url)) {
    return;
  }

  // Navigation HTML: network-first, falling back to cached /index.html when offline/PC off
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const copy = networkRes.clone();
            caches.open(APP_SHELL_CACHE).then((cache) => cache.put('/index.html', copy)).catch(() => undefined);
          }
          return networkRes;
        })
        .catch(async () => {
          const cache = await caches.open(APP_SHELL_CACHE);
          return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
        }),
    );
    return;
  }

  // Static build assets (/assets/*, manifest, icons, fonts): cache-first with background refresh
  if (isStaticShellAsset(url)) {
    event.respondWith(
      caches.open(APP_SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then((res) => {
            if (res && res.ok) {
              cache.put(request, res.clone()).catch(() => undefined);
            }
            return res;
          })
          .catch(() => cached || Response.error());

        return cached || networkPromise;
      }),
    );
  }
});

function normalizeTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '/#/';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/')) return trimmed;
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin === self.location.origin) {
      return `${resolved.pathname}${resolved.search}${resolved.hash}`;
    }
  } catch {
    // Ignore invalid URLs and fall back to app root.
  }
  return '/#/';
}

self.addEventListener('push', (event) => {
  let payload = {
    title: 'ImageX',
    body: 'New notification in ImageX',
    tag: 'imagex-notification',
    url: '/#/',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : 'ImageX',
          body: typeof parsed.body === 'string' ? parsed.body : payload.body,
          tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag : payload.tag,
          url: normalizeTargetUrl(parsed.url),
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: payload.tag,
      data: { url: payload.url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = normalizeTargetUrl(event.notification?.data?.url);
  const fullUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url && client.url.startsWith(self.location.origin)) {
          return client.focus().then((focused) => {
            if (focused && typeof focused.navigate === 'function') {
              return focused.navigate(fullUrl).catch(() => focused);
            }
            return focused;
          });
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(fullUrl);
      }
      return undefined;
    }),
  );
});
