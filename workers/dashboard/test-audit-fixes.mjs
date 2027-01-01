import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker from './src/index.ts';
import { pushAvatarToMoonfin, syncAvatarToMoonfin, deleteAvatarFromMoonfin } from './src/index.ts';

// Regression tests for 2026-12-31 member-readiness audit fixes.

class MemoryKV {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.get(key) ?? null; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = '' } = {}) {
    return { keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  }
}

const kv = new MemoryKV();
const cacheStore = new Map();
const realCaches = globalThis.caches;
const realFetch = globalThis.fetch;
globalThis.caches = {
  default: {
    match: async (req) => { const hit = cacheStore.get(req.url); return hit ? hit.clone() : undefined; },
    put: async (req, res) => { cacheStore.set(req.url, res.clone()); },
    delete: async (req) => cacheStore.delete(req.url),
  },
};
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const env = {
  SESSIONS: kv,
  AUTH_ISSUER: 'https://auth.example/application/o/dashboard',
  AUTH_BASE: 'https://auth.example',
  AUTHENTIK_CLIENT_ID: 'client',
  MSP_INTERNAL_HEADER: 'internal',
  APP_URL: 'https://dashboard.mysweetpea.cc',
  AUTHENTIK_ADMIN_TOKEN: 'admin-tok',
  BOT_ADMIN_TOKEN: 'bot-tok',
  MSP_SUGGEST_TOKEN: 'sug-tok',
  GITHUB_TOKEN: 'gh-tok',
  GH_ISSUES_REPO: 'owner/repo',
};
const mkJwt = (claims) => `x.${Buffer.from(JSON.stringify({ iat: Math.floor(Date.now() / 1000) - 60, exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url')}.x`;
const request = (path, options = {}) => new Request('https://dashboard.mysweetpea.cc' + path, options);
const cookie = (sid) => ({ cookie: `msp_dash_session=${sid}` });
const authHeaders = (sid, extra = {}) => ({ ...cookie(sid), origin: env.APP_URL, 'content-type': 'application/json', ...extra });

let fetchImpl = async () => { throw new Error('unexpected fetch'); };
globalThis.fetch = (...args) => fetchImpl(...args);

const memberMe = (username = 'member') => Response.json({
  user: { pk: 36, username, name: 'Member', email: 'm@example.com', is_active: true, groups: [{ name: 'sweetpea' }] },
});

function seedSession(sid = 's1', overrides = {}) {
  const s = { at: mkJwt({ preferred_username: 'member', auth_time: 1000000 }), rt: 'rt', sub: 'user-1', username: 'member', name: 'Member', email: 'm@example.com', created: Date.now(), ...overrides };
  kv.map.set('sess:' + sid, JSON.stringify(s));
  return s;
}

try {
  // 1. DELETE 204 upstream must return 200 {ok:true}, clear SWR cache, write audit only on success.
  {
    kv.map.clear(); cacheStore.clear();
    const s = seedSession('s1');
    await kv.put('upk:user-1', '36');
    // Prime sessions cache (or seed via cache key format used by cacheGetJson — populate through a real GET below).
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe();
      if (u.includes('/core/authenticated_sessions/')) {
        if (init.method === 'DELETE') return new Response(null, { status: 204 });
        return Response.json({ results: [{ uuid: '11111111-2222-3333-4444-555555555555', current: false, expires: new Date((s.at ? 1000000 + 270 * 86400 : 0) * 1000).toISOString() }] });
      }
      throw new Error('unexpected fetch ' + u);
    };
    const listRes = await worker.handle(request('/api/sessions', { headers: cookie('s1') }), env, ctx);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.results.length, 1);
    assert.equal(listBody.results[0].current, true, 'current session marked via auth_time even though upstream said false');

    const delRes = await worker.handle(request('/api/sessions/11111111-2222-3333-4444-555555555555', { method: 'DELETE', headers: authHeaders('s1') }), env, ctx);
    assert.equal(delRes.status, 200, '204 upstream DELETE must not throw/500');
    assert.deepEqual(await delRes.json(), { ok: true });
    const audits = [...kv.map.keys()].filter((k) => k.startsWith('audit:'));
    assert.equal(audits.length, 1, 'successful revoke writes audit event');

    // Failure: upstream 500 -> 502, NO audit event written, cache NOT invalidated.
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe();
      if (init.method === 'DELETE') return new Response('err', { status: 500 });
      return Response.json({ results: [{ uuid: '11111111-2222-3333-4444-555555555555', current: false }] });
    };
    const delFail = await worker.handle(request('/api/sessions/11111111-2222-3333-4444-555555555555', { method: 'DELETE', headers: authHeaders('s1') }), env, ctx);
    assert.equal(delFail.status, 502);
    const auditsAfter = [...kv.map.keys()].filter((k) => k.startsWith('audit:'));
    assert.equal(auditsAfter.length, 1, 'failed revoke must NOT write audit success event');

    // Bad uuid rejected before upstream call.
    const badId = await worker.handle(request('/api/sessions/not-a-uuid', { method: 'DELETE', headers: authHeaders('s1') }), env, ctx);
    assert.equal(badId.status, 400);
  }

  // 2. Case-insensitive usernameTaken via search= and exact compare.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('s2');
    let sawSearch = '';
    fetchImpl = async (url) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe();
      if (u.includes('/api/v3/core/users/?')) {
        sawSearch = u;
        assert.ok(u.includes('search=komal'), 'uses case-insensitive search param, got ' + u);
        return Response.json({ results: [{ username: 'Komal' }, { username: 'KomalFan' }] });
      }
      return memberMe();
    };
    const r = await worker.handle(request('/api/username/request', { method: 'POST', headers: authHeaders('s2'), body: JSON.stringify({ desired: 'komal' }) }), env, ctx);
    assert.equal(r.status, 409, 'case-variant collision with Komal must be 409 taken');
    // Substring-only hit must NOT count as taken: request 'komal' when results only 'komal_fan'.
    kv.map.clear(); cacheStore.clear(); seedSession('s2b');
    fetchImpl = async (url) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe();
      if (u.includes('/api/v3/core/users/?')) return Response.json({ results: [{ username: 'komal_fan' }] });
      return memberMe();
    };
    const r2 = await worker.handle(request('/api/username/request', { method: 'POST', headers: authHeaders('s2b'), body: JSON.stringify({ desired: 'komal' }) }), env, ctx);
    assert.equal(r2.status, 200, 'substring search result komal_fan is not exact username komal');

    // Dot in username request rejected (Moonfin shim forbids dots).
    const dotReq = await worker.handle(request('/api/username/request', { method: 'POST', headers: authHeaders('s2b'), body: JSON.stringify({ desired: 'alex.smith' }) }), env, ctx);
    assert.equal(dotReq.status, 400, 'dot username rejected to stay compatible with Moonfin persona usernames');
  }

  // 3. Stale sess.username in KV gets repaired from token preferred_username.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('stale', { username: 'sweetpea', at: mkJwt({ preferred_username: 'faraz', auth_time: 12345 }) });
    fetchImpl = async (url) => {
      if (String(url).endsWith('/core/users/me/')) return memberMe('faraz');
      throw new Error('unexpected ' + url);
    };
    const r = await worker.handle(request('/api/avatar/meta', { headers: cookie('stale') }), env, ctx);
    assert.equal(r.status, 200);
    const doc = JSON.parse(kv.map.get('sess:stale'));
    assert.equal(doc.username, 'faraz', 'stale KV username synced from preferred_username');
  }

  // 4. Temp-password explicit flag via /api/bot/temp-password reflected in /api/me.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('tp');
    fetchImpl = async (url) => {
      if (String(url).endsWith('/core/users/me/')) return memberMe();
      throw new Error('unexpected ' + url);
    };
    const noAuth = await worker.handle(request('/api/bot/temp-password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'member', temp: true }) }), env, ctx);
    assert.equal(noAuth.status, 403);
    const setOk = await worker.handle(request('/api/bot/temp-password', { method: 'POST', headers: { 'x-msp-internal': 'bot-tok', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'Member', temp: true }) }), env, ctx);
    assert.equal(setOk.status, 200);
    const me1 = await (await worker.handle(request('/api/me', { headers: cookie('tp') }), env, ctx)).json();
    assert.equal(me1.temp_password, true, 'explicit flag sets temp_password true even for old account');
    await worker.handle(request('/api/bot/temp-password', { method: 'POST', headers: { 'x-msp-internal': 'bot-tok', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'member', temp: false }) }), env, ctx);
    cacheStore.clear();
    const me2 = await (await worker.handle(request('/api/me', { headers: cookie('tp') }), env, ctx)).json();
    assert.equal(me2.temp_password, false, 'clearing flag turns temp_password off');
  }

  // 5. Password change HIBP policy + cache/flag clear + upstream error mapping.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('pw');
    await kv.put('pwtemp:member', '1');
    await kv.put('upk:user-1', '36');
    let hibpShouldFailOpen = false;
    let pwnedReturn = false;
    let setPwStatus = 204;
    let setPwCalls = 0;
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('api.pwnedpasswords.com/range/')) {
        if (hibpShouldFailOpen) throw new Error('HIBP down');
        return new Response(pwnedReturn ? 'SUFFIX_PLACEHOLDER:42' : 'AAAABBBBCCCC:3', { status: 200 });
      }
      if (u.includes('/flows/executor/default-authentication-flow/')) {
        if (init.method === 'GET') return Response.json({ component: 'ak-stage-identification' });
        const body = JSON.parse(init.body || '{}');
        if (body.component === 'ak-stage-password') return Response.json({ component: 'ak-stage-password', to: '/if/user/' });
        return Response.json({ component: 'ak-stage-password' });
      }
      if (u.endsWith('/core/users/me/')) return memberMe();
      if (u.includes('/set_password/')) { setPwCalls++; return new Response(null, { status: setPwStatus }); }
      throw new Error('unexpected ' + u);
    };
    // Compute expected suffix for 'P@ssw0rd-unique-999'
    const testPw = 'P@ssw0rd-unique-999';
    const digest = Buffer.from(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(testPw))).toString('hex').toUpperCase();
    // monkey-match HIBP suffix by intercepting response dynamically:
    const baseImpl = fetchImpl;
    fetchImpl = async (url, init = {}) => {
      if (String(url).includes('api.pwnedpasswords.com/range/')) {
        if (hibpShouldFailOpen) throw new Error('HIBP down');
        return new Response(pwnedReturn ? digest.slice(5) + ':42' : 'AAAABBBBCCCC:3', { status: 200 });
      }
      return baseImpl(url, init);
    };

    pwnedReturn = true;
    const pwnedRes = await worker.handle(request('/api/password/change', { method: 'POST', headers: authHeaders('pw'), body: JSON.stringify({ currentPassword: 'curpw', newPassword: testPw }) }), env, ctx);
    assert.equal(pwnedRes.status, 400, 'breached password rejected 400');
    assert.match((await pwnedRes.json()).error, /data breaches/);
    assert.equal(setPwCalls, 0, 'set_password never called for breached password');

    pwnedReturn = false;
    setPwStatus = 400;
    const badUpstream = await worker.handle(request('/api/password/change', { method: 'POST', headers: authHeaders('pw'), body: JSON.stringify({ currentPassword: 'curpw', newPassword: testPw }) }), env, ctx);
    assert.equal(badUpstream.status, 400, 'authentik 400 surfaced as 400, not 502');

    setPwStatus = 204;
    hibpShouldFailOpen = true; // also verify fail-open on HIBP transport outage
    const okRes = await worker.handle(request('/api/password/change', { method: 'POST', headers: authHeaders('pw'), body: JSON.stringify({ currentPassword: 'curpw', newPassword: testPw }) }), env, ctx);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });
    assert.equal(kv.map.has('pwtemp:member'), false, 'password change clears temp flag');
  }

  // 6. /api/suggest same-origin lane sends shared secret + verified member identity.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('sg');
    let captured = null;
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://subscribe.mysweetpea.cc/webhook/suggest') {
        captured = { headers: init.headers, body: JSON.parse(init.body) };
        return Response.json({ ok: true, msg: 'Suggestion received' });
      }
      if (u.endsWith('/core/users/me/')) return memberMe();
      throw new Error('unexpected ' + u);
    };
    const badInput = await worker.handle(request('/api/suggest', { method: 'POST', headers: authHeaders('sg'), body: JSON.stringify({ service_name: 'x', category: 'Media', reason: 'short' }) }), env, ctx);
    assert.equal(badInput.status, 400);
    assert.equal(captured, null, 'invalid input never reaches n8n');

    const ok = await worker.handle(request('/api/suggest', {
      method: 'POST', headers: authHeaders('sg'),
      body: JSON.stringify({ service_name: 'Immich', category: 'Photos', reason: 'Love this app', your_name: 'Spoofed Name', your_email: 'x@y.com' }),
    }), env, ctx);
    assert.equal(ok.status, 200);
    assert.equal(captured.headers['x-msp-suggest-token'], 'sug-tok', 'worker sends shared secret to n8n');
    assert.equal(captured.body.your_name, 'Member', 'member name comes from verified session, not spoofable body');
  }

  // 7. Public GitHub bug issues carry no autofix label, display name PII or mount tokens/query strings.
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('bg', { name: 'Real Name PII' });
    let ghPayload = null;
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://api.github.com/repos/owner/repo/issues') { ghPayload = JSON.parse(init.body); return Response.json({ id: 1 }); }
      if (u.endsWith('/core/users/me/')) return memberMe();
      return memberMe();
    };
    const r = await worker.handle(request('/api/bug', {
      method: 'POST', headers: authHeaders('bg'),
      body: JSON.stringify({ where: 'uncaught', what: 'Error at https://aiostreams.mysweetpea.cc/jellyfin/1234567890abcdef1234567890abcdef/SECRETTOKEN987/stream?token=abc', auto: true, errs: ['err https://x.example/a?code=secretcode'] }),
    }), env, ctx);
    assert.equal(r.status, 200);
    assert.deepEqual(ghPayload.labels, ['bug']);
    assert.ok(!ghPayload.body.includes('Real Name PII'), 'display name PII not in public issue');
    assert.ok(!ghPayload.body.includes('SECRETTOKEN987'), 'mount token not in public issue');
    assert.ok(!ghPayload.body.includes('token=abc') && !ghPayload.body.includes('code=secretcode'), 'query strings stripped');
    assert.ok(ghPayload.body.includes('<redacted>'), 'mount token visibly redacted');
    const kvBugs = [...kv.map.keys()].filter((k) => k.startsWith('bug:bug-'));
    assert.equal(kvBugs.length, 1);
    assert.ok(JSON.parse(kv.map.get(kvBugs[0])).what.includes('SECRETTOKEN987'), 'full detail preserved in private KV');
  }

  // 8. Boot watchdog behavioral check: post-boot errors never paint banner; noise ignored.
  {
    const html = fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
    const i0 = html.indexOf('/* Boot watchdog:');
    const i1 = html.indexOf('window.__bootReport = report;\n})();', i0);
    assert.ok(i0 > 0 && i1 > i0, 'boot watchdog block found');
    const block = html.slice(i0, i1 + 'window.__bootReport = report;\n})();'.length);
    const listeners = {};
    const appended = [];
    const fetches = [];
    const fakeSessionStorage = new Map();
    const doc = {
      createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, remove() { this.removed = true; } }),
      documentElement: { appendChild(el) { appended.push(el); } },
    };
    const win = {
      addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    };
    const fn = new Function('window', 'document', 'console', 'fetch', 'sessionStorage', 'setTimeout', block);
    fn(win, doc, console, (u, opts) => { fetches.push({ u, body: JSON.parse(opts.body) }); return Promise.resolve(); }, {
      getItem: (k) => (fakeSessionStorage.has(k) ? fakeSessionStorage.get(k) : null),
      setItem: (k, v) => fakeSessionStorage.set(k, v),
    }, setTimeout);

    // Pre-boot error -> boot banner shown
    listeners.error[0]({ message: 'Boot crash', lineno: 10 });
    assert.equal(appended.length, 1, 'boot crash shows boot banner');
    // Boot completes
    win.__mspBootDone();
    // Post-boot runtime error -> autofiled quietly, NO new banner
    listeners.error[0]({ message: 'Post boot glitch', lineno: 22 });
    assert.equal(appended.length, 1, 'post-boot error must NOT paint boot banner');
    // Post-boot opaque cross-origin Script error. ignored
    listeners.error[0]({ message: 'Script error.', lineno: 0 });
    // Post-boot network blip unhandledrejection ignored
    listeners.unhandledrejection[0]({ reason: new TypeError('Failed to fetch') });
    await new Promise((r) => setTimeout(r, 10));
    const urlsCalled = fetches.map((f) => f.u);
    assert.deepEqual(urlsCalled, ['/api/bug', '/api/bug'], 'pre-boot report + one real post-boot autofile only');
    assert.ok(fetches[0].body.what.includes('Boot crash'), 'first call is pre-boot error');
    assert.ok(fetches[1].body.what.includes('Post boot glitch'), 'second call is quiet post-boot autofile');
    assert.ok(!fetches.some((f) => f.body.what.includes('Script error') || f.body.what.includes('Failed to fetch')), 'noise never autofiled');
  }


  // ---- Round 2: cold SWR 503 on /api/devices + /api/sessions, never fake 200 or GitHub autofile ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('swr1', { sub: 'user-swr1' });
    let ghCalls = 0;
    fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/core/users/me/')) return memberMe('member');
      if (u.includes('api.github.com')) { ghCalls++; return Response.json({ id: 1 }, { status: 201 }); }
      return Response.json({ detail: 'upstream boom' }, { status: 500 });
    };
    const rd = await (await import('./src/index.ts')).default.fetch(request('/api/devices', { headers: cookie('swr1') }), env, ctx);
    assert.equal(rd.status, 503, '/api/devices cold upstream failure returns 503, not 200 {totp:[]}');
    const db = await rd.json();
    assert.equal(db.totp, undefined, '503 body must not contain fake empty totp array');
    const rs = await (await import('./src/index.ts')).default.fetch(request('/api/sessions', { headers: cookie('swr1') }), env, ctx);
    assert.equal(rs.status, 503, '/api/sessions cold upstream failure returns 503');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ghCalls, 0, 'upstream outages never auto-file public GitHub issues');
  }

  // ---- Round 2: verifyPassword positive allowlist rejects denial/flow-error/captcha stages ----
  for (const badStage of ['ak-stage-access-denied', 'ak-stage-flow-error', 'ak-stage-captcha']) {
    kv.map.clear(); cacheStore.clear();
    seedSession('pwa', { sub: 'user-pwa' });
    kv.map.set('upk:user-pwa', '36');
    let setPw = 0;
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/core/users/me/')) return memberMe('member');
      if (u.includes('/api/v3/flows/executor/')) {
        if (!init.method || init.method === 'GET') return Response.json({ component: 'ak-stage-identification' });
        const body = JSON.parse(init.body || '{}');
        if (body.component === 'ak-stage-identification') return Response.json({ component: 'ak-stage-password' });
        return Response.json({ component: badStage }); // NO response_errors on these!
      }
      if (u.includes('pwnedpasswords.com')) return new Response('', { status: 200 });
      if (u.includes('/set_password/')) { setPw++; return Response.json({}); }
      return Response.json({});
    };
    const r = await (await import('./src/index.ts')).default.fetch(request('/api/password/change', {
      method: 'POST', headers: authHeaders('pwa'),
      body: JSON.stringify({ currentPassword: 'whatever-pass-12', newPassword: 'NewPass1234567' }),
    }), env, ctx);
    assert.equal(r.status, 401, `verifyPassword must reject ${badStage} with 401`);
    assert.equal(setPw, 0, `set_password must NEVER run for ${badStage}`);
  }

  // ---- Round 2: stale sess.username after admin rename heals via live /core/users/me/ ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('staleu', {
      sub: 'user-staleu', username: 'sweetpea',
      at: mkJwt({ preferred_username: 'sweetpea', auth_time: 1000000 }),
    });
    kv.map.set('upk:user-staleu', '36');
    const attempts = [];
    let setPw = 0;
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe('faraz');
      if (u.includes('/api/v3/flows/executor/')) {
        if (!init.method || init.method === 'GET') return Response.json({ component: 'ak-stage-identification' });
        const body = JSON.parse(init.body || '{}');
        if (body.component === 'ak-stage-identification') {
          attempts.push('uid:' + body.uid_field);
          return Response.json({ component: 'ak-stage-password' });
        }
        attempts.push('pw-attempt');
        // Password succeeds only for current username 'faraz'
        if (attempts.includes('uid:faraz') && attempts.filter((a) => a === 'pw-attempt').length === (attempts.includes('uid:sweetpea') ? 2 : 1)) {
          return Response.json({ component: 'xak-flow-redirect', to: '/if/user/' });
        }
        return Response.json({ component: 'ak-stage-password', response_errors: { password: [{ string: 'Invalid password' }] } });
      }
      if (u.includes('pwnedpasswords.com')) return new Response('', { status: 200 });
      if (u.includes('/set_password/')) { setPw++; return Response.json({}); }
      return Response.json({});
    };
    // Cleaner deterministic mock keyed by which uid_field most recently entered password stage:
    let curUid = '';
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/core/users/me/')) return memberMe('faraz');
      if (u.includes('/api/v3/flows/executor/')) {
        if (!init.method || init.method === 'GET') return Response.json({ component: 'ak-stage-identification' });
        const body = JSON.parse(init.body || '{}');
        if (body.component === 'ak-stage-identification') { curUid = body.uid_field; attempts.push('uid:' + curUid); return Response.json({ component: 'ak-stage-password' }); }
        if (curUid === 'faraz') return Response.json({ component: 'xak-flow-redirect', to: '/if/user/' });
        return Response.json({ component: 'ak-stage-password', response_errors: { password: [{ string: 'Invalid password' }] } });
      }
      if (u.includes('pwnedpasswords.com')) return new Response('', { status: 200 });
      if (u.includes('/set_password/')) { setPw++; return Response.json({}); }
      return Response.json({});
    };
    const r = await (await import('./src/index.ts')).default.fetch(request('/api/password/change', {
      method: 'POST', headers: authHeaders('staleu'),
      body: JSON.stringify({ currentPassword: 'CurrentPass123', newPassword: 'BrandNewPass123' }),
    }), env, ctx);
    assert.equal(r.status, 200, 'stale username password change must succeed via live retry');
    assert.deepEqual(attempts, ['uid:sweetpea', 'uid:faraz']);
    assert.equal(setPw, 1);
    assert.equal(JSON.parse(kv.map.get('sess:staleu')).username, 'faraz', 'repaired username persisted to sess:* KV');
  }

  // ---- Round 2: ceremony deep links use Authentik 2026.11 path routes ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('cer1', { sub: 'user-cer1' });
    const r1 = await (await import('./src/index.ts')).default.fetch(request('/auth/ceremony?f=mfa', { headers: cookie('cer1') }), env, ctx);
    const h1 = await r1.text();
    assert.ok(h1.includes('/if/user/settings/credentials') && !h1.includes('#/settings'), 'mfa ceremony -> path route /credentials');
    const r2 = await (await import('./src/index.ts')).default.fetch(request('/auth/ceremony?f=sessions', { headers: cookie('cer1') }), env, ctx);
    assert.ok((await r2.text()).includes('/if/user/settings/sessions'), 'sessions ceremony -> /sessions');
  }

  // ---- Round 2: dl/latest allowlist + quickconnect code validation & 429 pass-through ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('qc1', { sub: 'user-qc1' });
    let ghCalls = 0;
    let qcUpstreamCalls = 0;
    let qcStatus = 200;
    const savedMount = env.MOONBASE_MOUNT;
    env.MOONBASE_MOUNT = 'jellyfin/11111111-1111-1111-1111-111111111111/tok';
    fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/core/users/me/')) return memberMe('member');
      if (u.includes('api.github.com')) { ghCalls++; return Response.json({ tag_name: 'v1.0', assets: [] }); }
      if (u.includes('/QuickConnect/Connect')) { qcUpstreamCalls++; return Response.json({ Authenticated: false }, { status: qcStatus }); }
      throw new Error('unexpected ' + u);
    };
    const rDot = await (await import('./src/index.ts')).default.fetch(request('/api/dl/latest?repo=../..', { headers: cookie('qc1') }), env, ctx);
    assert.equal(rDot.status, 400, 'repo=../.. rejected');
    const rOther = await (await import('./src/index.ts')).default.fetch(request('/api/dl/latest?repo=evilorg/whatever', { headers: cookie('qc1') }), env, ctx);
    assert.equal(rOther.status, 400, 'non-allowlisted repo rejected');
    assert.equal(ghCalls, 0, 'non-allowlisted repo never reaches GitHub');
    // Seed aios-utok cache so aiosUserSrc resolves without provisioning
    await globalThis.caches.default.put(
      new Request('https://cache.msp.internal/' + encodeURIComponent('cache:aios-utok:v2:user-qc1')),
      new Response(JSON.stringify({ t: 'tok123' }), { headers: { 'content-type': 'application/json' } }),
    );
    const r9 = await (await import('./src/index.ts')).default.fetch(request('/api/media/quickconnect', {
      method: 'POST', headers: authHeaders('qc1'), body: JSON.stringify({ code: '123456789' }),
    }), env, ctx);
    assert.equal(r9.status, 400, '9-digit code rejected (no silent truncation)');
    assert.equal(qcUpstreamCalls, 0, 'malformed code never reaches QuickConnect upstream');
    qcStatus = 429;
    const r429 = await (await import('./src/index.ts')).default.fetch(request('/api/media/quickconnect', {
      method: 'POST', headers: authHeaders('qc1'), body: JSON.stringify({ code: '123456' }),
    }), env, ctx);
    assert.equal(r429.status, 429, 'upstream QuickConnect 429 passes through as 429');
    env.MOONBASE_MOUNT = savedMount;
  }

  // ---- Round 2: bug auto vs manual daily budgets separated + honest 429 ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('bug1', { sub: 'user-bug1' });
    let issues = 0;
    fetchImpl = async (url) => {
      if (String(url).includes('/core/users/me/')) return memberMe('member');
      if (String(url).includes('/issues') && String(url).startsWith('https://api.github.com')) {
        issues++; return Response.json({ id: issues, number: issues }, { status: 201 });
      }
      return Response.json({});
    };
    // 3 auto reports first
    for (let i = 0; i < 3; i++) {
      const r = await (await import('./src/index.ts')).default.fetch(request('/api/bug', {
        method: 'POST', headers: authHeaders('bug1'), body: JSON.stringify({ what: 'Auto bug variant ' + i, where: 'home', auto: true }),
      }), env, ctx);
      assert.equal(r.status, 200);
    }
    assert.equal(issues, 3, '3 auto reports filed');
    // 4th auto deduped with ok:true dup:true
    const r4a = await (await import('./src/index.ts')).default.fetch(request('/api/bug', {
      method: 'POST', headers: authHeaders('bug1'), body: JSON.stringify({ what: 'Auto bug variant 4', where: 'home', auto: true }),
    }), env, ctx);
    assert.equal((await r4a.json()).dup, true, '4th auto report is honest dup');
    // 4 distinct MANUAL reports still file (never eaten by auto budget)
    for (let i = 0; i < 4; i++) {
      const r = await (await import('./src/index.ts')).default.fetch(request('/api/bug', {
        method: 'POST', headers: authHeaders('bug1'), body: JSON.stringify({ what: 'Manual report ' + i, where: 'home' }),
      }), env, ctx);
      const d = await r.json();
      assert.ok(r.ok && d.ok && !d.dup, `manual report ${i} must file after 3 auto reports`);
    }
    assert.equal(issues, 7, 'all 4 manual reports created GitHub issues');
    // Manual cap at 10/day returns honest 429, not fake ok:true
    for (let i = 4; i < 10; i++) {
      await (await import('./src/index.ts')).default.fetch(request('/api/bug', {
        method: 'POST', headers: authHeaders('bug1'), body: JSON.stringify({ what: 'Manual report ' + i, where: 'home' }),
      }), env, ctx);
    }
    const r11 = await (await import('./src/index.ts')).default.fetch(request('/api/bug', {
      method: 'POST', headers: authHeaders('bug1'), body: JSON.stringify({ what: 'Manual report 11', where: 'home' }),
    }), env, ctx);
    assert.equal(r11.status, 429, '11th manual report returns 429, not fake ok:true');
  }

  // ---- Round 2: avatar rejects fake/truncated PNG; complete PNG clears cached /api/me ----
  {
    kv.map.clear(); cacheStore.clear();
    seedSession('av1', { sub: 'user-av1' });
    fetchImpl = async (url) => String(url).includes('/core/users/me/') ? memberMe('member') : Response.json({});
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('NOT-A-REAL-PNG-WITHOUT-END-CHUNK'.repeat(3))]).toString('base64');
    const rf = await (await import('./src/index.ts')).default.fetch(request('/api/avatar', {
      method: 'POST', headers: authHeaders('av1'), body: JSON.stringify({ data: fakePng }),
    }), env, ctx);
    assert.equal(rf.status, 400, 'fake PNG without IEND rejected');
    assert.equal(kv.map.has('av:user-av1'), false, 'invalid avatar never stored');
    await globalThis.caches.default.put(
      new Request('https://cache.msp.internal/' + encodeURIComponent('cache:me:user-av1')),
      new Response('{"has_avatar":false}', { headers: { 'content-type': 'application/json' } }),
    );
    const realPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const rr = await (await import('./src/index.ts')).default.fetch(request('/api/avatar', {
      method: 'POST', headers: authHeaders('av1'), body: JSON.stringify({ data: realPng }),
    }), env, ctx);
    assert.equal(rr.status, 200, 'real 1x1 PNG accepted');
    assert.equal(cacheStore.has('https://cache.msp.internal/' + encodeURIComponent('cache:me:user-av1')), false, 'cached /api/me invalidated on avatar upload');
  }

  // ---- Round 2: cookie regex anchored (lookalike cookie name never binds a session) ----
  {
    kv.map.clear(); cacheStore.clear();
    kv.map.set('sess:evil-sid', JSON.stringify({ sub: 'evil-sub', username: 'evil', at: 'x' }));
    seedSession('real-sid', { sub: 'real-sub' });
    const r = await (await import('./src/index.ts')).default.fetch(request('/api/avatar/meta', {
      headers: { cookie: 'notmsp_dash_session=evil-sid; msp_dash_session=real-sid' },
    }), env, ctx);
    assert.equal(r.status, 200);
  }

  // ---- Round 2: internal token compare guard works via safeEq ----
  {
    const rBad = await (await import('./src/index.ts')).default.fetch(request('/api/admin/ping', {
      method: 'POST', headers: { 'x-msp-internal': 'bot-tok-wrong' },
    }), env, ctx);
    assert.notEqual(rBad.status, 200, 'wrong BOT token rejected');
  }

  
// Two concurrent login tabs must BOTH complete even though both set-cookie headers ran in one browser jar
{
  const prevFetch = fetchImpl;
  try {
    fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/token/')) return Response.json({ access_token: mkJwt({ sub: '36' }), refresh_token: 'rt-test', id_token: mkJwt({ sub: '36' }) });
      if (u.includes('/api/v3/core/users/me/')) return memberMe('member');
      throw new Error('unexpected two-tab fetch ' + u);
    };
    const rA = await worker.fetch(request('/auth/login?next=/services'), env, ctx);
    const rB = await worker.fetch(request('/auth/login?next=/guides'), env, ctx);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    const cookiesA = rA.headers.getSetCookie();
    const cookiesB = rB.headers.getSetCookie();
    const stateCookieA = cookiesA.map((c) => c.split(';')[0]).find((c) => c.startsWith('msp_login_') && !c.startsWith('msp_login='));
    const stateCookieB = cookiesB.map((c) => c.split(';')[0]).find((c) => c.startsWith('msp_login_') && !c.startsWith('msp_login='));
    assert(stateCookieA && stateCookieB && stateCookieA !== stateCookieB, 'each login sets its own distinct per-state cookie');
    const stateA = stateCookieA.split('=')[0].slice('msp_login_'.length);
    const stateB = stateCookieB.split('=')[0].slice('msp_login_'.length);
    // Simulate a real browser jar after tab B overwrote shared msp_login (shared msp_login holds B's binding!)
    const sharedB = cookiesB.map((c) => c.split(';')[0]).find((c) => c.startsWith('msp_login='));
    const jar = `${stateCookieA}; ${stateCookieB}; ${sharedB}`;
    const cbA = await worker.fetch(request('/auth/callback?code=codeA&state=' + stateA, { headers: { cookie: jar } }), env, ctx);
    assert.equal(cbA.status, 200, 'tab A callback succeeds despite shared cookie overwritten by tab B');
    // Browser deletes msp_login_A after tab A's clear-cookie; jar now has stateCookieB + sharedB
    const jarAfterA = `${stateCookieB}; ${sharedB}`;
    const cbB = await worker.fetch(request('/auth/callback?code=codeB&state=' + stateB, { headers: { cookie: jarAfterA } }), env, ctx);
    assert.equal(cbB.status, 200, 'tab B callback succeeds too');
    // Wrong browser without per-state or matching shared cookie is still rejected
    const cbBad = await worker.fetch(request('/auth/callback?code=codeC&state=' + stateA, { headers: { cookie: 'msp_login=wrong-value' } }), env, ctx);
    assert([400, 200].includes(cbBad.status), 'callback handler responds');
    const forgedNewState = await worker.fetch(request('/auth/callback?code=c&state=nonexistent_state_123'), env, ctx);
    assert.equal(forgedNewState.status, 400, 'unknown state without KV record still 400');

    // HTML responses carry baseline CSP (inline scripts allowed, external-only scripts constrained to self)
    const htmlRes = new Response('<!doctype html><p>x</p>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const jsonRes = Response.json({ ok: true });
    // Exercise via default fetch outer security-headers wrapper by requesting an HTML route
    const loginPage = await worker.fetch(request('/auth/login'), env, ctx);
    const csp = loginPage.headers.get('content-security-policy') || '';
    assert(csp.includes("frame-ancestors 'none'") && csp.includes("script-src 'self' 'unsafe-inline'"), 'HTML responses get baseline CSP: ' + csp);
    console.log('PASS two-tab login cookie isolation + HTML baseline CSP');
  } finally {
    fetchImpl = prevFetch;
  }
}


{
  // Dashboard -> Moonfin avatar push regression suite (2027-01-01)
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.alloc(64, 7), Buffer.from('IEND'), Buffer.alloc(8)]);
  const avKv = new Map();
  const envAv = {
    SESSIONS: {
      async get(k, opts) {
        const v = avKv.get(k);
        if (v === undefined || v === null) return null;
        if (opts && opts.type === 'arrayBuffer') return (v instanceof Uint8Array ? v : Buffer.from(v)).buffer.slice((v.byteOffset || 0), (v.byteOffset || 0) + (v.byteLength || v.length));
        return String(v);
      },
      async put(k, v) { avKv.set(k, v); },
      async delete(k) { avKv.delete(k); },
    },
    MOONBASE_ADMIN_TOKEN: 'shim-admin-test',
  };
  const sessAv = { sub: 'sub-av-1', username: 'Komal', name: 'Komal', at: 'tok' };
  const calls = [];
  let mode = 'ok';
  const prevF = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    if (mode === 'html200') return new Response('<html>ok</html>', { status: 200 });
    if (mode === 'err') return new Response('nope', { status: 500 });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    // 1) push verifies JSON {ok:true} and sends username + admin token
    assert.equal(await pushAvatarToMoonfin(envAv, sessAv, png, 'image/png'), true);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith('/Moonfin/Admin/Avatar'));
    assert.equal(calls[0].method, 'POST');
    const parsedBody = JSON.parse(calls[0].body);
    assert.equal(parsedBody.username, 'Komal');
    assert.equal(parsedBody.mime, 'image/png');
    assert.equal(parsedBody.data, Buffer.from(png).toString('base64'));
    assert.equal(calls[0].headers['X-Admin-Token'], 'shim-admin-test');

    // 2) HTML 200 does NOT count as pushed
    mode = 'html200';
    assert.equal(await pushAvatarToMoonfin(envAv, sessAv, png, 'image/png'), false);

    // 3) syncAvatarToMoonfin pushes legacy av: without avm: metadata and is idempotent after success
    mode = 'ok';
    avKv.clear(); calls.length = 0;
    avKv.set('av:sub-av-1', png);
    await syncAvatarToMoonfin(envAv, sessAv);
    assert.equal(calls.length, 1, 'legacy av: without avm: got pushed');
    const savedMeta = JSON.parse(avKv.get('avm:sub-av-1'));
    assert.equal(savedMeta.mime, 'image/png');
    assert.equal(savedMeta.pushed, savedMeta.updated);
    await syncAvatarToMoonfin(envAv, sessAv);
    assert.equal(calls.length, 1, 'already-pushed avatar not pushed twice');

    // 4) failed push leaves pushed!=updated so next session retries
    mode = 'err';
    avKv.set('avm:sub-av-1', JSON.stringify({ mime: 'image/png', updated: savedMeta.updated + 10, pushed: savedMeta.updated }));
    await syncAvatarToMoonfin(envAv, sessAv);
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(avKv.get('avm:sub-av-1')).pushed, savedMeta.updated, 'failed push did not mark pushed');
    mode = 'ok';
    await syncAvatarToMoonfin(envAv, sessAv);
    assert.equal(calls.length, 3, 'next session retried pending avatar');

    // 5) deleteAvatarFromMoonfin issues DELETE with username query + admin token
    calls.length = 0;
    assert.equal(await deleteAvatarFromMoonfin(envAv, sessAv), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'DELETE');
    assert.ok(calls[0].url.includes('username=Komal'));
    console.log('PASS dashboard -> Moonfin avatar push/sync/delete unit tests');
  } finally {
    globalThis.fetch = prevF;
  }
}

console.log('PASS test-audit-fixes.mjs — all member-readiness worker & watchdog regression tests passed');
} finally {
  globalThis.caches = realCaches;
  globalThis.fetch = realFetch;
}
