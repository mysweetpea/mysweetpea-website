import assert from 'node:assert/strict';
import worker from './src/index.ts';
import { flight } from './src/lib/single-flight.mjs';

class MemoryKV {
  constructor() { this.map = new Map(); this.lists = 0; this.reads = 0; this.failKeys = new Set(); }
  async get(key) {
    this.reads++;
    if (this.failKeys.has(key)) throw new Error('KV unavailable: ' + key);
    return this.map.get(key) ?? null;
  }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = '' } = {}) { this.lists++; return { keys: [...this.map.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true, cursor: null }; }
}
const kv = new MemoryKV();
const cacheStore = new Map();
const realCaches = globalThis.caches;
globalThis.caches = { default: {
  match: async req => { const hit = cacheStore.get(req.url); return hit ? hit.clone() : undefined; },
  put: async (req, res) => { cacheStore.set(req.url, res.clone()); },
  delete: async req => cacheStore.delete(req.url),
} };
const ctx = { waitUntil: p => Promise.resolve(p).catch(() => {}), passThroughOnException: () => {} };
const env = {
  SESSIONS: kv,
  AUTH_ISSUER: 'https://auth.example/application/o/dashboard',
  AUTH_BASE: 'https://auth.example',
  AUTHENTIK_CLIENT_ID: 'client',
  MSP_INTERNAL_HEADER: 'internal',
  APP_URL: 'https://dashboard.mysweetpea.cc',
  BOT_ADMIN_TOKEN: 'bot',
};
const jwt = exp => `x.${Buffer.from(JSON.stringify({ iat: exp - 900, exp })).toString('base64url')}.x`;
const validSession = () => ({ at: 'not-a-jwt', rt: 'refresh', sub: 'user-1', username: 'member', name: 'Member', email: 'member@example.com', created: Date.now() });
const request = (path, options = {}) => new Request('https://dashboard.mysweetpea.cc' + path, options);
const cookie = sid => ({ cookie: `msp_dash_session=${sid}` });
let fetchImpl = async () => { throw new Error('unexpected fetch'); };
const memberMe = (groups = ['sweetpea'], active = true) => Response.json({
  user: { pk: 'user-1', username: 'member', name: 'Member', email: 'member@example.com', is_active: active, groups: groups.map(name => ({ name })) },
});
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => fetchImpl(...args);

try {
  // Expired access + rejected refresh must not authorize a protected route.
  kv.map.clear(); cacheStore.clear();
  const expired = { ...validSession(), at: jwt(Math.floor(Date.now() / 1000) - 3600), created: 1 };
  kv.map.set('sess:expired', JSON.stringify(expired));
  fetchImpl = async () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  let res = await worker.handle(request('/api/avatar/meta', { headers: cookie('expired') }), env, ctx);
  assert.equal(res.status, 401, 'expired session with rejected refresh must be unauthorized');
  assert.equal(kv.map.has('sess:expired'), false, 'dead session must be deleted');

  // A sibling origin is same-site, but it is not the dashboard origin.
  fetchImpl = async () => memberMe();
  kv.map.clear(); cacheStore.clear(); kv.map.set('sess:valid', JSON.stringify(validSession()));
  res = await worker.handle(request('/api/referral', {
    method: 'POST', headers: { ...cookie('valid'), origin: 'https://other.mysweetpea.cc', 'content-type': 'text/plain' },
    body: JSON.stringify({ name: 'Friend', service: 'Moonfin' }),
  }), env, ctx);
  assert.equal(res.status, 403, 'sibling-origin mutation must be rejected');

  res = await worker.handle(request('/api/bug', {
    method: 'POST', headers: { ...cookie('valid'), origin: env.APP_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ where: {}, what: 'broken' }),
  }), env, ctx);
  assert.equal(res.status, 400, 'non-string bug metadata must be rejected');

  // Two cold callers share one upstream Authentik request.
  kv.map.clear(); cacheStore.clear(); kv.map.set('sess:valid', JSON.stringify(validSession()));
  let authCalls = 0;
  fetchImpl = async url => {
    if (String(url).endsWith('/core/users/me/')) return memberMe();
    authCalls++; await new Promise(r => setTimeout(r, 30)); return Response.json({ results: [] });
  };
  const [r1, r2] = await Promise.all([
    worker.handle(request('/api/sessions', { headers: cookie('valid') }), env, ctx),
    worker.handle(request('/api/sessions', { headers: cookie('valid') }), env, ctx),
  ]);
  assert.equal(r1.status, 200); assert.equal(r2.status, 200);
  assert.equal(authCalls, 1, 'cold/stale SWR requests must share one producer');
  assert.deepEqual(await r1.json(), { results: [] }); assert.deepEqual(await r2.json(), { results: [] });

  // Upstream failures must not overwrite the cache as a successful session list,
  // and cold failures must surface as 503 (never fake HTTP 200 items:[]).
  kv.map.clear(); cacheStore.clear(); kv.map.set('sess:valid', JSON.stringify(validSession()));
  let failedCalls = 0;
  fetchImpl = async url => {
    if (String(url).endsWith('/core/users/me/')) return memberMe();
    failedCalls++; return Response.json({ results: [] }, { status: 500 });
  };
  const e1 = await worker.handle(request('/api/sessions', { headers: cookie('valid') }), env, ctx).catch(e => e);
  const e2 = await worker.handle(request('/api/sessions', { headers: cookie('valid') }), env, ctx).catch(e => e);
  assert.equal(e1 && e1.constructor && e1.constructor.name, 'UpstreamUnavailableError', 'cold failure rejects swrJson');
  assert.equal(e2 && e2.constructor && e2.constructor.name, 'UpstreamUnavailableError');
  assert.equal(failedCalls, 2, 'failed upstream responses must be retried, not cached');
  const w503 = await (await import('./src/index.ts')).default.fetch(request('/api/sessions', { headers: cookie('valid') }), env, ctx);
  assert.equal(w503.status, 503, 'default.fetch must surface cold SWR failure as HTTP 503');

  // A callback without the browser's pre-auth binding cookie is login CSRF.
  kv.map.clear(); cacheStore.clear();
  kv.map.set('pkce:teststate', JSON.stringify({ v: 'verifier', b: 'not-used-without-cookie' }));
  let tokenCalls = 0;
  fetchImpl = async url => {
    if (String(url).endsWith('/token/')) { tokenCalls++; return Response.json({ access_token: 'at', refresh_token: 'rt' }); }
    return Response.json({ user: { pk: 'user-1', username: 'member', name: 'Member', email: 'member@example.com', is_active: true, groups: [{ name: 'sweetpea' }] } });
  };
  res = await worker.handle(request('/auth/callback?code=code&state=teststate'), env, ctx);
  assert.equal(res.status, 400, 'OIDC callback must require its browser-binding cookie');
  assert.equal(tokenCalls, 0, 'unbound callbacks must not reach token exchange');

  // Download resolver: proxies GitHub's latest release (release assets carry no
  // CORS headers, so the browser cannot read them) and refuses anything that is
  // not an owner/repo pair. A `javascript:` asset URL must never reach a chip.
  kv.map.clear(); cacheStore.clear();
  kv.map.set('sess:valid', JSON.stringify(validSession()));
  let ghUrl = '';
  fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) {
      ghUrl = String(url);
      return Response.json({ tag_name: 'v1.12.0', assets: [
        { name: 'JellyfinMediaPlayer-1.12.0-windows-x64.exe', browser_download_url: 'https://github.com/dl/win.exe' },
        { name: 'notes.txt', browser_download_url: 'javascript:alert(1)' },
        { name: '', browser_download_url: 'https://github.com/dl/anon' },
      ] });
    }
    return memberMe();
  };
  res = await worker.handle(request('/api/dl/latest?repo=jellyfin/jellyfin-desktop', { headers: cookie('valid') }), env, ctx);
  assert.equal(res.status, 200);
  const dlBody = await res.json();
  assert.equal(dlBody.ok, true, 'resolver must report success');
  assert.deepEqual(dlBody.assets.map(a => a.name), ['JellyfinMediaPlayer-1.12.0-windows-x64.exe'],
    'non-https and nameless assets must be dropped');
  assert.ok(ghUrl.includes('/repos/jellyfin/jellyfin-desktop/releases/latest'), 'must read the latest release: ' + ghUrl);

  res = await worker.handle(request('/api/dl/latest?repo=../etc/passwd', { headers: cookie('valid') }), env, ctx);
  assert.equal(res.status, 400, 'only owner/repo may be proxied');
  res = await worker.handle(request('/api/dl/latest', { headers: cookie('valid') }), env, ctx);
  assert.equal(res.status, 400, 'a missing repo is a bad request, not a GitHub call');

  // Referral history must come from the records themselves, not a lossy index.
  fetchImpl = async () => memberMe();
  kv.map.clear();
  kv.map.set('sess:valid', JSON.stringify(validSession()));
  kv.map.set('referral:a', JSON.stringify({ id: 'a', by: 'user-1', status: 'pending', at: 1 }));
  kv.map.set('referral:b', JSON.stringify({ id: 'b', by: 'user-2', status: 'pending', at: 2 }));
  const referrals = await worker.handle(request('/api/referral', { headers: cookie('valid') }), env, ctx);
  assert.deepEqual((await referrals.json()).referrals.map(r => r.id), ['a']);

  // Existing dashboard sessions are re-authorized briefly and revoked on group loss.
  kv.map.clear(); cacheStore.clear(); kv.map.set('sess:valid', JSON.stringify(validSession()));
  let entitlementCalls = 0;
  fetchImpl = async () => { entitlementCalls++; return memberMe(); };
  for (let i = 0; i < 2; i++) {
    const allowed = await worker.handle(request('/api/referral', { headers: cookie('valid') }), env, ctx);
    assert.equal(allowed.status, 200);
  }
  assert.equal(entitlementCalls, 1, 'positive entitlement must use the five-minute cache');
  cacheStore.clear();
  fetchImpl = async () => memberMe(['other']);
  res = await worker.handle(request('/api/referral', { headers: cookie('valid') }), env, ctx);
  assert.equal(res.status, 401, 'group revocation must invalidate an existing session');
  assert.equal(kv.map.has('sess:valid'), false);
  kv.map.set('sess:valid', JSON.stringify(validSession()));
  fetchImpl = async () => Response.json({}, { status: 500 });
  res = await worker.handle(request('/api/referral', { headers: cookie('valid') }), env, ctx);
  assert.equal(res.status, 503, 'identity outages must not look like revocation');
  assert.equal(kv.map.has('sess:valid'), true, 'temporary outage must not delete the session');

  // The real interstitial + cookie completes a legitimate login round-trip.
  kv.map.clear(); cacheStore.clear();
  const login = await worker.handle(request('/auth/login'), env, ctx);
  assert.equal(login.status, 200);
  const loginCookie = (login.headers.getSetCookie() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('msp_login=')) || '';
  assert.ok(loginCookie.startsWith('msp_login='));
  const loginHtml = await login.text();
  const targetMatch = loginHtml.match(/location\.replace\("([^"]+)"\)/);
  assert.ok(targetMatch, 'login interstitial must carry the authorize URL');
  const authorize = new URL(targetMatch[1]);
  const state = authorize.searchParams.get('state');
  assert.ok(state);
  fetchImpl = async url => {
    if (String(url).endsWith('/token/')) return Response.json({ access_token: 'at', refresh_token: 'rt' });
    return Response.json({ user: { pk: 'user-1', username: 'member', name: 'Member', email: 'member@example.com', is_active: true, groups: [{ name: 'sweetpea' }] } });
  };
  const callback = await worker.handle(request('/auth/callback?code=code&state=' + state, { headers: { cookie: loginCookie } }), env, ctx);
  assert.equal(callback.status, 200, 'bound login callback must succeed');
  assert.equal([...kv.map.keys()].filter(k => k.startsWith('sess:')).length, 1);
  assert.ok(kv.map.get('pkce:' + state), 'PKCE state stays for its TTL so a dropped callback can be retried');

  // A retried callback (same state + binding cookie) after a dropped response
  // must land the session it already made, not answer "Invalid OAuth state".
  let retryTokenCalls = 0;
  const beforeRetry = fetchImpl;
  fetchImpl = async url => { retryTokenCalls++; return beforeRetry(url); };
  const retry = await worker.handle(request('/auth/callback?code=code&state=' + state, { headers: { cookie: loginCookie } }), env, ctx);
  assert.equal(retry.status, 200, 'a retried callback must still land');
  assert.equal(retryTokenCalls, 0, 'a retry must not re-exchange the spent code');
  assert.equal([...kv.map.keys()].filter(k => k.startsWith('sess:')).length, 1, 'a retry must reuse the session');
  const unbound = await worker.handle(request('/auth/callback?code=code&state=' + state), env, ctx);
  assert.equal(unbound.status, 400, 'a state replay without the binding cookie is still refused');
  fetchImpl = beforeRetry;

  // Active Authentik account is not enough: dashboard membership is explicit.
  const login2 = await worker.handle(request('/auth/login'), env, ctx);
  const cookie2 = (login2.headers.getSetCookie() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('msp_login=')) || '';
  const state2 = new URL((await login2.text()).match(/location\.replace\("([^"]+)"\)/)[1]).searchParams.get('state');
  fetchImpl = async url => {
    if (String(url).endsWith('/token/')) return Response.json({ access_token: 'at', refresh_token: 'rt' });
    return Response.json({ user: { pk: 'outsider', username: 'outsider', name: 'Outsider', email: 'out@example.com', is_active: true, groups: [{ name: 'other' }] } });
  };
  const denied = await worker.handle(request('/auth/callback?code=code&state=' + state2, { headers: { cookie: cookie2 } }), env, ctx);
  assert.equal(denied.status, 403, 'users without a member group must not create dashboard sessions');
  assert.equal([...kv.map.keys()].filter(k => k.startsWith('sess:')).length, 1);

  // Quick Connect approval page: a member without a session is sent to login
  // with the code preserved; an off-site next is dropped.
  kv.map.clear(); cacheStore.clear();
  res = await worker.handle(request('/quickconnect?code=123456'), env, ctx);
  assert.equal(res.status, 302);
  const qcLoc = res.headers.get('location') || '';
  assert.ok(qcLoc.startsWith('https://dashboard.mysweetpea.cc/auth/login?next='), qcLoc);
  assert.ok(qcLoc.includes(encodeURIComponent('/quickconnect?code=123456')), 'the code survives the login round-trip');
  kv.map.set('sess:qc', JSON.stringify(validSession()));
  res = await worker.handle(request('/quickconnect?code=123456', { headers: cookie('qc') }), env, ctx);
  assert.equal(res.status, 200);
  const qcPage = await res.text();
  assert.ok(qcPage.includes('value="123 456"'), 'the scanned code is prefilled');
  assert.ok(qcPage.includes('/api/media/quickconnect'), 'the page posts the code to the approve endpoint');
  assert.ok(qcPage.includes('Signed in as Member'));
  await worker.handle(request('/auth/login?next=' + encodeURIComponent('//evil.example/x')), env, ctx);
  const pkceKey = [...kv.map.keys()].find(k => k.startsWith('pkce:'));
  assert.equal(JSON.parse(kv.map.get(pkceKey)).n, '', 'off-site next must be dropped');

  // Two members must not share the unplayed feed or a persona token cache.
  // ⚠️ MOONBASE_MOUNT holds the TOKEN ONLY in production (see fullMount). The
  // fixture used to hold a whole URL, which is exactly why a refactor that
  // changed the secret's shape passed CI while every member's personal rows
  // blanked in prod. Keep it token-shaped.
  kv.map.clear(); cacheStore.clear();
  const second = { ...validSession(), sub: 'user-2', username: 'second', name: 'Second', at: 'token-two' };
  kv.map.set('sess:one', JSON.stringify(validSession())); kv.map.set('sess:two', JSON.stringify(second));
  Object.assign(env, { AIOS_UUID: 'service', AIOS_PASSWORD: 'pw', MOONBASE_ADMIN_TOKEN: 'admin', MOONBASE_MOUNT: 'config/mount' });
  const mediaAuth = [];
  const provBodies = [];
  const personaLogins = [];
  const personaNames = [];
  fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('auth.example')) {
      // Distinct display names per member, delivered by authentik (not the
      // session doc), so the Provision body can be asserted.
      const auth = String(options.headers?.authorization || '');
      const name = auth.includes('token-two') ? 'Second Display' : 'Member Display';
      return Response.json({ user: { name, is_active: true, groups: [{ name: 'sweetpea' }] } });
    }
    if (u.endsWith('/Moonfin/Admin/Provision')) {
      const body = JSON.parse(String(options.body || '{}'));
      provBodies.push(body);
      // Echo the persona name like the shim does (no name in the body means
      // the shim names the persona after the username).
      return Response.json({ pin: '123456', name: body.name || body.username, renamed: body.rename ? true : undefined });
    }
    if (u.endsWith('/Users/AuthenticateByName')) {
      const body = JSON.parse(String(options.body || '{}'));
      if (body.Username !== 'service') { personaLogins.push(u); personaNames.push(String(body.Username)); }
      const token = u.includes('/config/mount/') ? (body.Username === 'second' ? 'member-2' : 'member-1') : 'service-token';
      return Response.json({ AccessToken: token });
    }
    if (u.endsWith('/UserViews')) return Response.json({ Items: [{ Id: 'trend', Name: 'Trending Movies' }] });
    if (u.includes('/Items?ParentId=')) {
      const auth = String(options.headers?.authorization || ''); mediaAuth.push(auth);
      const name = auth.includes('member-2') ? 'Second movie' : 'First movie';
      return Response.json({ Items: [{ Id: name, Name: name, Type: 'Movie' }] });
    }
    throw new Error('unexpected media fetch ' + u);
  };
  const one = await worker.handle(request('/api/media/unplayed', { headers: cookie('one') }), env, ctx);
  const two = await worker.handle(request('/api/media/unplayed', { headers: cookie('two') }), env, ctx);
  assert.equal((await one.json()).items[0].name, 'First movie');
  assert.equal((await two.json()).items[0].name, 'Second movie');
  assert.equal(mediaAuth.length, 2, 'each member needs their own upstream query');
  assert.equal(mediaAuth.every(a => a.includes('member-')), true);
  // The persona is keyed by USERNAME and its NAME is the username too — that
  // name is what Moonfin signs in with. The request's display name is only for
  // identifying the member, so it is never sent to Provision (no name, no rename).
  assert.deepEqual(provBodies.map((b) => [b.username, b.tier, 'name' in b, 'rename' in b]),
    [['member', 'sweetpea', false, false], ['second', 'sweetpea', false, false]]);
  // The persona sign-in MUST be an absolute URL on the composed mount path.
  // Concatenating the raw token secret produced 'config/mount/Users/...' —
  // an invalid URL that threw, was swallowed, and blanked every personal row.
  assert.equal(personaLogins.length, 2, 'each member signs in once');
  // Sign-in uses the persona's returned name — the username.
  assert.deepEqual(personaNames, ['member', 'second']);
  assert.equal(personaLogins.every((u) => /^https:\/\/aiostreams\.mysweetpea\.cc\/jellyfin\/service\/config\/mount\/Users\/AuthenticateByName$/.test(u)), true,
    'persona login must use fullMount(env), not the raw secret: ' + personaLogins.join(' | '));

  // A display-name save must NOT touch the Moonfin persona: the sign-in name is
  // the username, the display name only identifies the member in the dashboard.
  kv.map.clear(); kv.failKeys.clear(); cacheStore.clear();
  kv.map.set('sess:prof', JSON.stringify(validSession()));
  Object.assign(env, { AUTHENTIK_ADMIN_TOKEN: 'admin', MOONBASE_ADMIN_TOKEN: 'admin' });
  const profProvisions = [];
  const profPatches = [];
  fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/api/v3/flows/executor/')) {
      const body = options.method === 'POST' ? JSON.parse(String(options.body || '{}')) : {};
      if (body.component === 'ak-stage-password') {
        return Response.json({ component: 'xak-flow-redirect', to: '/', type: 'redirect' });
      }
      return Response.json({ component: body.component || 'ak-stage-identification', challenge: 'c' });
    }
    if (u.endsWith('/api/v3/core/users/me/')) return Response.json({ user: { is_active: true, groups: [{ name: 'sweetpea' }] } });
    if (u.includes('/api/v3/core/users/?username=')) return Response.json({ results: [{ pk: 7 }] });
    if (u.includes('/api/v3/core/users/7/')) {
      if (options.method === 'PATCH') profPatches.push(JSON.parse(String(options.body || '{}')));
      return Response.json({ pk: 7 });
    }
    if (u.endsWith('/Moonfin/Admin/Provision')) {
      profProvisions.push(JSON.parse(String(options.body || '{}')));
      return Response.json({ success: true, pin: '1', name: 'Member', renamed: true });
    }
    throw new Error('unexpected profile fetch ' + u);
  };
  const profile = (name) => worker.handle(request('/api/profile/update', {
    method: 'POST',
    headers: { ...cookie('prof'), origin: env.APP_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ name, password: 'pw' }),
  }), env, ctx);
  const profRes = await profile('Member');
  assert.equal(profRes.status, 200);
  assert.equal((await profRes.json()).mediaName, true);
  assert.equal(profProvisions.length, 0, 'a display-name change must not call Provision (the sign-in name is the username)');
  assert.deepEqual(profPatches.map(p => p.name), ['Member'], 'the display name still reaches authentik');

  // Vaultwarden request lane: member asks, Gardener sees it once, member closes it.
  kv.map.clear(); cacheStore.clear();
  kv.map.set('sess:vault', JSON.stringify(validSession()));
  fetchImpl = async () => memberMe();
  let vault = await worker.handle(request('/api/vault', { headers: cookie('vault') }), env, ctx);
  assert.equal((await vault.json()).request, null);
  vault = await worker.handle(request('/api/vault/request', {
    method: 'POST', headers: { ...cookie('vault'), origin: env.APP_URL, 'content-type': 'application/json' }, body: '{}',
  }), env, ctx);
  assert.equal(vault.status, 200);
  assert.equal((await vault.json()).request.status, 'pending');
  vault = await worker.handle(request('/api/bot/vault-requests', { headers: { 'x-msp-internal': 'bot' } }), env, ctx);
  const queue = await vault.json();
  assert.equal(queue.requests.length, 1);
  assert.equal(queue.requests[0].email, 'member@example.com');
  vault = await worker.handle(request('/api/vault/accept', {
    method: 'POST', headers: { ...cookie('vault'), origin: env.APP_URL, 'content-type': 'application/json' }, body: '{}',
  }), env, ctx);
  assert.equal((await vault.json()).request.status, 'done');
  // A member can mark accepted before the owner sees the request; it must still
  // reach the owner because status and notification are separate concerns.
  vault = await worker.handle(request('/api/bot/vault-requests', { headers: { 'x-msp-internal': 'bot' } }), env, ctx);
  assert.equal((await vault.json()).requests.length, 1);
  vault = await worker.handle(request('/api/bot/vault-requests/notified', {
    method: 'POST', headers: { 'x-msp-internal': 'bot', 'content-type': 'application/json' },
    body: JSON.stringify({ id: queue.requests[0].id }),
  }), env, ctx);
  assert.equal(vault.status, 200);
  vault = await worker.handle(request('/api/bot/vault-requests', { headers: { 'x-msp-internal': 'bot' } }), env, ctx);
  assert.equal((await vault.json()).requests.length, 0, 'notified request must not repeat');
  vault = await worker.handle(request('/api/vault', { headers: cookie('vault') }), env, ctx);
  assert.equal((await vault.json()).request.status, 'done');
  vault = await worker.handle(request('/api/bot/vault-requests'), env, ctx);
  assert.equal(vault.status, 403, 'vault bot lane must be token-gated');

  // KV list quota: Gardener polls the vault inbox every 120s. An idle poll must
  // cost a READ, never a LIST (lists are capped at 1,000/day, reads at 100,000).
  assert.equal(kv.map.has('vault-inbox'), false, 'marker must be cleared once nothing is pending');
  kv.lists = 0;
  for (let i = 0; i < 10; i++) {
    const idle = await worker.handle(request('/api/bot/vault-requests', { headers: { 'x-msp-internal': 'bot' } }), env, ctx);
    assert.equal((await idle.json()).requests.length, 0);
  }
  assert.equal(kv.lists, 0, '10 idle polls must not LIST KV (this is the 720-lists/day quota bug)');
  // A new request re-arms the marker, and an un-notified request keeps it armed
  // so a failed Telegram send retries on the next poll.
  kv.map.delete('vaultreq:user-1');
  vault = await worker.handle(request('/api/vault/request', {
    method: 'POST', headers: { ...cookie('vault'), origin: env.APP_URL, 'content-type': 'application/json' }, body: '{}',
  }), env, ctx);
  assert.equal(vault.status, 200);
  assert.equal(kv.map.has('vault-inbox'), true, 'creating a request must arm the poll marker');
  for (let i = 0; i < 2; i++) {
    vault = await worker.handle(request('/api/bot/vault-requests', { headers: { 'x-msp-internal': 'bot' } }), env, ctx);
    assert.equal((await vault.json()).requests.length, 1, 'un-notified request must survive repeated polls');
    assert.equal(kv.map.has('vault-inbox'), true, 'marker stays armed while anything is un-notified');
  }

  // Temporary-password flag: explicit KV flag (set by admin bot /resend via
  // /api/bot/temp-password), cleared on password change. Never inferred from
  // timestamps, which mislabels redeem members choosing their own password.
  kv.map.clear(); cacheStore.clear();
  env.AUTHENTIK_ADMIN_TOKEN = 'admin-token';
  kv.map.set('sess:pw', JSON.stringify({ ...validSession(), sub: 'pw-user' }));
  const pwMe = () => Response.json({ user: { pk: 42, username: 'member', name: 'Member', email: 'm@example.com', is_active: true, groups: [{ name: 'sweetpea' }] } });
  const askMe = async () => {
    cacheStore.clear();
    const r = await worker.handle(request('/api/me', { headers: cookie('pw') }), env, ctx);
    return (await r.json()).temp_password;
  };
  fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/core/users/me/')) return pwMe();
    if (u.endsWith('/core/users/42/')) throw new Error('heuristic admin user lookup must no longer run');
    throw new Error('unexpected pw fetch ' + u);
  };
  assert.equal(await askMe(), false, 'account without explicit flag is not temporary even if created seconds ago');
  await worker.handle(request('/api/bot/temp-password', {
    method: 'POST', headers: { 'x-msp-internal': 'bot', 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'Member', temp: true }),
  }), env, ctx);
  assert.equal(await askMe(), true, 'explicit admin-reset flag marks account temporary');
  await worker.handle(request('/api/bot/temp-password', {
    method: 'POST', headers: { 'x-msp-internal': 'bot', 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'member', temp: false }),
  }), env, ctx);
  assert.equal(await askMe(), false, 'clearing flag silences temporary marker');

  // Username availability: search= (case-insensitive) + exact case-insensitive
  // compare on the {results:[...]} envelope.
  kv.map.clear(); cacheStore.clear();
  kv.map.set('sess:un', JSON.stringify(validSession()));
  fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/core/users/?search=')) return Response.json({ results: [{ username: 'taken' }, { username: 'other' }] });
    if (u.endsWith('/core/users/me/')) return memberMe();
    throw new Error('unexpected un fetch ' + u);
  };
  const unPost = (desired) => worker.handle(request('/api/username/request', {
    method: 'POST', headers: { ...cookie('un'), origin: env.APP_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ desired }),
  }), env, ctx);
  const takenRes = await unPost('taken');
  assert.equal(takenRes.status, 409, 'existing username must be rejected, not 502');
  const freeRes = await unPost('free-name');
  assert.equal(freeRes.status, 200, 'free username must be accepted');
  assert.equal((await freeRes.json()).desired, 'free-name');

  // Single-flight promises: concurrent callers share the producer, but a
  // promise whose creating request ended rejects ("This promise was created
  // by a request that has since ended, so it can never settle.") — flight()
  // must drop that dead entry and redo the work for the waiting caller.
  let shareCalls = 0;
  const shareProduce = async () => { shareCalls++; await new Promise(r => setTimeout(r, 20)); return 7; };
  const [shareA, shareB] = await Promise.all([flight('t-share', shareProduce), flight('t-share', shareProduce)]);
  assert.equal(shareA, 7); assert.equal(shareB, 7);
  assert.equal(shareCalls, 1, 'live requests must share one producer');
  let deadCalls = 0;
  const deadProducer = Promise.reject(new Error('This promise was created by a request that has since ended, so it can never settle.'));
  deadProducer.catch(() => {});
  const deadFlight = flight('t-dead', () => { deadCalls++; return deadProducer; });
  deadFlight.catch(() => {});
  const retried = await flight('t-dead', async () => { deadCalls++; return 'retry-ok'; });
  assert.equal(retried, 'retry-ok', 'dead shared promise must be redone in the calling request');
  assert.equal(deadCalls, 2, 'a dead producer must not be reused');

  console.log('PASS dashboard worker: stale-session rejection, mutation origin guard, SWR dedupe, OIDC binding, per-member media, mount-path persona login, vault request lane + KV list quota, download resolver (repo validation + asset sanitising), temp-password signal, username availability, single-flight retry');
} finally {
  globalThis.fetch = realFetch;
  globalThis.caches = realCaches;
}
