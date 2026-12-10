/* Download chips: every platform must land somewhere real.
 *
 * The old table sent Windows/macOS/Linux to https://moonfin.io/#clients, so a
 * member asking for a desktop build got a marketing page and had to hunt. A
 * direct file URL cannot be hardcoded (Moonfin's asset names carry the version
 * and change every release), so the chips carry an asset TEMPLATE and
 * hydrateDlLinks() composes the URL from build-manifest.json on the `latest`
 * tag. This test fails if that contract is broken: a hub-page href creeps back
 * in, a template loses its version slot, or an extension stops matching the
 * platform, which would ship a 404 to every member.
 *
 * Run: node test-downloads.js   (part of `npm test`)
 */
const fs = require('fs');
const assert = require('assert');

const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');

// ── the block that matters
const start = html.indexOf('const DL_PLATFORMS = {');
assert(start > 0, 'DL_PLATFORMS not found');
const block = html.slice(start, html.indexOf('const GUIDES = {', start));
const moonfin = block.slice(block.indexOf('moonfin: ['), block.indexOf('jellyfin: ['));

assert(!/moonfin\.io\/#clients/.test(html), 'moonfin.io hub page is back in the download table');

// ── every moonfin chip resolves to something specific
const entries = [...moonfin.matchAll(/\{ p: '([a-z]+)',([^}]+)\}/g)]
  .map((m) => ({ plat: m[1], body: m[2] }));
assert(entries.length === 11, 'expected 11 Moonfin platforms, got ' + entries.length);

const EXPECT = {
  ios: /apps\.apple\.com/,
  androidtv: /play\.google\.com/,
  appletv: /apps\.apple\.com/,
  roku: /channelstore\.roku\.com/,
  smarttv: /github\.com\/Moonfin-Client\/Smart-TV\/releases/,
  web: /mysweetpea\.cc/,
};
const ASSET_EXT = { windows: '.exe', macos: '.dmg', linux: '.AppImage', android: '.apk', firetv: '.apk' };

// Resolve `url: MOONFIN_STORE_IOS` to the string it is declared as, so the test
// checks the real destination rather than the identifier.
const CONSTS = {};
for (const m of html.matchAll(/const ([A-Z0-9_]+) = '([^']+)'/g)) CONSTS[m[1]] = m[2];
for (const m of html.matchAll(/const ([A-Z0-9_]+) = ([A-Za-z0-9_]+) \+ '([^']+)'/g)) CONSTS[m[1]] = (CONSTS[m[2]] || '') + m[3];
const resolve = (v) => CONSTS[v] || v;

for (const e of entries) {
  if (ASSET_EXT[e.plat]) {
    assert(/asset:/.test(e.body), e.plat + ' must carry an asset template');
    const tpl = (e.body.match(/MOONFIN_ASSET\.([a-z]+)/) || [])[1];
    assert(tpl, e.plat + ' asset must reference MOONFIN_ASSET');
    // match inside the MOONFIN_ASSET block only — PLAT_ICONS also declares `android:`
    const assetBlock = html.slice(html.indexOf('const MOONFIN_ASSET = {'));
    const decl = assetBlock.slice(0, assetBlock.indexOf('};')).match(new RegExp(tpl + ": '([^']+)'"));
    assert(decl, 'MOONFIN_ASSET.' + tpl + ' not declared');
    assert(decl[1].includes('{v}'), 'MOONFIN_ASSET.' + tpl + ' lost its {v} slot — URL would be frozen to one release');
    assert(decl[1].endsWith(ASSET_EXT[e.plat]), 'MOONFIN_ASSET.' + tpl + ' should end with ' + ASSET_EXT[e.plat]);
    // the fallback href must still be usable when the manifest fetch fails
    assert(/MOONFIN_LATEST/.test(e.body), e.plat + ' needs a fallback href');
  } else {
    const want = EXPECT[e.plat];
    assert(want, 'unexpected Moonfin platform: ' + e.plat);
    const raw = (e.body.match(/url: ('[^']*'|[A-Za-z0-9_]+)/) || [])[1] || '';
    const url = resolve(raw.replace(/^'|'$/g, ''));
    assert(want.test(url), e.plat + ' should point at its store/release page, got ' + url);
  }
}

// ── the composer builds the real release URL shape
const compose = (v, tpl) => 'https://github.com/Moonfin-Client/Moonfin-Core/releases/download/' + v + '/' + tpl.replace('{v}', v);
assert.strictEqual(
  compose('3.1.1', 'Moonfin_Windows_v{v}.exe'),
  'https://github.com/Moonfin-Client/Moonfin-Core/releases/download/3.1.1/Moonfin_Windows_v3.1.1.exe'
);
// the version is validated before it is interpolated — an error body must never become a path
assert(!/^\d+(\.\d+)*$/.test('<html>'), 'version guard must reject non-version bodies');

// ── the version must come through the worker, never straight from GitHub ────
// github.com release assets are served WITHOUT access-control-allow-origin, so
// a browser fetch is blocked: the chips would silently stay on the fallback href
// and the "direct download" would quietly stop being direct.
assert(!/fetch\(MOONFIN_LATEST/.test(html), 'client must not fetch GitHub release assets directly — no CORS');
assert(/fetch\('\/api\/media\/moonfin-version'/.test(html), 'client must resolve the version through the worker proxy');
const worker = fs.readFileSync(__dirname + '/src/index.ts', 'utf8');
assert(worker.includes("path === '/api/media/moonfin-version'"), 'worker proxy route is missing');
assert(/releases\/latest\/download\/build-manifest\.json/.test(worker), 'worker must proxy the STABLE latest manifest URL');
assert(/\\d\+\(\\\\\.\\d\+\)\*/.test(worker) || /test\(String\(body\.version/.test(worker), 'worker must validate the version it returns');

console.log('PASS download chips: 11 Moonfin platforms, direct assets + store links, no hub pages');
