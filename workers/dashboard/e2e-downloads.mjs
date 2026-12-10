#!/usr/bin/env node
/* End-to-end check of every download chip: render → resolve → FETCH.
 *
 * "No fake downloads/platforms" means each chip must land on the thing it
 * claims. A 200 is not enough: a store link can 200 on a generic landing page,
 * and a "direct download" that returns text/html is really the release page.
 * So this asserts, per chip:
 *
 *   1. the destination resolves (HTTP < 400), following redirects;
 *   2. a repo-backed chip returns a FILE, not a page (content-type must not be
 *      text/html) and its extension matches the platform it is labelled with;
 *   3. a store chip's page TITLE names the right app (catches a 200 on the
 *      wrong listing, or a stale/renamed app id);
 *   4. no chip is a dead placeholder (empty href, '#', javascript:).
 *
 * Reads the same DL_PLATFORMS the page ships, so it cannot drift from prod.
 *
 *   node e2e-downloads.mjs            full run
 *   node e2e-downloads.mjs --verbose  print every probe
 *
 * Not part of `npm test` (network + ~40 requests). Run before a release, or
 * whenever a member says a download button does nothing.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(HERE, 'public/index.html'), 'utf8');
const VERBOSE = process.argv.includes('--verbose');

const dlStart = html.indexOf('const DL_PLATFORMS = {');
const dlEnd = html.indexOf('\nconst GUIDES = {', dlStart);
/* indexOf returning -1 makes slice(-1, …) yield garbage and the run then prints
   PASS having tested nothing — the worst possible failure for a test. */
if (dlStart < 0 || dlEnd < dlStart) {
  console.error('FAIL: could not find DL_PLATFORMS / GUIDES in public/index.html — the page shape changed');
  process.exit(1);
}
const dlBlock = html.slice(dlStart, dlEnd);

// service key -> token that must appear in a store page title
const SERVICE_TOKEN = {
  moonfin: 'moonfin', jellyfin: 'jellyfin', nextcloud: 'nextcloud', photos: 'immich',
  matrix: 'element', vaultwarden: 'bitwarden', affine: 'affine', koalasync: 'koala',
  openwebui: 'mysweetpea',
};
// platform -> extension(s) a direct file may carry
const PLAT_EXT = {
  windows: ['.exe', '.msi'], macos: ['.dmg', '.pkg'], linux: ['.appimage', '.deb', '.rpm', '.flatpak', '.snap', '.tar.gz'],
  android: ['.apk'], androidtv: ['.apk'], firetv: ['.apk'],
};
// hosts where the destination must NAME the app, not merely answer 200
const STORE_HOSTS = /^(apps\.apple\.com|play\.google\.com|chromewebstore\.google\.com|addons\.mozilla\.org|channelstore\.roku\.com)$/;
/* Vendor download PAGES (no direct file exists). A 200 does not prove the page
   still offers that platform — Jellyfin could drop its Roku client, Element
   could stop shipping a desktop build — so the page must mention it. */
const PAGE_TOKEN = {
  'jellyfin/roku': 'roku',
  'jellyfin/kodi': 'kodi',
  'matrix/desktop': 'desktop',
  'nextcloud/desktop': 'desktop',
  'vaultwarden/extension': 'extension',
  'moonfin/smarttv': 'moonfin',
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0 SA/537.36';

/* GitHub allows 60 requests/hour unauthenticated — one E2E run uses ~6, but a
   few runs in a session exhaust it and every repo chip "fails" for the wrong
   reason. Use the gh CLI's token when it is there (5000/hour). */
let GH_TOKEN = process.env.GITHUB_TOKEN || '';
if (!GH_TOKEN) {
  try {
    GH_TOKEN = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch { /* not installed / not logged in — fall back to anonymous */ }
}
const GH_HEADERS = { 'user-agent': UA, accept: 'application/vnd.github+json' };
if (GH_TOKEN) GH_HEADERS.authorization = 'Bearer ' + GH_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWith(url, init, tries = 2) {
  for (let i = 0; i < tries; i++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 25000);
    try {
      return await fetch(url, { ...init, signal: ctl.signal });
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1200);           // one retry: these hosts rate-limit bursts
    } finally {
      clearTimeout(t);
    }
  }
}

async function probe(url, { wantBody = false } = {}) {
  const base = { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, redirect: 'follow' };
  try {
    // Files: never download them — HEAD, then a 2 KB ranged GET if HEAD is refused.
    let res = await fetchWith(url, { ...base, method: 'HEAD' });
    if (res.status >= 400) {
      res = await fetchWith(url, { ...base, headers: { ...base.headers, range: 'bytes=0-2047' } });
    }
    const ct = (res.headers.get('content-type') || '').split(';')[0];
    let body = '';
    if (wantBody && ct.includes('html')) {
      const g = await fetchWith(url, { ...base, headers: { ...base.headers, range: 'bytes=0-131071' } });
      if (g.ok || g.status === 206) body = await g.text();
    }
    return {
      status: res.status,
      finalUrl: res.url || url,
      type: ct,
      length: res.headers.get('content-length') || '',
      title: '',
      body,
    };
  } catch (e) {
    return { status: 0, finalUrl: url, type: '', length: '', title: '', error: String(e.message || e) };
  }
}

// ── store pages: the destination must NAME the app, not merely answer 200
async function verifyStore(url, token) {
  const base = { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }, redirect: 'follow' };
  // addons.mozilla.org serves a JS "Client Challenge" to scripted clients, which
  // says nothing about the extension — ask their API instead.
  if (/addons\.mozilla\.org/.test(url)) {
    const slug = (url.match(/addon\/([^/]+)/) || [])[1] || '';
    try {
      const r = await fetchWith('https://addons.mozilla.org/api/v5/addons/addon/' + slug + '/', {
        headers: { 'user-agent': UA, accept: 'application/json' }, redirect: 'follow',
      });
      const j = r.status === 200 ? await r.json() : null;
      const name = j && j.name ? (j.name.en || Object.values(j.name)[0]) : '';
      return {
        status: r.status, finalUrl: url, type: 'application/json', length: '', title: name || '',
        ok: r.status === 200 && !!name && String(name).toLowerCase().includes(token),
        detail: `AMO api ${r.status} name="${name}"`,
      };
    } catch (e) {
      return { status: 0, finalUrl: url, type: '', length: '', title: '', ok: false, detail: 'AMO api error ' + e.message };
    }
  }
  let res = await fetchWith(url, { ...base, headers: { ...base.headers, range: 'bytes=0-65535' } });
  for (let i = 0; i < 2 && res.status === 429; i++) {     // Apple/Google throttle bursts
    await sleep(4000);
    res = await fetchWith(url, { ...base, headers: { ...base.headers, range: 'bytes=0-65535' } });
  }
  if (res.status === 403 || res.status === 416) res = await fetchWith(url, base);
  const ct = (res.headers.get('content-type') || '').split(';')[0];
  let body = '';
  if (ct.includes('html')) body = await res.text();
  const title = (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [, ''])[1].replace(/\s+/g, ' ').trim();
  /* Some listings ship a generic <title> ("Roku") and put the name in the body —
     match against both, and report which one carried it. */
  const haystack = (title + ' ' + body).toLowerCase();
  const ok = res.status < 400 && !!token && haystack.includes(token);
  return {
    status: res.status, finalUrl: res.url || url, type: ct, length: res.headers.get('content-length') || '', title,
    ok,
    detail: ok ? `title/body names ${token}` : `no "${token}" in title or body (title="${title.slice(0, 40)}", ${body.length} bytes)`,
  };
}

// ── collect chips exactly as the page defines them
const chips = [];
for (const m of dlBlock.matchAll(/\n {2}([a-z][a-z0-9_]*): \[([\s\S]*?)\n {2}\],/g)) {
  const key = m[1];
  for (const e of m[2].matchAll(/\{ p: '([a-z][a-z0-9_]*)', (repo: '([^']+)', match: '([^']*)'|url: '([^']+)') \}/g)) {
    chips.push({ key, plat: e[1], repo: e[3], match: e[4], url: e[5] });
  }
}
/* The parser is shape-specific, so a reformatted entry would be dropped and the
   run would still pass on the remainder. Count the declared entries and refuse
   to run if the parse lost any. */
const declaredChips = (dlBlock.match(/\{ p: '/g) || []).length;
const parsedChips = chips.length;
if (parsedChips !== declaredChips || parsedChips === 0) {
  console.error(`FAIL: ${declaredChips} chip entries declared, ${parsedChips} parsed — the parser no longer matches the page`);
  process.exit(1);
}

// ── resolve repo-backed chips from the live release, same rule the page uses
const repoAssets = new Map();
async function assetsFor(repo) {
  if (repoAssets.has(repo)) return repoAssets.get(repo);
  let assets = [];
  let error = '';
  try {
    // ONE request, carrying the token — fetching unauthenticated first doubled
    // the request count and bypassed GH_TOKEN entirely.
    const res = await fetchWith('https://api.github.com/repos/' + repo + '/releases/latest', { headers: GH_HEADERS, redirect: 'follow' });
    if (res.ok) {
      const j = await res.json();
      assets = (j.assets || []).map((a) => ({ name: a.name, url: a.browser_download_url }));
    } else {
      const reset = res.headers.get('x-ratelimit-reset');
      error = `GitHub API ${res.status}${reset ? ' (rate limit resets ' + new Date(reset * 1000).toISOString() + ')' : ''}` +
              (GH_TOKEN ? '' : ' — no token, 60 requests/hour');
    }
  } catch (e) {
    error = 'GitHub API request failed: ' + (e.message || e);
  }
  const out = { assets, error };
  repoAssets.set(repo, out);
  if (error) console.log(`  ! ${repo}: ${error}`);
  return out;
}

const resolved = [];
for (const c of chips) {
  if (c.repo) {
    const { assets, error } = await assetsFor(c.repo);
    let hit = null;
    try {
      const re = new RegExp(c.match.replace(/\\\\/g, '\\'), 'i');
      hit = assets.find((a) => re.test(a.name)) || null;
    } catch (e) {
      error = `bad match pattern ${JSON.stringify(c.match)}: ${e.message}`;
    }
    resolved.push({ ...c, href: hit ? hit.url : null, file: hit ? hit.name : null, ghError: error });
  } else {
    resolved.push({ ...c, href: c.url, file: null });
  }
}

// ── probe every destination (bounded concurrency)
const results = [];
const queue = [...resolved];
async function worker() {
  while (queue.length) {
    const c = queue.shift();
    try {
      // Filter placeholders BEFORE URL parsing: new URL('#') throws, which used
      // to reject the whole Promise.all and abort the run.
      if (!c.href || /^(#|javascript:)/i.test(c.href)) {
        results.push({ ...c, isStore: false, pageToken: '', probe: { status: 0, type: '', title: '', error: 'placeholder href ' + (c.href || '(none)') } });
        continue;
      }
      if (!c.href) { results.push({ ...c, probe: { status: 0, type: '', title: '', error: c.ghError || 'no asset matched' } }); continue; }
      const host = new URL(c.href).host;
      const isStore = !c.repo && STORE_HOSTS.test(host);
      const pageToken = PAGE_TOKEN[c.key + '/' + c.plat] || '';
      const p = isStore
        ? await verifyStore(c.href, SERVICE_TOKEN[c.key] || '')
        : await probe(c.href, { wantBody: !!pageToken });
      results.push({ ...c, isStore, pageToken, probe: p });
    } catch (e) {
      // One bad chip must not abort the run — record it against its own key.
      results.push({ ...c, isStore: false, pageToken: '', probe: { status: 0, type: '', title: '', error: 'probe threw: ' + (e.message || e) } });
    }
  }
}
await Promise.all(Array.from({ length: 5 }, worker));

// ── assert
const failures = [];
const notes = [];
for (const c of results.sort((a, b) => (a.key + a.plat).localeCompare(b.key + b.plat))) {
  const p = c.probe;
  const tag = `${c.key}/${c.plat}`;
  const line = `${String(p.status).padEnd(4)} ${p.type.padEnd(26)} ${tag.padEnd(22)} ${(c.file || c.href || '').slice(0, 78)}`;
  if (VERBOSE) console.log(line);

  if (!c.href) { failures.push(`${tag}: ${c.ghError || 'repo asset matched nothing'}`); continue; }
  if (/^(#|javascript:)/.test(c.href)) { failures.push(`${tag}: placeholder href ${c.href}`); continue; }
  if (!p.status || p.status >= 400) { failures.push(`${tag}: HTTP ${p.status || p.error} ${c.href}`); continue; }

  if (c.repo) {
    // a direct download must be a file, not the release page
    if (!p.type || p.type === 'text/html') { failures.push(`${tag}: returned a PAGE (${p.type}) not a file`); continue; }
    const want = PLAT_EXT[c.plat];
    if (want && !want.some((ext) => (c.file || '').toLowerCase().endsWith(ext))) {
      failures.push(`${tag}: ${c.file} is not a ${want.join('/')} build`);
    }
    if (!/^https:\/\/(github\.com|release-assets\.githubusercontent\.com)\//.test(p.finalUrl)) {
      failures.push(`${tag}: left GitHub (${p.finalUrl})`);
    }
  } else if (c.isStore) {
    /* The anti-fake check: a store link that answers 200 on the wrong app, or
       on a "not available" page, still looks fine to a link checker. The page
       must name the app (title OR body; AMO is checked via its API). */
    if (!p.ok) failures.push(`${tag}: ${p.detail || 'store page does not name the app'}`);
  } else if (c.pageToken) {
    /* A vendor page must still OFFER the platform this chip promises. */
    if (!p.body) {
      failures.push(`${tag}: could not read the page to verify it offers "${c.pageToken}"`);
    } else if (!p.body.toLowerCase().includes(c.pageToken)) {
      failures.push(`${tag}: page does not mention "${c.pageToken}" — that platform may be gone`);
    }
  } else if (p.type && p.type !== 'text/html') {
    /* A vendor installer endpoint (Bitwarden) — a file, so no title to check,
       but it must not be an HTML error page dressed as a download. */
    if (!p.length) notes.push(`${tag}: install endpoint served ${p.type} with no content-length`);
  } else {
    notes.push(`${tag}: vendor page (no title assertion) — ${p.finalUrl.slice(0, 70)}`);
  }
}

// ── duplicate destinations (info only: one app legitimately serves several platforms)
const byHref = {};
for (const c of results) if (c.href) (byHref[c.href] ||= []).push(`${c.key}/${c.plat}`);
const shared = Object.entries(byHref).filter(([, v]) => v.length > 1);

console.log('');
console.log(`chips: ${results.length}  |  repos: ${repoAssets.size}  |  destinations: ${Object.keys(byHref).length}`);
for (const [href, who] of shared) console.log(`  shared: ${who.join(' + ')} -> ${href.slice(0, 70)}`);
for (const n of notes) console.log('  note: ' + n);
if (failures.length) {
  console.log('\nFAILED:');
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('\nPASS e2e: every chip resolves, files are files, store pages name the right app');
