/* ImageX Service Worker: Web Push notifications + atomic App Shell cache for offline libraries.
 *
 * Security & Isolation Rules:
 * - NEVER cache /api/*, /ws/*, cross-origin requests, Range requests, or audio/video streams.
 * - /index.html is swapped ONLY after EVERY referenced /assets/* JS/CSS is confirmed 200 OK
 *   and cached; if any asset fails (e.g. 404 or timeout), the previous working shell is preserved
 *   and a broken install is rejected rather than replacing the active Service Worker.
 */

const APP_SHELL_CACHE = 'imagex-app-shell-v64';
const AUXILIARY_PRECACHE = ['/manifest.webmanifest', '/icon-192.png', '/app-icon.png'];
const SHELL_CACHE_PROGRESS_TYPE = 'IMAGEX_SHELL_CACHE_PROGRESS';

async function broadcastShellProgress(payload) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return;
  try {
    const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsList) {
      try {
        client.postMessage({ type: SHELL_CACHE_PROGRESS_TYPE, ...payload });
      } catch {
        // Ignore closed or unreachable clients.
      }
    }
  } catch {
    // Progress messaging must never abort atomic cache installation.
  }
}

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
    /^\/(?:app-icon(?:-1024)?\.png|apple-touch-icon\.png|favicon(?:-\d+x\d+)?\.(?:png|ico|svg))$/i.test(url.pathname)
  );
}

function extractShellAssetUrls(htmlText) {
  const urls = new Set();
  const re = /(?:src|href)=["'](\/assets\/[^"']+)["']/gi;
  let match;
  while ((match = re.exec(htmlText)) !== null) {
    if (match[1]) urls.add(match[1]);
  }
  return Array.from(urls);
}

async function fetchWithTimeout(request, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(request);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function refreshShellFromNetwork(cache) {
  const networkRes = await fetchWithTimeout(new Request('/index.html', { cache: 'no-cache' }), 3500);
  if (networkRes?.status === 401 || networkRes?.status === 403) return networkRes;
  if (!networkRes || !networkRes.ok) {
    throw new Error(`shell_html_status_${networkRes ? networkRes.status : 'error'}`);
  }
  const htmlText = await networkRes.clone().text();
  const assetPaths = extractShellAssetUrls(htmlText);
  if (!assetPaths.some(path => /\.js(?:\?|$)/.test(path))) throw new Error('shell_script_missing');

  // Check which assets actually need downloading so already-cached launches emit zero noise
  const presence = await Promise.all(
    assetPaths.map(async (assetPath) => ({
      assetPath,
      existing: await cache.match(assetPath),
    })),
  );
  const totalAssets = assetPaths.length;
  let loadedAssets = presence.filter((entry) => Boolean(entry.existing)).length;
  const missingEntries = presence.filter((entry) => !entry.existing);
  const shouldReport = missingEntries.length > 0;
  if (shouldReport) {
    void broadcastShellProgress({ phase: 'caching', loaded: loadedAssets, total: totalAssets });
  }

  // Fetch and validate EVERY referenced /assets/* file BEFORE writing /index.html to cache
  let fetchedAssets;
  try {
    fetchedAssets = await Promise.all(
      missingEntries.map(async ({ assetPath }) => {
        const assetRes = await fetchWithTimeout(new Request(assetPath), 5000);
        const contentType = assetRes?.headers?.get('Content-Type') || '';
        if (!assetRes || assetRes.status !== 200 || contentType.includes('text/html')) {
          throw new Error(`shell_asset_failed:${assetPath}:${assetRes ? assetRes.status : 'error'}`);
        }
        loadedAssets += 1;
        if (shouldReport && loadedAssets < totalAssets) {
          void broadcastShellProgress({ phase: 'caching', loaded: loadedAssets, total: totalAssets });
        }
        return { assetPath, response: assetRes };
      }),
    );
  } catch (err) {
    if (shouldReport) {
      void broadcastShellProgress({ phase: 'error', loaded: loadedAssets, total: totalAssets });
    }
    throw err;
  }

  try {
    for (const item of fetchedAssets) {
      if (item.response) {
        await cache.put(item.assetPath, item.response.clone());
      }
    }
    await cache.put('/index.html', networkRes.clone());
    await cache.put('/', networkRes.clone());
  } catch (err) {
    if (shouldReport) {
      void broadcastShellProgress({ phase: 'error', loaded: loadedAssets, total: totalAssets });
    }
    throw err;
  }
  if (shouldReport) {
    void broadcastShellProgress({ phase: 'ready', loaded: totalAssets, total: totalAssets });
  }
  return networkRes;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_SHELL_CACHE).then(async (cache) => {
      // Auxiliary icons/manifest are best-effort; core HTML + /assets/* MUST succeed atomically
      await Promise.allSettled(
        AUXILIARY_PRECACHE.map((path) =>
          fetchWithTimeout(new Request(path, { cache: 'no-cache' }), 3500).then((res) => {
            if (res && res.ok) return cache.put(path, res);
            return undefined;
          }),
        ),
      );
      const shell = await refreshShellFromNetwork(cache);
      if (!shell.ok) throw new Error(`shell_html_status_${shell.status}`);
      await self.skipWaiting();
    }),
  );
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

  // Navigation HTML: network-first with bounded 1.5s timeout so fresh builds load immediately
  // online, while Wi-Fi ON + PC OFF falls back quickly to the cached App Shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      caches.open(APP_SHELL_CACHE).then(async (cache) => {
        const refreshPromise = refreshShellFromNetwork(cache);
        let navTimerId;
        try {
          const fresh = await Promise.race([
            refreshPromise,
            new Promise((_, reject) => {
              navTimerId = setTimeout(() => reject(new Error('nav_timeout')), 1500);
            }),
          ]);
          clearTimeout(navTimerId);
          if (fresh) return fresh;
        } catch {
          clearTimeout(navTimerId);
          // Offline or slow local server -> fall back immediately to cached App Shell
        }
        const cached = (await cache.match('/index.html')) || (await cache.match('/'));
        if (cached) {
          event.waitUntil(refreshPromise.catch(() => undefined));
          return cached;
        }
        return fetch(request);
      }),
    );
    return;
  }

  // Static build assets (/assets/*, manifest, icons, fonts): cache-first with bounded background refresh
  if (isStaticShellAsset(url)) {
    event.respondWith(
      caches.open(APP_SHELL_CACHE).then(async (cache) => {
        const isSafeAssetResp = (res) => {
          if (!res || res.status !== 200) return false;
          if (url.pathname.startsWith('/assets/')) {
            const ct = (res.headers && res.headers.get('Content-Type')) || '';
            if (ct.includes('text/html')) return false;
          }
          return true;
        };
        const cached = await cache.match(request);
        if (cached) {
          event.waitUntil(
            fetchWithTimeout(request, 3500)
              .then((res) => {
                if (isSafeAssetResp(res)) return cache.put(request, res.clone());
                return undefined;
              })
              .catch(() => undefined),
          );
          return cached;
        }
        const res = await fetch(request);
        if (isSafeAssetResp(res)) {
          cache.put(request, res.clone()).catch(() => undefined);
        }
        return res;
      }),
    );
  }
});

function normalizeTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '/#/';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('#/')) return `/${trimmed}`;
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
    image: '',
    timestamp: Date.now(),
    badgeCount: undefined,
    watchUrl: '',
    creatorUrl: '',
    creatorName: '',
    creatorAvatarUrl: '',
    thumbnailUrl: '',
    contentKind: '',
    sourceId: '',
    itemTitle: '',
    musicRoute: '',
    settingsSection: '',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        const strField = (val) => (typeof val === 'string' && val.trim() ? val.trim() : '');
        const parsedTimestamp =
          typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
            ? parsed.timestamp
            : Date.now();
        const parsedBadge =
          typeof parsed.badgeCount === 'number' && Number.isFinite(parsed.badgeCount) && parsed.badgeCount >= 0
            ? Math.floor(parsed.badgeCount)
            : undefined;
        payload = {
          title: strField(parsed.title) || 'ImageX',
          body: typeof parsed.body === 'string' ? parsed.body : payload.body,
          tag: strField(parsed.tag) || payload.tag,
          url: normalizeTargetUrl(parsed.url),
          image: strField(parsed.image),
          timestamp: parsedTimestamp,
          badgeCount: parsedBadge,
          watchUrl: strField(parsed.watchUrl),
          creatorUrl: strField(parsed.creatorUrl),
          creatorName: strField(parsed.creatorName),
          creatorAvatarUrl: strField(parsed.creatorAvatarUrl),
          thumbnailUrl: strField(parsed.thumbnailUrl),
          contentKind: strField(parsed.contentKind),
          sourceId: strField(parsed.sourceId),
          itemTitle: strField(parsed.itemTitle),
          musicRoute: strField(parsed.musicRoute),
          settingsSection: strField(parsed.settingsSection),
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const notificationData = { url: payload.url };
  if (payload.watchUrl) notificationData.watchUrl = payload.watchUrl;
  if (payload.creatorUrl) notificationData.creatorUrl = payload.creatorUrl;
  if (payload.creatorName) notificationData.creatorName = payload.creatorName;
  if (payload.creatorAvatarUrl) notificationData.creatorAvatarUrl = payload.creatorAvatarUrl;
  if (payload.thumbnailUrl) notificationData.thumbnailUrl = payload.thumbnailUrl;
  if (payload.contentKind) notificationData.contentKind = payload.contentKind;
  if (payload.sourceId) notificationData.sourceId = payload.sourceId;
  if (payload.itemTitle) notificationData.itemTitle = payload.itemTitle;
  if (payload.title && payload.title !== 'ImageX') notificationData.title = payload.title;
  if (payload.musicRoute) notificationData.musicRoute = payload.musicRoute;
  if (payload.settingsSection) notificationData.settingsSection = payload.settingsSection;

  const notificationOptions = {
    body: payload.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag,
    renotify: true,
    timestamp: payload.timestamp,
    data: notificationData,
  };
  if (payload.image) {
    notificationOptions.image = payload.image;
  }

  event.waitUntil(
    Promise.resolve()
      .then(() => {
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.setAppBadge === 'function') {
            return payload.badgeCount !== undefined
              ? navigator.setAppBadge(payload.badgeCount)
              : navigator.setAppBadge();
          }
        } catch {
          // App Badging API is optional and may throw on unsupported platforms.
        }
        return undefined;
      })
      .catch(() => undefined)
      .then(() => self.registration.showNotification(payload.title, notificationOptions)),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawData = event.notification?.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : {};
  const targetUrl = normalizeTargetUrl(rawData.url);
  const fullUrl = new URL(targetUrl, self.location.origin).href;
  const navMessage = {
    type: 'IMAGEX_NOTIFICATION_NAVIGATE',
    url: targetUrl,
  };
  for (const key of [
    'watchUrl',
    'creatorUrl',
    'creatorName',
    'creatorAvatarUrl',
    'thumbnailUrl',
    'contentKind',
    'sourceId',
    'itemTitle',
    'title',
    'musicRoute',
    'settingsSection',
  ]) {
    if (typeof rawData[key] === 'string' && rawData[key].trim()) {
      navMessage[key] = rawData[key].trim();
    }
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url && client.url.startsWith(self.location.origin)) {
          return client
            .focus()
            .then((focused) => {
              const targetClient = focused || client;
              try {
                if (targetClient && typeof targetClient.postMessage === 'function') {
                  targetClient.postMessage(navMessage);
                }
              } catch {
                // Ignore unreachable client postMessage errors.
              }
              return targetClient;
            })
            .catch(() => {
              try {
                if (typeof client.postMessage === 'function') {
                  client.postMessage(navMessage);
                }
              } catch {
                // Ignore unreachable client postMessage errors.
              }
              return client;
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
