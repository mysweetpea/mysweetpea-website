/* MySweetPea — Cloudflare Worker (dynamic routes only)
 *
 * Since the Sep 2026 P1/P2 pass this Worker no longer touches HTML:
 *   - pages are built by bake_html.py (account chip, canonical, JSON-LD baked in)
 *   - the strict CSP + security headers live in the _headers file, applied by the
 *     static-assets layer (hash-based script-src, no per-request nonce)
 *   - run_worker_first is an ARRAY, so every asset request bypasses this script
 *     entirely (free, unlimited, no CPU, cannot hit the 10 ms cap)
 *
 * This file now serves ONLY:
 *   /api/commits           — GitHub commits proxy for the changelog
 *   /api/auth/state        — session probe proxy (site nav chip)
 *   /api/avatar            — avatar proxy (site nav chip)
 *   /api/suggest           — authenticated suggestion proxy -> n8n webhook
 *   /.well-known/matrix/*  — Matrix federation discovery
 */

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/* dashboard origin: env-overridable (DASHBOARD_URL), literal = fallback */
const dashUrl = (env) => (env && env.DASHBOARD_URL) || 'https://dashboard.mysweetpea.cc';

// In-memory cache for /api/commits (survives across requests within an isolate)
let commitsCache = { data: null, ts: 0 };
const COMMITS_TTL = 300_000; // 5 minutes in ms

/* Single-flight promise dedupe that is safe under the Workers
   handle_cross_request_promise_resolution compat flag (compat date >= 2024-10-14):
   a promise created by one request can only settle in that request. If the
   creator ends first (client abort), a later request awaiting it throws
   "This promise was created by a request that has since ended" — a permanent
   error-1101 for that isolate, because the dead promise stays cached. flight()
   drops the dead entry and redoes the work in the calling request. */
const flights = new Map();
function flight(key, produce) {
  const existing = flights.get(key);
  if (existing) {
    return existing.catch(() => {
      if (flights.get(key) === existing) flights.delete(key);
      return flight(key, produce);
    });
  }
  const pending = produce().finally(() => { if (flights.get(key) === pending) flights.delete(key); });
  flights.set(key, pending);
  return pending;
}

/* ---- Geo + datacenter gate (public site only) ----------------------------
 * Allowed visitors: US-NJ, US-MD, US-NY, US-CA, CA-ON. Everything else (including
 * hosting/cloud ASNs) gets a 403 from siteGateBlocked(). request.cf is only
 * present on real Cloudflare edge requests; tests/dev (no cf) pass through.
 */
const ALLOWED_REGIONS = { US: ['NJ', 'MD', 'NY', 'CA'], CA: ['ON'] };
const HOSTING_ASNS = new Set([
  16509, 14618, // Amazon / AWS
  15169, 396982, // Google
  8075, // Microsoft
  31898, 1442, // Oracle
  14061, 393406, // DigitalOcean
  24940, 213230, // Hetzner
  16276, // OVH
  20473, 64515, // Vultr / Choopa
  63949, // Linode (Akamai)
  51167, 141995, // Contabo
  12876, // Scaleway
  40509, // Fly.io
  13335, // Cloudflare (WARP egress)
  60781, // Leaseweb
  9009, // M247
  45102, // Alibaba
  132203, // Tencent
  136907, // Huawei Cloud
  8560, 6724, // IONOS / Strato
  47583, // Hostinger
  22612, // Namecheap
  26496, // GoDaddy
  212238, // Datacamp (NordVPN)
  199524, // Gcore
  29802, // Hivelocity
  40676 // Psychz
]);
const HOSTING_ORG = /(amazon|aws|google (cloud|llc)|microsoft|oracle|digitalocean|hetzner|ovh|vultr|choopa|linode|akamai|contabo|scaleway|fly\.io|cloudflare|leaseweb|m247|hostinger|alibaba|tencent|huawei|ionos|strato|namecheap|godaddy|datacamp|gcore|hivelocity|psychz|mullvad|nordvpn|expressvpn|proton ?vpn|datacenter|data center|hosting|colocation|\bvps\b)/i;

function siteGateBlocked(cf) {
  if (!cf || !cf.country) return false; // local dev / tests without edge geodata
  const allowed = ALLOWED_REGIONS[cf.country];
  if (!allowed || allowed.indexOf(cf.regionCode || '') === -1) return true;
  if (HOSTING_ASNS.has(Number(cf.asn || 0))) return true;
  if (HOSTING_ORG.test(String(cf.asOrganization || ''))) return true;
  return false;
}

const GATE_403_HTML = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not available — MySweetPea</title><style>html,body{margin:0;height:100%;background:#08090f;color:#e8eaee;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}main{max-width:460px;margin:0 auto;height:100%;display:flex;flex-direction:column;justify-content:center;padding:0 28px;box-sizing:border-box}h1{font-size:22px;font-weight:650;margin:0}</style></head><body><main><h1>This site isn’t available to you</h1><p style="margin:14px 0 0;color:#9aa3b2;font-size:14px">Using a VPN or private relay? Turn it off and try again. If you still need help, email <a href="mailto:support@mysweetpea.cc" style="color:#8FAFB5">support@mysweetpea.cc</a>.</p></main></body></html>';

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);

    // --- Geo + datacenter gate (public site only) ----------------------------
    // Cloudflare's WAF cannot match states/provinces on the Free plan (the
    // subdivision fields need Business+), so the NJ/MD/NY/CA/ON allow-list lives
    // here, driven by request.cf at the edge. Known hosting/cloud ASNs (VPS,
    // scrapers, search bots) are refused too. /.well-known/* stays open so
    // Matrix federation discovery keeps working from anywhere. `/redeem` (+ `.html`) is also open
    // from anywhere so invitees traveling or on a VPN can still redeem (Turnstile + code protect it).
    if (url.pathname !== '/redeem' && url.pathname !== '/redeem.html' && url.pathname.indexOf('/.well-known/') !== 0 && siteGateBlocked(request.cf)) {
      return new Response(GATE_403_HTML, {
        status: 403,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' }
      });
    }

    // --- Proxy GitHub commits for the changelog (token stays server-side) ---
    // "Highlights + Activity console" aggregation: noise-filtered, categorized
    // (f/d/i), top-3 highlights with optional manual override, week-grouped rows.
    if (url.pathname === '/api/commits') {
      const now = Date.now();
      if (commitsCache.data && (now - commitsCache.ts) < (commitsCache.ttl || COMMITS_TTL)) {
        return new Response(JSON.stringify(commitsCache.data), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=' + Math.max(0, Math.floor(((commitsCache.ttl || COMMITS_TTL) - (now - commitsCache.ts)) / 1000)),
            'X-Cache': 'HIT'
          }
        });
      }
      // In-flight dedup: concurrent cold misses share one GitHub fan-out.
      // flight() retries in THIS request if the shared promise died with its
      // creator request (see the note on flights above).
      const inflight = flight('commits', () => (async () => {
      const token = env.GITHUB_TOKEN || '';
      /* repos come from the environment (vars) so a future repo rename is a
         config change, not a code change; the literal below is the fallback. */
      const repos = (env.COMMITS_REPOS || 'mysweetpea/mysweetpea-website,mysweetpea/mysweetpea-homelab')
        .split(',').map(s => s.trim()).filter(Boolean);
      const headers = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'mysweetpea-site'
      };
      if (token) headers['Authorization'] = 'Bearer ' + token;

      let failedRepos = 0;
      const results = await Promise.all(repos.map(async (repo) => {
        try {
          const res = await fetch('https://api.github.com/repos/' + repo + '/commits?per_page=100', { headers });
          if (!res.ok) { console.error('commits fetch failed', repo, res.status); failedRepos++; return []; }
          let data = await res.json();
          // Paginate until the 30-day window is covered (guarded, max 3 pages).
          const cutoff = Date.now() - 30 * 86400000;
          let pageCount = Array.isArray(data) ? data.length : 0;
          for (let page = 1; page < 3 && pageCount === 100; page++) {
            const oldest = data[data.length - 1];
            const od = oldest && oldest.commit && oldest.commit.author && Date.parse(oldest.commit.author.date);
            if (!od || od < cutoff) break;
            const res2 = await fetch('https://api.github.com/repos/' + repo + '/commits?per_page=100&page=' + (page + 1), { headers });
            if (!res2.ok) { failedRepos++; break; }
            const more = await res2.json();
            if (!Array.isArray(more) || more.length === 0) break;
            data = data.concat(more);
            pageCount = more.length;
          }
          if (!Array.isArray(data)) { failedRepos++; return []; }
          return data.filter((c) => c && c.sha && c.commit && c.commit.author && c.commit.author.date).map((c) => ({
            repo: repo, /* full owner/name — display labels are the page's job */
            full: c.sha,
            sha: c.sha.slice(0, 7),
            message: (c.commit.message || '').split('\n')[0],
            date: c.commit.author.date
          }));
        } catch (e) {
          console.error('commits fetch threw', repo, e && e.message);
          failedRepos++;
          return [];
        }
      }));

      const all = results.flat().sort((a, b) => new Date(b.date) - new Date(a.date));

      // 1. NOISE: drop automated deploy commits, count them (total + per repo)
      const NOISE_RE = /^build: automatic update of /i;
      const items = [];
      const total = { features: 0, improvements: 0, fixes: 0, noise: 0 };
      for (const c of all) {
        if (NOISE_RE.test(c.message)) { total.noise++; continue; }
        items.push(c);
      }

      // 2. Categorize by prefix: f = feature, d = fix, i = improvement
      const catOf = (msg) => {
        const m = msg.toLowerCase();
        if (/^feat/.test(m) || /^add /.test(m) || /^new /.test(m)) return 'f';
        if (/(^|[:\s])fix/.test(m) || m.includes('defect') || /^revert /.test(m)) return 'd';
        return 'i';
      };

      // 3. Highlight candidates: big features + security/backup fixes
      const flagged = [];
      for (const it of items) {
        const m = it.message.toLowerCase();
        it.cat = catOf(it.message);
        total[it.cat === 'f' ? 'features' : it.cat === 'd' ? 'fixes' : 'improvements']++;
        const featCandidate = it.cat === 'f' && (/^feat/.test(m) || it.message.length > 40);
        const secCandidate = it.cat === 'd' && (m.includes('security') || m.includes('backup'));
        if (featCandidate || secCandidate) flagged.push(it);
      }

      // 4. OPTIONAL manual override: /changelog-highlights.json in the site
      //    assets (JSON array of 7-char or longer hex shas; 7/32/40 all work)
      //    forces highlight=true for matches, BEFORE the cap to 3. Purely
      //    optional; absence is fine.
      try {
        const res = await env.ASSETS.fetch(new Request('https://assets.local/changelog-highlights.json'));
        if (res.ok) {
          const arr = await res.json();
          if (Array.isArray(arr)) {
            const forced = new Set(arr
              .filter((s) => typeof s === 'string' && /^[0-9a-f]{7,40}$/i.test(s.trim()))
              .map((s) => s.trim().toLowerCase()));
            for (const it of items) {
              if (flagged.includes(it)) continue;
              for (const sha of forced) {
                if (it.full.startsWith(sha)) { flagged.push(it); break; }
              }
            }
          }
        }
      } catch (e) { /* override file absent - purely optional */ }

      const highlights = flagged.slice(0, 3); // items are already newest-first
      const isHighlight = new Set(highlights);
      const rows = items.filter((it) => !isHighlight.has(it));

      // 5. Group the rest into Monday-based weeks, newest first (cap 6)
      const weekStart = (dstr) => {
        const d = new Date(dstr);
        if (isNaN(d.getTime())) return null;
        const back = (d.getUTCDay() + 6) % 7; // days since Monday
        const mon = new Date(d.getTime() - back * 86400000);
        return Date.UTC(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate());
      };
      const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const weekLabel = (start) => {
        const mon = new Date(start);
        const sun = new Date(start + 6 * 86400000);
        const from = MONTHS[mon.getUTCMonth()] + ' ' + mon.getUTCDate();
        const to = sun.getUTCMonth() === mon.getUTCMonth()
          ? String(sun.getUTCDate())
          : MONTHS[sun.getUTCMonth()] + ' ' + sun.getUTCDate();
        return 'Week of ' + from + ' \u2013 ' + to;
      };

      const weeks = [];
      const byStart = new Map();
      for (const it of rows) {
        const start = weekStart(it.date);
        if (start === null) continue;
        let wk = byStart.get(start);
        if (!wk) {
          wk = { label: weekLabel(start), count: 0, noise: 0, start, items: [] };
          byStart.set(start, wk);
          weeks.push(wk);
        }
        wk.count++;
        wk.items.push({ sha: it.sha, repo: it.repo, message: it.message, date: it.date, cat: it.cat });
      }
      for (const c of all) {
        if (!NOISE_RE.test(c.message)) continue;
        const start = weekStart(c.date);
        const wk = start !== null ? byStart.get(start) : null;
        if (wk) wk.noise++;
      }
      weeks.sort((a, b) => b.start - a.start);

      const payload = {
        generated: new Date().toISOString(),
        totals: total,
        highlights: highlights.map((it) => ({
          sha: it.sha, repo: it.repo, message: it.message, date: it.date, cat: it.cat
        })),
        weeks: weeks.slice(0, 6).map((wk) => ({
          label: wk.label, count: wk.count, noise: wk.noise, items: wk.items
        }))
      };

      // Cache good results for the full TTL; cache empty results only 30s so a
      // GitHub failure/repo-hiccup bounds the fan-out instead of re-fetching on
      // every request, without blanking the changelog for 5 minutes.
      // A total outage must never overwrite the last good payload. Serve it
      // stale with a 30s retry; partial failures also retry quickly.
      if (failedRepos === repos.length && repos.length && items.length === 0) {
        if (commitsCache.data) {
          commitsCache = { ...commitsCache, ts: now, ttl: 30_000 };
          return new Response(JSON.stringify(commitsCache.data), {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', 'X-Cache': 'STALE' }
          });
        }
        return new Response(JSON.stringify({ error: 'upstream_unavailable' }), {
          status: 503, headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store', 'Retry-After': '30', 'X-Cache': 'ERROR' }
        });
      }
      const ttl = failedRepos ? 30_000 : ((items.length > 0 || total.noise > 0) ? COMMITS_TTL : 30_000);
      commitsCache = { data: payload, ts: now, ttl };

      return new Response(JSON.stringify(payload), {
        headers: {
          'Content-Type': 'application/json',
          // browser/edge cache must match the effective TTL (30s on degraded
          // results — otherwise a blank changelog is cached the full 5 minutes)
          'Cache-Control': 'public, max-age=' + Math.round(ttl / 1000),
          'X-Cache': 'MISS'
        }
      });
      })());
      return (await inflight).clone();
    }

    // --- Suggest-a-Service: authenticated proxy to the n8n webhook ---
    // Only signed-in members may submit; anonymous traffic is rejected here so the
    // upstream webhook is never exposed to the public.
    if (url.pathname === '/api/suggest') {
      if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: JSON_HEADERS });
      // CSRF guard: same-origin browser submissions only (state-changing POST)
      const site = request.headers.get('Sec-Fetch-Site');
      const origin = request.headers.get('Origin');
      if (!site && !origin) return new Response(JSON.stringify({ error: 'missing_origin' }), { status: 403, headers: JSON_HEADERS });
      if (site && site !== 'same-origin') return new Response(JSON.stringify({ error: 'cross_site_forbidden' }), { status: 403, headers: JSON_HEADERS });
      if (origin) { try { if (new URL(origin).host !== url.host) return new Response(JSON.stringify({ error: 'cross_site_forbidden' }), { status: 403, headers: JSON_HEADERS }); } catch { return new Response(JSON.stringify({ error: 'bad_origin' }), { status: 403, headers: JSON_HEADERS }); } }
      const state = await (async () => {
        const fwd = {};
        const cookie = request.headers.get('Cookie');
        const ua = request.headers.get('User-Agent');
        if (cookie) fwd['Cookie'] = cookie;
        if (ua) fwd['User-Agent'] = ua;
        try {
          const r = await fetch(dashUrl(env) + '/api/me', { headers: fwd });
          const me = await r.json();
          return r.ok && me && (typeof me.username === 'string' || typeof me.sub === 'string') ? { ...me, logged_in: true } : { logged_in: false };
        } catch { return { logged_in: false }; }
      })();
      if (!state.logged_in) return new Response(JSON.stringify({ error: 'sign_in_required' }), { status: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      const length = Number(request.headers.get('Content-Length') || 0);
      if (length > 4096) return new Response(JSON.stringify({ error: 'too_large' }), { status: 413, headers: JSON_HEADERS });
      let payload;
      try {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).length > 4096) return new Response(JSON.stringify({ error: 'too_large' }), { status: 413, headers: JSON_HEADERS });
        payload = JSON.parse(raw);
      } catch { return new Response(JSON.stringify({ error: 'bad_json' }), { status: 400, headers: JSON_HEADERS }); }
      if (!payload || typeof payload !== 'object') return new Response(JSON.stringify({ error: 'bad_json' }), { status: 400, headers: JSON_HEADERS });
      // Sanitize: only known fields, bounded lengths, explicit types
      const str = (v) => (typeof v === 'string' ? v : '');
      const clean = {
        service_name: str(payload.service_name).slice(0, 120),
        project_url: str(payload.project_url).slice(0, 300),
        category: str(payload.category).slice(0, 60),
        reason: str(payload.reason).slice(0, 2000),
        your_name: (str(payload.your_name).trim() || 'Anonymous').slice(0, 60),
        your_email: str(payload.your_email).slice(0, 200)
      };
      if (!clean.service_name || !clean.category || !clean.reason) return new Response(JSON.stringify({ error: 'missing_fields' }), { status: 400, headers: JSON_HEADERS });
      let upstream;
      try {
        upstream = await fetch('https://subscribe.mysweetpea.cc/webhook/suggest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-msp-suggest-token': env.MSP_SUGGEST_TOKEN || '' },
          body: JSON.stringify(clean),
          signal: AbortSignal.timeout(15000),
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'upstream_unreachable' }), { status: 502, headers: JSON_HEADERS });
      }
      const ud = await upstream.json().catch(() => ({}));
      return new Response(JSON.stringify({ ok: upstream.ok && ud.ok !== false, ...(ud.msg ? { msg: ud.msg } : {}) }), {
        status: upstream.ok ? 200 : (upstream.status === 400 || upstream.status === 429 ? upstream.status : 502),
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    // --- RSS feed for the changelog (reuses the commits cache) ---
    if (url.pathname === '/feed.xml') {
      const now = Date.now();
      let payload = commitsCache.data;
      if (!payload || (now - commitsCache.ts) >= (commitsCache.ttl || COMMITS_TTL)) {
        // trigger a fresh fetch through the API route logic by calling it
        try {
          const r = await worker.fetch(new Request(new URL('/api/commits', url.origin)), env);
          payload = r.ok ? await r.json() : commitsCache.data;
        } catch (e) { /* fall back to stale cache */ }
      }
      if (!payload) {
        return new Response('Changelog temporarily unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30', 'Cache-Control': 'no-store' }
        });
      }
      const every = [...(payload && Array.isArray(payload.highlights) ? payload.highlights : [])];
      for (const week of (payload && payload.weeks) || []) every.push(...(week.items || []));
      const seen = new Set();
      const items = every.filter((it) => {
        if (!it || !it.sha || !it.message || !it.date) return false;
        const key = (it.repo || '') + ':' + it.sha;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      }).sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 50);
      const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const xml = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>' +
        '<title>MySweetPea changelog</title>' +
        '<link>https://mysweetpea.cc/changelog</link>' +
        '<description>Recent changes to the MySweetPea website and homelab.</description>' +
        '<language>en</language>' +
        items.map((h) => {
          const d = h.date ? new Date(h.date) : new Date();
          const repoSlug = h.repo || '';
          const link = 'https://github.com/' + repoSlug + '/commit/' + (h.full || h.sha || '');
          return '<item><title>' + esc(h.name || h.message || 'change') + '</title><link>' + esc(link) + '</link><guid isPermaLink="true">' + esc(link) + '</guid><pubDate>' + d.toUTCString() + '</pubDate></item>';
        }).join('') +
        '</channel></rss>';
      return new Response(xml, {
        headers: {
          'Content-Type': 'application/rss+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=300'
        }
      });
    }

    if (url.pathname === '/api/auth/state') {
      const fwd = {};
      const cookie = request.headers.get('Cookie');
      const ua = request.headers.get('User-Agent');
      const accept = request.headers.get('Accept');
      const lang = request.headers.get('Accept-Language');
      if (cookie) fwd['Cookie'] = cookie;
      if (ua) fwd['User-Agent'] = ua;
      if (accept) fwd['Accept'] = accept;
      if (lang) fwd['Accept-Language'] = lang;
      let upstream;
      try {
        // Only the documented display-name flag is forwarded (everything else
        // dropped so no arbitrary query parameter reaches the dashboard).
        const nameQ = url.searchParams.get('name') === '1' ? '?name=1' : '';
        upstream = await fetch(dashUrl(env) + '/api/auth/state' + nameQ, { headers: fwd, signal: AbortSignal.timeout(10000) });
      } catch (e) {
        return new Response(JSON.stringify({ logged_in: false, error: 'upstream_unreachable' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
        });
      }
      const body = await upstream.text();
      return new Response(body, {
        status: upstream.status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    // --- Avatar proxy (signed-in chip): forwards session cookie to the dashboard ---
    if (url.pathname === '/api/avatar') {
      const fwd = {};
      const cookie = request.headers.get('Cookie');
      if (cookie) fwd['Cookie'] = cookie;
      fwd['User-Agent'] = request.headers.get('User-Agent') || '';
      let upstream;
      try {
        upstream = await fetch(dashUrl(env) + '/api/avatar', { headers: fwd, redirect: 'manual' });
      } catch (e) {
        return new Response('upstream_unreachable', { status: 502 });
      }
      if (!upstream.ok) return new Response('no avatar', { status: 404 });
      const ctype = upstream.headers.get('Content-Type') || '';
      // only relay actual images — never let an HTML error page render same-origin
      const safeType = /^image\/(png|jpeg|webp|gif)\b/i.test(ctype) ? ctype : 'application/octet-stream';
      const buf = await upstream.arrayBuffer();
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': safeType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=300'
        }
      });
    }

    // --- Matrix federation well-known ---
    if (url.pathname === '/.well-known/matrix/server' || url.pathname === '/.well-known/matrix/client') {
      // Matrix clients fetch discovery from other origins — CORS is required by spec.
      const mHeaders = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Cache-Control': 'public, max-age=3600'
      };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: mHeaders });
      const body = url.pathname.endsWith('/server')
        ? { 'm.server': 'matrix.mysweetpea.cc:443' }
        : { 'm.homeserver': { 'base_url': 'https://matrix.mysweetpea.cc' } };
      return new Response(JSON.stringify(body), { headers: mHeaders });
    }

    // The error pages are real URLs (old links, bookmarks) but must not report
    // 200 OK: serve the asset with a 404 status. `/404.html` would 307 to `/404`
    // in the asset layer, so fetch the canonical extensionless path directly.
    if (url.pathname === '/404' || url.pathname === '/404.html' || url.pathname === '/error' || url.pathname === '/error.html') {
      const assetUrl = new URL(request.url);
      assetUrl.pathname = url.pathname.indexOf('/error') === 0 ? '/error' : '/404';
      assetUrl.search = '';
      const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: 'GET' }));
      return new Response(res.body, { status: 404, statusText: 'Not Found', headers: new Headers(res.headers) });
    }

    // Everything else is a static asset. With run_worker_first as an array,
    // asset requests never reach this script — this branch only catches paths
    // that explicitly match the array (kept as a safe fallback).
    return env.ASSETS.fetch(request);
  }
};

worker.__flights = flights; // test hook: simulate a dead cross-request promise
export default worker;
