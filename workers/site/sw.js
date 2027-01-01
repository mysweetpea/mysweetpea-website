/* MySweetPea — Service Worker
   Stale-while-revalidate caching for static assets, network-first for HTML.
   v44 — preserves security headers (CSP etc.) on reconstructed HTML responses;
   without this the SW dropped every response header and pages served through it
   ran WITHOUT a Content-Security-Policy. */

const CACHE = 'mysweetpea-ha2ee2db8';
const CORE = [
        '/assets/js/services-page.js?v=hcced9488',
        '/assets/js/site-data.js?v=h269a4033',
        '/assets/site-data.json',
        '/assets/js/redeem-page.js?v=h37470aad',
        '/assets/js/status-page.js?v=ha0f2d206',
        '/assets/js/about-page.js?v=h8f518128',
        '/assets/js/form-page.js?v=h205ffca3',
        '/assets/js/changelog-page.js?v=h35f90954',
        '/assets/js/support-page.js?v=h32bcd4cc',
        '/assets/css/type-tokens.css?v=h6e396228',
        '/assets/css/hermes-type.css?v=h0e10230c',
  '/',
  '/index.html',
  '/assets/css/fonts.css?v=h6b17b99d',
  '/assets/css/site.css?v=h6ba4fb74',
  '/assets/css/premium.css?v=h5953c92d',
  '/assets/css/home.css?v=hc3c97cb2',
  '/assets/css/changelog.css?v=h20faa521',
  '/assets/css/donate.css?v=h10629017',
  '/assets/js/site.js?v=h3c131c77',
  '/assets/js/premium.js?v=hfa595861',
  '/assets/js/home-page.js?v=h580fbf97',
  '/assets/js/lenis.min.js?v=h1375bb5f',
  '/assets/js/lenis-init.js?v=h3379bccf',
  '/assets/fonts/figtree-var.woff2',
  '/assets/fonts/inter-var.woff2',
  '/assets/fonts/fraunces-var.woff2',
  '/assets/fonts/instrument-serif.woff2',
  '/assets/fonts/jbm-regular.l.woff2',
  '/assets/fonts/archivo-var.woff2',
  '/assets/screenshots/vaultwarden.webp',
  '/assets/screenshots/element.webp',
  '/assets/screenshots/affine.webp',
  '/assets/screenshots/koalasync.webp',
  '/assets/screenshots/jellyfin.webp',
  '/assets/screenshots/nextcloud.webp',
  '/assets/screenshots/photos.webp',
  '/assets/screenshots/openwebui.webp',
  '/assets/icons/seal-field.png',
  '/assets/icons/seal-favicon.png',
  '/assets/icons/ui/arrow-up.svg',
  '/assets/icons/ui/arrow-up-light.svg',
  '/assets/icons/ui/blossom.svg',
  '/assets/icons/ui/blossom-light.svg',
  '/assets/icons/ui/checkmark.svg',
  '/assets/icons/ui/checkmark-light.svg',
  '/assets/icons/ui/check.svg',
  '/assets/icons/ui/check-light.svg',
  '/assets/icons/ui/chevron-down.svg',
  '/assets/icons/ui/chevron-down-light.svg',
  '/assets/icons/ui/construction.svg',
  '/assets/icons/ui/construction-light.svg',
  '/assets/icons/ui/cross.svg',
  '/assets/icons/ui/cross-light.svg',
  '/assets/icons/ui/globe.svg',
  '/assets/icons/ui/globe-light.svg',
  '/assets/icons/ui/key.svg',
  '/assets/icons/ui/key-light.svg',
  '/assets/icons/ui/leaf.svg',
  '/assets/icons/ui/leaf-light.svg',
  '/assets/icons/ui/moon.svg',
  '/assets/icons/ui/moon-light.svg',
  '/assets/icons/ui/seedling.svg',
  '/assets/icons/ui/seedling-light.svg',
  '/assets/icons/ui/shield.svg',
  '/assets/icons/ui/shield-light.svg',
  '/assets/icons/ui/sun.svg',
  '/assets/icons/ui/sun-light.svg',
  '/assets/icons/feature-open-v2.svg',
  '/assets/icons/feature-free-v2.svg',
  '/assets/icons/feature-community-v2.svg',
  '/assets/icons/feature-selfhosted-v2.svg',
  '/assets/icons/twins/netflix.svg',
  '/assets/icons/twins/googledrive.svg',
  '/assets/icons/twins/googlephotos.svg',
  '/assets/icons/twins/whatsapp.svg',
  '/assets/icons/twins/lastpass.svg',
  '/assets/icons/twins/notion.svg',
  '/assets/icons/twins/openai.svg',
  '/assets/icons/twins/discord.svg',
  '/assets/icons/twins/trakt.svg',
  '/assets/icons/feature-open-v2-light.svg',
  '/assets/icons/feature-free-v2-light.svg',
  '/assets/icons/feature-private-light.svg',
  '/assets/icons/feature-community-v2-light.svg',
  '/assets/icons/feature-selfhosted-v2-light.svg',
  '/assets/icons/feature-experimental-light.svg',
  '/og-card.png',
  '/manifest.json'
];

// Headers that describe the wire encoding/body length of the ORIGINAL network
// response; the reconstructed Response has its own, so these must be dropped to
// avoid the browser decoding plain text as brotli/gzip.
const BODY_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'etag', 'last-modified'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const reqUrl = new URL(req.url);

  // Private/session-bearing API responses must NEVER enter the shared cache.
  // Also leave third-party requests to the browser; runtime caching is for our
  // static/public same-origin assets only.
  if (reqUrl.origin !== self.location.origin || reqUrl.pathname.startsWith('/api/')) return;

  // NEVER intercept Cloudflare challenge/platform traffic (/cdn-cgi/*).
  // The HTML handler below reconstructs responses from raw text, which drops
  // Set-Cookie (cf_clearance) and challenge headers — the BFM challenge then
  // can never complete and the visitor is stuck on a blank interstitial
  // ("white page" reports, Sep 2026). Challenge beacons must pass through.
  if (reqUrl.pathname.startsWith('/cdn-cgi/')) return;

  // Network-first for HTML (so nav/footer/content stay fresh), cache fallback.
  // Only handle responses that are OK same-origin HTML documents; anything
  // else (403 challenge, 5xx, opaque) passes through UNTOUCHED so CF-set
  // cookies and headers survive.
  if (req.mode === 'navigate' || (req.headers.get('accept') && req.headers.get('accept').includes('text/html'))) {
    event.respondWith(
      fetch(req).then((res) => {
        if (!res.ok || !res.headers.get('content-type') || !res.headers.get('content-type').includes('text/html')) {
          return res; // challenge / error / non-HTML: pass through untouched
        }
        return res.clone().text().then((body) => {
          if (!body.includes('mysweetpea')) return res; // foreign HTML: pass through untouched
          // Preserve the network response's headers (CSP, CORP, XFO, HSTS from
          // the _headers rules) so the security posture survives the SW cache.
          const headers = new Headers(res.headers);
          for (const h of BODY_HEADERS) headers.delete(h);
          headers.set('content-type', 'text/html; charset=utf-8');
          const out = new Response(body, {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
          const copy = out.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
          return out;
        });
      }).catch(() => caches.match(req).then(async (cached) => {
        if (cached) return cached;
        const p = new URL(req.url).pathname;
        if (p === '/' || p === '/index.html') {
          const home = await caches.match('/index.html');
          if (home) {
            const h = new Headers(home.headers);
            for (const k of BODY_HEADERS) h.delete(k);
            h.delete('location');
            h.set('content-type', 'text/html; charset=utf-8');
            return new Response(await home.text(), { status: 200, headers: h });
          }
        }
        /* Never answer an uncached route offline with the homepage HTML under
           a 200 status — show an honest, self-contained offline page. */
        const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">' +
          '<title>You are offline — MySweetPea</title><style>' +
          'body{margin:0;background:#0C1316;color:#E8EFEA;font:16px/1.6 system-ui,sans-serif;display:grid;min-height:100dvh;place-items:center;padding:24px;box-sizing:border-box}' +
          'main{max-width:420px}h1{font-size:24px;margin:0 0 8px}p{color:#B9C7C2;margin:0 0 20px}a{display:inline-block;color:#0C1316;background:#7AC9BB;padding:10px 18px;border-radius:999px;text-decoration:none;font-weight:600}' +
          '</style></head><body><main><h1>You’re offline</h1><p>This page isn’t saved on your device yet. Check your connection and try again.</p><a href="/">Back to home page</a></main></body></html>';
        return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      }))
    );
    return;
  }

  // Stale-while-revalidate for static assets: serve cache immediately,
  // fetch fresh in background, update cache.
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}));
        }
        return res;
      }).catch(() => cached);

      event.waitUntil(fetchPromise);
      return cached || fetchPromise;
    })
  );
});
