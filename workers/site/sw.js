/* MySweetPea — Service Worker
   Stale-while-revalidate caching for static assets, network-first for HTML.
   v44 — preserves security headers (CSP etc.) on reconstructed HTML responses;
   without this the SW dropped every response header and pages served through it
   ran WITHOUT a Content-Security-Policy. */

const CACHE = 'mysweetpea-h47fe1e56';
const CORE = [
        '/assets/js/services-page.js?v=hcced9488',
        '/assets/js/site-data.js?v=h571226e8',
        '/assets/site-data.json',
        '/assets/js/redeem-page.js?v=h38267321',
        '/assets/js/status-page.js?v=ha11d1f26',
        '/assets/js/about-page.js?v=h92d070a5',
        '/assets/js/form-page.js?v=hb5cbfe52',
        '/assets/js/changelog-page.js?v=hffd54142',
        '/assets/js/support-page.js?v=h32bcd4cc',
        '/assets/css/type-tokens.css?v=h6e396228',
        '/assets/css/hermes-type.css?v=hea1914d2',
  '/',
  '/index.html',
  '/assets/css/fonts.css?v=h6b17b99d',
  '/assets/css/site.css?v=ha005e7f5',
  '/assets/css/premium.css?v=hcda732c0',
  '/assets/css/home.css?v=h2749b26c',
  '/assets/css/changelog.css?v=hcbf30dfb',
  '/assets/css/donate.css?v=h6ad33ac1',
  '/assets/js/site.js?v=he74d8d62',
  '/assets/js/premium.js?v=hade6b530',
  '/assets/js/home-page.js?v=h8c93af7a',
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
      }).catch(() => caches.match(req).then((cached) => cached || caches.match('/index.html')))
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
