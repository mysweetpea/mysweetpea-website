import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./src/index.js', import.meta.url), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64') + '#geo-gate');

const env = { ASSETS: { fetch: async () => new Response('asset', { status: 200 }) } };
const req = (cf, path = '/') => ({ url: 'https://mysweetpea.cc' + path, method: 'GET', cf });
const statusFor = async (cf, path) => (await worker.fetch(req(cf, path), env)).status;

const md = { country: 'US', regionCode: 'MD', asn: 701, asOrganization: 'Verizon Business' };
const ontario = { country: 'CA', regionCode: 'ON', asn: 577, asOrganization: 'Bell Canada' };

assert.equal(await statusFor(md), 200, 'MD allowed');
assert.equal(await statusFor({ ...md, regionCode: 'NJ' }), 200, 'NJ allowed');
assert.equal(await statusFor({ ...md, regionCode: 'NY' }), 200, 'NY allowed');
assert.equal(await statusFor(ontario), 200, 'ON allowed (incl. Toronto)');
assert.equal(await statusFor({ ...md, regionCode: 'CA', asn: 20115, asOrganization: 'Charter Communications' }), 200, 'US-CA residential allowed');

assert.equal(await statusFor({ ...md, regionCode: 'CA', asn: 16509, asOrganization: 'Amazon.com' }), 403, 'US-CA hosting ASN still blocked');
assert.equal(await statusFor({ ...md, regionCode: 'NV' }), 403, 'US-NV blocked');
assert.equal(await statusFor({ ...ontario, regionCode: 'BC' }), 403, 'CA-BC blocked');
assert.equal(await statusFor({ country: 'ES', regionCode: 'CA', asn: 12430, asOrganization: 'Vodafone Spain' }), 403, 'ES region CA blocked (country-scoped)');
assert.equal(await statusFor({ ...ontario, regionCode: 'QC' }), 403, 'CA-QC blocked');
assert.equal(await statusFor({ country: 'PL', regionCode: '', asn: 5617, asOrganization: 'Orange Polska' }), 403, 'PL blocked');
{
  const r = await worker.fetch(req({ ...md, regionCode: 'CA', asn: 16509, asOrganization: 'Amazon.com' }), env);
  const body = await r.text();
  assert.ok(!/only available to visitors|New Jersey|Ontario|location/i.test(body), '403 page must not reveal geo rule or allowlist');
  assert.ok(body.includes('This site isn’t available to you'), '403 copy matches spec');
}
assert.equal(await statusFor({ country: 'US', regionCode: 'VA', asn: 31898, asOrganization: 'Oracle Public Cloud' }), 403, 'Oracle VA (VPS) blocked');
assert.equal(await statusFor({ ...md, asn: 16509, asOrganization: 'Amazon.com' }), 403, 'AWS ASN blocked');
assert.equal(await statusFor({ ...md, asn: 99999, asOrganization: 'DigitalOcean, LLC' }), 403, 'hosting org blocked');

assert.equal(await statusFor(md, '/.well-known/matrix/server'), 200, 'well-known open to all');
assert.equal(await statusFor(undefined), 200, 'no request.cf (tests/dev) passes through');

console.log('geo gate ok');
