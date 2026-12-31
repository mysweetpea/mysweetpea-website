import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./src/index.js', import.meta.url), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const realFetch = globalThis.fetch;
let calls = 0;
let nowOffset = 0;
const realDateNow = Date.now;
Date.now = () => realDateNow() + nowOffset;
globalThis.fetch = async () => {
  calls++;
  await new Promise(resolve => setTimeout(resolve, 30));
  return Response.json([
    { sha: 'abcdef1234567890', commit: { message: 'feat: add a complete activity feed with every change included', author: { date: new Date().toISOString() } } },
    { sha: '1234567890abcdef', commit: { message: 'fix: test', author: { date: new Date().toISOString() } } },
  ]);
};
const env = {
  COMMITS_REPOS: 'mysweetpea/example',
  ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
};
const healthyFetch = globalThis.fetch;
try {
  const { default: coldWorker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#cold-rss');
  globalThis.fetch = async () => Response.json({ message: 'outage' }, { status: 503 });
  const coldFeed = await coldWorker.fetch(new Request('https://mysweetpea.cc/feed.xml'), env);
  assert.equal(coldFeed.status, 503, 'a cold total outage must be retryable, never a fake empty feed');
  assert.equal(coldFeed.headers.get('Retry-After'), '30');
  globalThis.fetch = healthyFetch;
  console.log('PASS cold RSS outage returns a retryable 503');
  const pageEnv = { ...env, ASSETS: { fetch: async () => new Response('<h1>error page</h1>', { status: 200, headers: { 'content-type': 'text/html' } }) } };
  for (const p of ['/404', '/404.html', '/error', '/error.html']) {
    const r = await worker.fetch(new Request('https://mysweetpea.cc' + p), pageEnv);
    assert.equal(r.status, 404, p + ' must answer 404, not 200');
    assert.equal(await r.text(), '<h1>error page</h1>', p + ' must still return the page body');
    assert.equal(r.headers.get('content-type'), 'text/html');
  }
  console.log('PASS literal /404 + /error URLs return status 404 with the page body');
  const request = () => new Request('https://mysweetpea.cc/api/commits');
  const responses = await Promise.all([worker.fetch(request(), env), worker.fetch(request(), env), worker.fetch(request(), env)]);
  assert.equal(calls, 1, 'three concurrent cold requests must share one upstream fetch');
  const bodies = await Promise.all(responses.map(r => r.json()));
  assert.equal(bodies[0].totals.fixes, 1);
  assert.equal(bodies[0].totals.features, 1);
  assert.equal(responses.every(r => r.headers.get('X-Cache') === 'MISS'), true);
  console.log('PASS concurrent cold /api/commits requests share one upstream fetch');

  const feed = await worker.fetch(new Request('https://mysweetpea.cc/feed.xml'), env);
  const xml = await feed.text();
  assert.equal((xml.match(/<item>/g) || []).length, 2, 'RSS includes highlights AND ordinary changes');
  assert.ok(xml.includes('mysweetpea/example/commit/abcdef1'), 'RSS uses the real GitHub repo slug');

  nowOffset = 301000;
  globalThis.fetch = async () => Response.json({ message: 'outage' }, { status: 500 });
  const stale = await worker.fetch(request(), env);
  const staleBody = await stale.json();
  assert.equal(stale.headers.get('X-Cache'), 'STALE', 'the outage probe must actually exercise the stale branch');
  assert.equal(staleBody.totals.fixes, 1, 'total upstream outage must retain the last good payload');
  assert.equal(staleBody.totals.features, 1);
  console.log('PASS RSS completeness + last-good changelog during GitHub outage');

  // Workers cross-request promise law: a shared promise whose creating request
  // ended can never settle, and awaiting it from the next request throws
  // (error 1101). The route must drop the dead entry and refetch in THIS request.
  nowOffset += 40000;
  calls = 0;
  globalThis.fetch = healthyFetch;
  worker.__flights.set('commits', Promise.reject(new Error('This promise was created by a request that has since ended, so it can never settle.')));
  const revived = await worker.fetch(request(), env);
  assert.equal(revived.status, 200, 'a dead shared promise must not 500 the route');
  const revivedBody = await revived.json();
  assert.equal(revivedBody.totals.fixes, 1, 'the retry must return real data');
  assert.equal(calls, 1, 'the retry must refetch upstream in the calling request');
  console.log('PASS dead cross-request promise is dropped and retried in-request');

  let suggested;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/api/me')) return Response.json({ username: 'member', name: 'Member' });
    if (String(url).endsWith('/webhook/suggest')) { suggested = JSON.parse(options.body); return Response.json({ ok: true }); }
    throw new Error('unexpected fetch: ' + url);
  };
  const suggest = body => worker.fetch(new Request('https://mysweetpea.cc/api/suggest', {
    method: 'POST', headers: { Origin: 'https://mysweetpea.cc', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env);
  const accepted = await suggest({ service_name: 'Example', category: 'tools', reason: 'Useful to members' });
  assert.equal(accepted.status, 200, 'the real /api/me schema must authorize a signed-in member');
  assert.equal(suggested.your_name, 'Anonymous', 'omitting optional name respects Anonymous promise, not silent account name');
  const named = await suggest({ service_name: 'Example', category: 'tools', reason: 'Useful to members', your_name: 'Alex' });
  assert.equal(named.status, 200);
  assert.equal(suggested.your_name, 'Alex', 'explicit typed name is respected');
  const oversized = await suggest({ service_name: 'Example', category: 'tools', reason: 'x'.repeat(5000) });
  assert.equal(oversized.status, 413, 'actual body bytes are capped even without a trustworthy Content-Length');
  console.log('PASS authenticated suggestions + actual request-byte limit');

  {
    const rGet = await worker.fetch(new Request('https://mysweetpea.cc/.well-known/matrix/client', { headers: { Origin: 'https://element.example' } }), env);
    assert.equal(rGet.status, 200);
    assert.equal(rGet.headers.get('Access-Control-Allow-Origin'), '*');
    const rOpt = await worker.fetch(new Request('https://mysweetpea.cc/.well-known/matrix/client', { method: 'OPTIONS', headers: { Origin: 'https://element.example', 'Access-Control-Request-Method': 'GET' } }), env);
    assert.equal(rOpt.status, 204);
    assert.equal(rOpt.headers.get('Access-Control-Allow-Origin'), '*');
    assert.ok((rOpt.headers.get('Access-Control-Allow-Methods') || '').includes('GET'));
    console.log('PASS Matrix well-known CORS + OPTIONS');
  }
  {
    const seen = [];
    globalThis.fetch = async (url) => { seen.push(String(url)); return Response.json({ logged_in: true, name: 'Member Name' }); };
    const r1 = await worker.fetch(new Request('https://mysweetpea.cc/api/auth/state?name=1'), env);
    assert.equal(r1.status, 200);
    assert.ok(seen[0].endsWith('/api/auth/state?name=1'), 'forwards ?name=1: ' + seen[0]);
    const r2 = await worker.fetch(new Request('https://mysweetpea.cc/api/auth/state?admin=1&name=0'), env);
    assert.equal(r2.status, 200);
    assert.ok(seen[1].endsWith('/api/auth/state'), 'drops non-whitelisted params: ' + seen[1]);
    console.log('PASS /api/auth/state ?name=1 forward and parameter drop');
  }
  {
    const { default: freshWorker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#cache-ttl-check');
    nowOffset = 0;
    globalThis.fetch = healthyFetch;
    const cold = await freshWorker.fetch(new Request('https://mysweetpea.cc/api/commits'), env);
    assert.equal(cold.headers.get('X-Cache'), 'MISS');
    nowOffset = 60000;
    const hit = await freshWorker.fetch(new Request('https://mysweetpea.cc/api/commits'), env);
    assert.equal(hit.headers.get('X-Cache'), 'HIT');
    const cc = hit.headers.get('cache-control') || '';
    const ma = Number((cc.match(/max-age=(\d+)/) || [])[1] || -1);
    assert.ok(ma >= 235 && ma <= 240, 'remaining TTL ~240s after 60s elapsed (never full 300), got: ' + cc);
    nowOffset = 0;
    console.log('PASS /api/commits HIT Cache-Control uses remaining TTL');
  }
} finally {
  globalThis.fetch = realFetch;
  Date.now = realDateNow;
}
