// Service worker for Baozi Downloader V5.
// Bump CACHE_NAME whenever index.html or any precached asset changes, so old
// UI files are not served from a stale cache after a Netlify deploy.
const CACHE_NAME = 'baozi-v21';
const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/assets/tokens.css',
  '/assets/styles.css',
  '/assets/theme-init.js',
  '/assets/analytics.js',
  '/assets/core.js',
  '/assets/app.js',
  '/assets/favicon.ico',
  '/assets/favicon-16x16.png',
  '/assets/favicon-32x32.png',
  '/assets/apple-touch-icon.png',
  '/assets/logo-bd.png',
  '/assets/android-chrome-192x192.png',
  '/assets/android-chrome-512x512.png',
  // Template images are JPEG, not PNG.
  '/banners/banner_690.jpg',
  '/banners/banner_800.jpg',
  '/banners/banner_1280.jpg',
  '/banners/banner_2000.jpg',
  // opencv/opencv.js is deliberately NOT precached (large WASM bundle); it is
  // cached on demand by the network-first branch below.
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];

// Never intercept analytics/webhook traffic or the fresh, per-request image
// bytes coming back through the proxy.
function shouldBypass(urlString) {
  let hostname;
  try {
    hostname = new URL(urlString).hostname.toLowerCase();
  } catch (_) {
    return false;
  }
  if (['googletagmanager.com', 'google-analytics.com', 'discord.com'].some(h => hostname === h || hostname.endsWith('.' + h))) {
    return true;
  }
  if (hostname.includes('corsproxy.')) return true;
  return ['baozimh.com', 'baozicdn.com', 'bzcdn.net', 'bzmgapp.com'].some(
    suffix => hostname === suffix || hostname.endsWith('.' + suffix)
  );
}

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => Promise.all(
      PRECACHE_ASSETS.map(url =>
        cache.add(new Request(url, { mode: url.startsWith('http') ? 'cors' : 'same-origin' }))
          .catch(err => console.warn('[SW] Failed to precache:', url, err))
      )
    ))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(names.filter(name => name !== CACHE_NAME).map(name => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const url = event.request.url;
  if (shouldBypass(url)) return;

  // OpenCV.js is large and may come from a CDN fallback; prefer the network
  // and keep a runtime copy for offline use.
  if (url.includes('opencv.js')) {
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (response.ok && response.type !== 'opaque') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Documents go network-first: a deploy must not leave visitors on an old UI.
  const isDocument = event.request.mode === 'navigate' ||
    (event.request.headers.get('accept') || '').includes('text/html');
  if (isDocument) {
    event.respondWith(
      fetch(event.request)
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(event.request).then(cached => cached || caches.match('/index.html')))
    );
    return;
  }

  // Static assets: stale-while-revalidate.
  event.respondWith(
    caches.match(event.request).then(cached => {
      const network = fetch(event.request)
        .then(response => {
          if (response.ok && response.type !== 'opaque') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
