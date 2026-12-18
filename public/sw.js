/**
 * sw.js — Service Worker for offline support.
 *
 * A Service Worker is a script that runs in the background, separate from
 * the browser tab. It intercepts all network requests made by the app and
 * can serve responses from a local cache, making the app work offline.
 *
 * This Service Worker uses two caches:
 *
 *  APP_SHELL cache ("shell-vN"):
 *    Contains all static files that make up the app itself (HTML, CSS, JS).
 *    Strategy: cache-first — always serve from cache, fall back to network.
 *    These files rarely change, and when they do the VERSION string is bumped
 *    which triggers a fresh install of the new shell.
 *
 *  RUNTIME cache ("runtime-vN"):
 *    Contains responses from the two public APIs (open-meteo, transport.opendata.ch).
 *    Strategy: network-first with 4-second timeout — try the network, fall back
 *    to cached data if the network is slow or offline.
 *
 * Local server requests (LAN IPs, *.local) are NEVER intercepted.
 * They need the Authorization header attached by the app and must always
 * return fresh data — caching them here would break authentication and
 * show stale todos or images.
 *
 * Updating the Service Worker:
 *  Bump VERSION to force all clients to install the new worker and clear
 *  old caches. The activate event deletes any cache that is not in the
 *  current version's set.
 */

// VERSION comes from version.js — the single bump point, shared with
// CONFIG.APP_VERSION (src/config.js reads the same file in window scope).
importScripts('./version.js');
const VERSION   = self.__APP_VERSION;
// App-specific prefix avoids cross-contamination with other PWAs on the same
// GitHub Pages origin whose caches are visible via the shared caches API.
const APP_SHELL = 'fpwa-shell-'   + VERSION;
const RUNTIME   = 'fpwa-runtime-' + VERSION;

// Version-independent cache owned by background.js (the family photo).
// It must survive Service Worker updates, so it is excluded from cleanup.
const FAMILY_BG = 'family-bg-v1';

// All static files that must be cached during installation.
// If any file fails to download, the installation is aborted.
const SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './manifest.webmanifest',
  './version.js',
  './src/main.js',
  './src/app.js',
  './src/config.js',
  './src/auth.js',
  './src/localBridge.js',
  './src/siteConfig.js',
  './src/modules/weather.js',
  './src/modules/transit.js',
  './src/modules/todo.js',
  './src/modules/background.js',
  './src/modules/swatch.js',
  './src/modules/photos.js',
  './src/modules/hauschat.js',
  './src/modules/info.js',
  './src/modules/audiotest.js',
  './src/modules/ai.js',
  './src/modules/share.js',
  './src/modules/scan.js',
  './src/modules/adminboard.js',
  './src/ultrasound.js',
  './src/ultrasoundChannel.js',
];

// Optional assets — cached if present, but their absence does NOT abort the
// install. The vendored ggwave library lives here (a single self-contained
// file — the WASM is embedded). Until it is added (see vendor/ggwave/README.md)
// ultrasound messaging stays disabled.
const OPTIONAL_ASSETS = [
  './vendor/ggwave/ggwave.js',
];

/**
 * Install event — runs once when the Service Worker is first registered or
 * when VERSION changes. Caches all shell assets (mandatory) and then the
 * optional assets (best-effort — a missing one is ignored).
 * skipWaiting() makes the new worker take over immediately.
 */
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(APP_SHELL);
    // Fetch shell assets with cache:'reload' so we bypass the browser HTTP cache
    // (GitHub Pages sends max-age=600). Otherwise a still-fresh stale copy can get
    // baked into this SW cache and, since SW caches ignore max-age, served forever.
    await cache.addAll(SHELL_ASSETS.map(u => new Request(u, { cache: 'reload' })));
    await Promise.allSettled(OPTIONAL_ASSETS.map(a => cache.add(new Request(a, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

/**
 * Activate event — runs after the new Service Worker takes over.
 * Deletes old version caches, but keeps the current shell, runtime and the
 * family photo cache. clients.claim() makes the worker control open tabs.
 */
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = new Set([APP_SHELL, RUNTIME, FAMILY_BG]);
    const keys = await caches.keys();
    // Only delete caches that belong to this app (own prefix, or legacy unprefixed
    // names from before the per-app prefix was introduced). Never touch caches
    // owned by other apps on the same origin (e.g. ss-shell-* from StockScanner).
    await Promise.all(
      keys.filter(k =>
        !keep.has(k) && (
          k.startsWith('fpwa-shell-') || k.startsWith('fpwa-runtime-') ||
          k.startsWith('shell-')      || k.startsWith('runtime-')
        )
      ).map(k => caches.delete(k))
    );
    self.clients.claim();
  })());
});

/**
 * Fetch event — intercepts every network request made by the app.
 * Routes each request to the appropriate caching strategy.
 */
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // ── Local / private server (LAN, mDNS, Tailscale) ────────────────────
  // Never intercept — these requests need auth headers and fresh data.
  // Returning without calling e.respondWith() lets the browser handle them.
  // We bypass:
  //   - *.local           — mDNS hostnames (server.local, etc.)
  //   - *.ts.net          — Tailscale MagicDNS names (when LOCAL_BASE points
  //                         at the tailnet hostname for off-LAN access)
  //   - 100.64.0.0/10     — Tailscale CGNAT range (raw IP form)
  //   - 192.168.0.0/16    — typical home LAN range
  //   - 10.0.0.0/8        — alt home/office LAN range
  //   - 172.16-172.31     — third private range (RFC 1918)
  if (url.hostname.endsWith('.local') ||
      url.hostname.endsWith('.ts.net') ||
      /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(url.hostname) ||
      /^192\.168\./.test(url.hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname) ||
      /^10\./.test(url.hostname)) {
    return;
  }

  // ── App shell ─────────────────────────────────────────────────────────
  // Requests to the same origin as the app (GitHub Pages) = static files.
  // Serve from cache; on a cache miss fetch from network AND store the result,
  // so assets added after install (e.g. the ggwave files) become available
  // offline once they have been loaded once.
  if (url.origin === self.location.origin) {
    e.respondWith(
      caches.match(e.request).then(cached => cached || fetch(e.request).then(resp => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(APP_SHELL).then(c => c.put(e.request, copy));
        }
        return resp;
      }))
    );
    return;
  }

  // ── Public APIs ───────────────────────────────────────────────────────
  // open-meteo and transport.opendata.ch — network-first, cache as fallback.
  e.respondWith(networkFirst(e.request, RUNTIME, 4000));
});

/**
 * Push event — fired by the OS when the server sends a Web Push to this
 * subscription. The payload is the JSON we ship from server.js sendChatPush().
 *
 *   { type: 'hauschat', title, body, msgId }
 *
 * Shows a notification with a stable tag so multiple incoming messages collapse
 * into one notification chip on the device. Tapping it routes to the Hauschat
 * subpage (see notificationclick below).
 */
self.addEventListener('push', e => {
  if (!e.data) return;
  let data;
  try { data = e.data.json(); } catch { return; }

  if (data.type === 'hauschat') {
    e.waitUntil(
      self.registration.showNotification(data.title || 'Hauschat', {
        body:  data.body || '',
        tag:   'hauschat',          // collapse repeats
        renotify: true,             // but still buzz the device
        icon:  './icons/icon-192.png',  // best-effort — ok if absent
        badge: './icons/icon-96.png',
        data:  { url: './#hauschat' },
      })
    );
  } else if (data.type === 'ai') {
    e.waitUntil((async () => {
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Suppress banner if the user already has the app open and visible.
      if (allClients.some(c => c.focused || c.visibilityState === 'visible')) {
        // Optionally notify the open page so it can update in-place.
        for (const c of allClients) c.postMessage({ type: 'ai-ready', jobId: data.jobId });
        return;
      }
      await self.registration.showNotification(data.title || 'KI-Antwort fertig', {
        body:     data.body || '',
        tag:      'ai-ready',
        renotify: true,
        icon:     './icons/icon-192.png',
        badge:    './icons/icon-96.png',
        data:     { url: './#ai' },
      });
    })());
  } else if (data.title) {
    // Any other typed payload (e.g. the server's admin alert
    // {type:'admin', title, body}): a plain notification that opens the app.
    const type = String(data.type || 'info');
    e.waitUntil(
      self.registration.showNotification(String(data.title), {
        body:     data.body || '',
        tag:      type,
        renotify: true,
        icon:     './icons/icon-192.png',
        badge:    './icons/icon-96.png',
        data:     { url: './' },
      })
    );
  }
});

/**
 * Tap handler for notifications. If the PWA is already open in any window,
 * focus it and dispatch a "pwa:open-hauschat" message so app.js can switch
 * to the Hauschat subpage. Otherwise open the PWA at the root.
 */
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url     = e.notification.data?.url || './#hauschat';
  // Only the two chat/AI notifications route inside the app; any other
  // notification just brings the app to the front.
  const msgType = url === './#ai' ? 'open-ai' : url === './#hauschat' ? 'open-hauschat' : null;
  e.waitUntil((async () => {
    const allClients = await self.clients.matchAll({
      type:            'window',
      includeUncontrolled: true,
    });
    for (const c of allClients) {
      // Prefer focusing an existing window.
      try {
        await c.focus();
        if (msgType) c.postMessage({ type: msgType });
        return;
      } catch { /* fall through to openWindow */ }
    }
    await self.clients.openWindow(url);
  })());
});

/**
 * Network-first strategy with timeout.
 * Tries to fetch from the network within timeoutMs milliseconds.
 * If the request succeeds, caches the response for offline use.
 * If it fails (offline or timeout), returns the last cached response.
 * If nothing is cached either, returns a synthetic 503 response.
 *
 * @param {Request} req         - The original request.
 * @param {string}  cacheName   - Which cache bucket to use.
 * @param {number}  timeoutMs   - How long to wait before giving up on the network.
 * @returns {Promise<Response>}
 */
async function networkFirst(req, cacheName, timeoutMs) {
  const cache = await caches.open(cacheName);
  try {
    // AbortController lets us cancel the fetch after the timeout expires.
    const ctrl = new AbortController();
    const t    = setTimeout(() => ctrl.abort(), timeoutMs);
    const r    = await fetch(req, { signal: ctrl.signal });
    clearTimeout(t);
    // Only cache successful responses — don't cache error pages.
    if (r.ok) cache.put(req, r.clone());
    return r;
  } catch {
    // Network failed or timed out — try the cache.
    const cached = await cache.match(req);
    return cached || new Response('offline', { status: 503 });
  }
}
