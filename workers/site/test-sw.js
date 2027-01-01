const assert = require('node:assert/strict');
const fs = require('node:fs');
const src = fs.readFileSync('sw.js', 'utf8');
const handlers = {};
const self = { location: new URL('https://mysweetpea.cc/'), addEventListener: (n, fn) => { handlers[n] = fn; }, skipWaiting: async () => {}, clients: { claim: async () => {} } };
const store = new Map();
const cache = { put: async (req, res) => { store.set(req.url, res); }, match: async (req) => store.get(typeof req === 'string' ? new URL(req, self.location).href : req.url) };
const caches = { open: async () => cache, match: cache.match, keys: async () => [], delete: async () => true };
let upstreamCalls = 0;
let fetchBehavior = async (req) => { upstreamCalls++; return new Response('fresh-' + upstreamCalls, { status: 200, headers: { 'content-type': 'text/plain' } }); };
const fetchMock = (...a) => fetchBehavior(...a);
new Function('self', 'caches', 'fetch', src)(self, caches, fetchMock);

(async () => {
  let responded = false;
  handlers.fetch({ request: new Request('https://mysweetpea.cc/api/auth/state'), respondWith: () => { responded = true; }, waitUntil: () => {} });
  assert.equal(responded, false, '/api/auth/state must bypass the service-worker cache');
  assert.equal(upstreamCalls, 0, 'the SW must not consume private API traffic');

  store.set('https://mysweetpea.cc/assets/js/site.js', new Response('old'));
  const waits = [];
  let responsePromise;
  handlers.fetch({ request: new Request('https://mysweetpea.cc/assets/js/site.js'), respondWith: p => { responsePromise = p; }, waitUntil: p => waits.push(Promise.resolve(p)) });
  const response = await responsePromise;
  assert.equal(await response.text(), 'old', 'cached asset should serve immediately');
  await Promise.all(waits);
  assert.equal(upstreamCalls, 1);
  assert.equal(await (await cache.match('https://mysweetpea.cc/assets/js/site.js')).text(), 'fresh-1', 'background revalidation must be kept alive');
  // Offline navigation: an uncached route must get a real offline page (503), never
  // the homepage HTML under a 200; cached home IS served for '/' offline.
  fetchBehavior = async () => { throw new TypeError('network down'); };
  store.set('https://mysweetpea.cc/index.html', new Response('<html>cached home mysweetpea</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  const navFetch = async (url) => {
    let p = null;
    const req = { url, method: 'GET', mode: 'navigate', headers: { get: (k) => (String(k).toLowerCase() === 'accept' ? 'text/html' : null) } };
    handlers.fetch({ request: req, respondWith: (x) => { p = x; }, waitUntil: () => {} });
    return p;
  };
  const offRedeem = await navFetch('https://mysweetpea.cc/redeem');
  assert.equal(offRedeem.status, 503, 'uncached /redeem offline must not fake 200 home page');
  assert.ok((await offRedeem.text()).includes('offline'), 'offline body explains offline state');
  const offHome = await navFetch('https://mysweetpea.cc/');
  assert.equal(offHome.status, 200);
  assert.ok((await offHome.text()).includes('cached home'), 'cached home serves for / offline');
  // Precache via cache.addAll('/index.html') (307 -> /) stores redirected:true responses;
  // returning those directly to a navigation respondWith fails with net::ERR_FAILED.
  const red = new Response('<html>redirected cached home</html>', { status: 200, headers: { 'content-type': 'text/html', 'location': 'https://mysweetpea.cc/' } });
  Object.defineProperty(red, 'redirected', { value: true });
  store.set('https://mysweetpea.cc/index.html', red);
  const offRed = await navFetch('https://mysweetpea.cc/');
  assert.equal(offRed.redirected, false, 'offline home must not return redirected:true cached response');
  assert.equal(offRed.headers.get('location'), null, 'offline home must not carry Location header');
  assert.ok((await offRed.text()).includes('redirected cached home'));

  console.log('PASS private APIs bypass SW caching; static SWR revalidation is awaited; offline fallback is honest');
})().catch(e => { console.error(e); process.exit(1); });
