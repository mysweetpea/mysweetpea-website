// Boundary sanitising for untrusted API list payloads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const src = fs.readFileSync(require('node:path').join(__dirname, 'public/index.html'), 'utf8');
const m = src.match(/const validObjects = ([^\n]+);/);
assert.ok(m, 'shared validObjects sanitizer is missing');
const validObjects = new Function(`return (${m[1]})`)();
assert.deepEqual(validObjects([null, { id: 1 }, 0, 'x', undefined, { id: 2 }]), [{ id: 1 }, { id: 2 }]);
assert.deepEqual(validObjects(null), []);
assert.deepEqual(validObjects({}), []);
const urlMatch = src.match(/const safeHttpUrl = ([^\n]+);/);
assert.ok(urlMatch, 'shared safeHttpUrl validator is missing');
const safeHttpUrl = new Function('URL', `return (${urlMatch[1]})`)(URL);
assert.equal(safeHttpUrl('javascript:alert(1)'), '');
assert.equal(safeHttpUrl('data:text/html,x'), '');
assert.equal(safeHttpUrl('https://github.com/mysweetpea/mysweetpea-homelab/commit/abc'), 'https://github.com/mysweetpea/mysweetpea-homelab/commit/abc');
for (const marker of ['validObjects(d && d.items)', 'validObjects(updData.updates)', 'safeHttpUrl(u.releaseUrl)']) {
  assert.ok(src.includes(marker), marker);
}
console.log('PASS malformed API list entries are dropped at every media/update boundary');
