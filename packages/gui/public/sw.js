// Network-first PWA service worker for Grantbound Studio.
// Strictly bypasses /api/* and /mcp so live Grantbound policies, approvals, and auth tokens remain authoritative.
const CACHE_NAME = 'grantbound-studio-v3';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/mcp') return;
  if (url.searchParams.has('token')) return;

  // Content-hashed Vite bundles under /assets/ are safe to serve cache-first
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(cached => {
        if (cached) return cached;
        return fetch(req).then(res => {
          if (res.ok && res.type === 'basic' && !res.redirected) {
            const clone = res.clone();
            event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(req, clone)).catch(() => {}));
          }
          return res;
        });
      }),
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok && res.type === 'basic' && !res.redirected) {
          const clone = res.clone();
          event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.put(req, clone)).catch(() => {}));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return new Response(
            '<!doctype html><html><head><meta charset="utf-8"><title>Grantbound Studio Offline</title></head><body style="font-family:system-ui,sans-serif;background:#171513;color:#ede8e0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="max-width:420px;text-align:center"><h2>Grantbound Studio server is unreachable</h2><p>Ensure your local Grantbound Studio process is running, then reload this page.</p></div></body></html>',
            { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('Offline', { status: 503 });
      }),
  );
});
