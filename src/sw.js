// Offline shell — instant cache-first for immutable vendor & versioned (?v=...) assets,
// network-first with offline cache fallback for navigation (/) and unversioned shell assets.
//
// Versioned (?v=...) modules, styles.css?v=..., and /src/vendor/* assets never change at a given URL,
// so serving them straight from Cache Storage gives instant repeat iPad opens. App shell HTML (/)
// always fetches fresh from the network first so deploys take effect immediately on the next open,
// falling back to the cached shell only when offline or the network fails.
const SHELL = 'study-shell-v15';

self.addEventListener('install', (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('study-shell-') && k !== SHELL).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

function isShellCacheable(pathname) {
  return pathname === '/'
    || pathname === '/index.html'
    || pathname.startsWith('/src/')
    || pathname === '/manifest.webmanifest';
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // Never cache live API data or large unit PDFs.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/book/')) return;

  const isImmutable = url.pathname.startsWith('/src/vendor/')
    || (url.pathname.startsWith('/src/') && url.searchParams.has('v'));

  // 1. Versioned static assets & vendor libraries: instant cache-first
  if (isImmutable) {
    e.respondWith(
      caches.open(SHELL).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        } catch {
          return Response.error();
        }
      }),
    );
    return;
  }

  // 2. Navigation (/) & unversioned shell assets: network-first with offline cache fallback
  const isNav = req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';
  if (!isNav && !isShellCacheable(url.pathname)) return;

  let cacheWrite = Promise.resolve();
  const networkFetch = fetch(req).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      cacheWrite = caches.open(SHELL)
        .then((cache) => cache.put(req, copy))
        .catch(() => {});
    }
    return res;
  });

  e.waitUntil(networkFetch.then(() => cacheWrite, () => {}));
  e.respondWith(
    networkFetch.catch(async () => {
      const cache = await caches.open(SHELL);
      const cached = (await cache.match(req))
        || (isNav ? await cache.match('/') : null);
      return cached || Response.error();
    }),
  );
});
