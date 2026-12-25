/* First-run Moonfin prompt: mspMoonfinPrompt returns whether the dialog really
 * opened, so boot only writes the one-time 'seen' flag after a real open — a
 * transient failure (missing node, showModal throwing) must not eat the prompt.
 */
const fs = require('fs');
const assert = require('node:assert/strict');

const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');
const start = html.indexOf('window.mspMoonfinPrompt = function (mode) {');
assert(start > 0, 'mspMoonfinPrompt not found');
const end = html.indexOf('\n};', start);
assert(end > start, 'mspMoonfinPrompt end not found');
const fnSrc = html.slice(start, end + 2).replace(/^window\.mspMoonfinPrompt = /, '');

function makeEls(showModal) {
  const el = () => ({ onclick: null, focus() {}, textContent: '' });
  const dlg = { open: false, close() { this.open = false; } };
  if (showModal) dlg.showModal = showModal.bind(dlg);
  return { 'mf-dialog': dlg, 'mf-yes': el(), 'mf-no': el(), 'mf-close': el(), 'mf-eyebrow': el(), 'mf-copy': el() };
}

function run(els) {
  const document = { getElementById: (id) => els[id] || null };
  const window = { mspOpenGuide() {} };
  const fn = new Function('document', 'window', 'setTimeout', `return (${fnSrc});`)(document, window, () => {});
  return fn('first');
}

assert.equal(run({}), false, 'no dialog node -> false');
assert.equal(run(makeEls(function () { this.open = true; })), true, 'dialog opened -> true');
assert.equal(run(makeEls(function () { throw new Error('nope'); })), false, 'showModal throws -> false');
assert.equal(run(makeEls(function () { /* leaves open false */ })), false, 'dialog did not open -> false');
assert.ok(/mfOpened\s*=\s*window\.mspMoonfinPrompt\('first'\)\s*!==\s*false/.test(html), 'boot must read the boolean return');
assert.ok(/if\s*\(mfOpened\)\s*\{[^}]*localStorage\.setItem\(mfKey,\s*'1'\)/.test(html), 'seen flag is written only when the dialog opened');
console.log('ok   Moonfin first-run prompt reports whether the dialog opened');
