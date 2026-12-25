/* Download chips: EVERY service must land somewhere real.
 *
 * Chips used to send members to vendor marketing pages (moonfin.io/#clients,
 * jellyfin.org/downloads ×9). Most clients embed the version in their asset
 * filenames, so a hardcoded URL dies at each release; a chip therefore either
 * names a `repo` + `match` regex resolved from that repo's latest release, or a
 * verified store/installer URL.
 *
 * This test fails if a guide loses its download section, an entry has no
 * destination, a matcher no longer compiles, an unknown platform appears, or
 * the client starts fetching GitHub directly (release assets carry no CORS
 * headers — that fetch is blocked and the chips would silently fall back).
 *
 *   node test-downloads.js          structure only (offline, part of npm test)
 *   node test-downloads.js --live   also assert every regex matches a real asset
 */
const fs = require('fs');
const assert = require('assert');

const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');

// ── extract the pieces under test
const dlStart = html.indexOf('const DL_PLATFORMS = {');
const dlEnd = html.indexOf('\nconst GUIDES = {', dlStart);
assert(dlStart > 0 && dlEnd > dlStart, 'DL_PLATFORMS block not found');
const dl = html.slice(dlStart, dlEnd);

const guideKeys = [...html.slice(dlEnd, dlEnd + 40000).matchAll(/\n {2}([a-z][a-z0-9_]*): \{/g)].map((m) => m[1]);
const platKeys = [...html.matchAll(/\n {2}([a-z]+): \{ name: /g)].map((m) => m[1]);

// ── the platform map must know every platform the table uses
const usedPlats = [...new Set([...dl.matchAll(/p: '([a-z]+)'/g)].map((m) => m[1]))];
for (const p of usedPlats) {
  assert(platKeys.includes(p), `platform '${p}' has no PLAT entry — chip would render blank`);
}

// ── every guide has a download section (this is the whole point of the ticket)
const dlKeys = [...dl.matchAll(/\n {2}([a-z][a-z0-9_]*): \[/g)].map((m) => m[1]);
const missing = guideKeys.filter((k) => !dlKeys.includes(k));
assert.deepStrictEqual(missing, [], 'guides with no download section: ' + missing.join(', '));
console.log(`ok   coverage: ${guideKeys.length}/${guideKeys.length} guides have platform chips`);

// ── no vendor hub page survives where it used to dump every platform
assert(!/moonfin\.io\/#clients/.test(html), 'moonfin.io hub page is back');
const jfHubUses = (dl.match(/jellyfin\.org\/downloads/g) || []).length;
assert(jfHubUses <= 2, 'jellyfin.org/downloads is back as a catch-all (' + jfHubUses + ' uses; only Roku/Kodi should use it)');

// ── every entry resolves to something, and every regex compiles
const STORE_PLATS = new Set(['ios', 'android', 'androidtv', 'firetv', 'appletv', 'roku', 'xbox']);
const STORE_RE = /^https:\/\/(play\.google\.com|apps\.apple\.com|apps\.microsoft\.com|www\.amazon\.com|channelstore\.roku\.com)\//;
const repos = new Map();
let chipCount = 0;
for (const m of dl.matchAll(/\{ p: '([a-z]+)', (repo: '([^']+)', match: '([^']*)'|url: '([^']+)') \}/g)) {
  const [, plat, , repo, match, url] = m;
  chipCount++;
  /* `match` is captured from JS SOURCE, where a regex escape is written `\\.`.
     Normalise before compiling or every matcher looks for a literal backslash. */
  const pattern = match ? match.replace(/\\\\/g, '\\') : '';
  /* Store-first: a phone/console/TV chip must open the official store listing,
     never a GitHub release file (an .apk there is a sideload — owner report).
     Checked before the repo/url split so a repo: entry cannot slip past. */
  if (STORE_PLATS.has(plat)) {
    assert(!repo, `${plat} chip is a repo asset, not an official store listing: ${repo}`);
    assert(STORE_RE.test(url || ''), `${plat} chip is not an official store listing: ${url}`);
  }
  if (repo) {
    assert(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo), `bad repo for ${plat}: ${repo}`);
    assert(pattern, `${plat} (${repo}) has a repo but no match regex`);
    assert.doesNotThrow(() => new RegExp(pattern, 'i'), `${plat} matcher does not compile: ${pattern}`);
    if (!repos.has(repo)) repos.set(repo, []);
    repos.get(repo).push({ plat, match: pattern });
  } else {
    assert(/^https:\/\//.test(url), `${plat} url is not absolute https: ${url}`);
    /* moonfin.io was fully replaced; jellyfin.org/downloads legitimately remains
       for Roku + Kodi (no verifiable direct channel/repo URL), capped below. */
    assert(!/^https:\/\/(www\.)?moonfin\.io\/#clients/.test(url), `${plat} still points at the moonfin.io clients page`);
  }
}
assert(chipCount >= 35, 'expected the full chip table, parsed only ' + chipCount);
/* 2 after the store-first pass: desktop apps with no store listing (AFFiNE and
   Jellyfin Windows/macOS) are the only repo-resolved chips left. */
assert(repos.size >= 2, 'expected the GitHub-backed clients to be resolved by repo, found ' + repos.size);
console.log(`ok   entries: ${chipCount} chips, ${repos.size} repos resolved at runtime`);

// ── the resolution path must stay same-origin
assert(!/fetch\(\s*'https:\/\/api\.github\.com/.test(html), 'client must not call api.github.com directly');
assert(!/fetch\(\s*GH_LATEST/.test(html), 'client must not fetch a GitHub release page directly');
assert(/fetch\('\/api\/dl\/latest\?repo='/.test(html), 'client must resolve assets through /api/dl/latest');
const worker = fs.readFileSync(__dirname + '/src/index.ts', 'utf8');
assert(worker.includes("path === '/api/dl/latest'"), 'worker resolver route is missing');
assert(/api\.github\.com\/repos\/' \+ repo \+ '\/releases\/latest'/.test(worker), 'worker must read the latest release');
assert(worker.includes('/^[A-Za-z0-9._-]+\\/[A-Za-z0-9._-]+$/.test(repo)'), 'worker must validate the repo it proxies');
assert(!worker.includes('/api/media/moonfin-version'), 'the Moonfin-only route should be gone (superseded by /api/dl/latest)');

// ── optional: prove each matcher selects a real asset right now
if (process.argv.includes('--live')) {
  const https = require('https');
  const get = (url) => new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'msp-test', accept: 'application/vnd.github+json' } }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject);
  });
  (async () => {
    let bad = 0;
    for (const [repo, entries] of repos) {
      const r = await get('https://api.github.com/repos/' + repo + '/releases/latest');
      if (r.status !== 200) { console.log(`FAIL ${repo}: HTTP ${r.status}`); bad++; continue; }
      const assets = (JSON.parse(r.body).assets || []).map((a) => a.name);
      for (const { plat, match } of entries) {
        const re = new RegExp(match, 'i');
        const hit = assets.find((n) => re.test(n));
        console.log(`${hit ? 'ok  ' : 'FAIL'} ${repo} ${plat.padEnd(10)} -> ${hit || 'NO MATCH (' + assets.length + ' assets)'}`);
        if (!hit) bad++;
      }
    }
    assert.strictEqual(bad, 0, bad + ' matcher(s) select nothing — those chips would fall back to the release page');
    console.log('PASS live: every matcher selects a real asset');
  })().catch((e) => { console.error(e); process.exit(1); });
} else {
  console.log('PASS download chips: every guide covered, every entry resolves, same-origin resolver');
}
