/* Password-reset reminder: boot only prompts when me.temp_password === true
 * (explicit admin /resend flag), once per browser session, and opens Edit profile
 * with the password section expanded. mspMoonfinPrompt keeps its boolean contract.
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

function runPrompt(els) {
  const document = { getElementById: (id) => els[id] || null };
  const window = { mspOpenGuide() {} };
  const fn = new Function('document', 'window', 'setTimeout', `return (${fnSrc});`)(document, window, () => {});
  return fn('first');
}

assert.equal(runPrompt({}), false, 'no dialog node -> false');
assert.equal(runPrompt(makeEls(function () { this.open = true; })), true, 'dialog opened -> true');
assert.equal(runPrompt(makeEls(function () { throw new Error('nope'); })), false, 'showModal throws -> false');
assert.equal(runPrompt(makeEls(function () { /* leaves open false */ })), false, 'dialog did not open -> false');

// Behavioral test of the boot temp-password reminder block.
const bStart = html.indexOf('if (me.temp_password === true) {');
assert(bStart > 0, 'boot temp_password branch not found');
const bEnd = html.indexOf('\n  } catch (e) {}', bStart);
assert(bEnd > bStart, 'boot temp_password branch end not found');
const bootSrc = html.slice(bStart, bEnd + '\n  } catch (e) {}'.length);

function runBootReminder({ temp, storedSeen }) {
  const timers = [];
  const store = new Map(storedSeen ? [['msp_pwremind_v1:komal', '1']] : []);
  const els = {};
  let modalHtml = null, closed = 0, profileOpened = 0, toggled = 0, focused = 0;
  const document = {
    getElementById(id) {
      if (id === 'modal') return { id: 'modal' };
      if (id === 'pwremind-later') return els.later || null;
      if (id === 'pwremind-go') return els.go || null;
      if (id === 'pf-pw-toggle') return { click() { toggled++; } };
      if (id === 'pw-new') return { focus() { focused++; } };
      return null;
    },
  };
  const sessionStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const modal = (h) => {
    modalHtml = h;
    els.later = { onclick: null };
    els.go = { onclick: null };
  };
  const closeModal = () => { closed++; };
  const window = { openProfileModal() { profileOpened++; } };
  const run = new Function('me', 'document', 'sessionStorage', 'modal', 'closeModal', 'window', 'setTimeout',
    'try {\n' + bootSrc);
  run({ temp_password: temp, username: 'Komal' }, document, sessionStorage, modal, closeModal, window, (fn) => timers.push(fn));
  timers.splice(0).forEach((fn) => fn());
  return { modalHtml, store, timers, els, closeModal, get closed() { return closed; }, get profileOpened() { return profileOpened; }, get toggled() { return toggled; }, get focused() { return focused; }, runNow: (fns) => fns.splice(0).forEach((f) => f()) };
}

const r1 = runBootReminder({ temp: true, storedSeen: false });
assert.ok(r1.modalHtml && /Your password was reset/.test(r1.modalHtml), 'temp reset renders reminder modal');
assert.equal(r1.store.get('msp_pwremind_v1:komal'), '1', 'seen flag written once modal shown');
r1.els.go.onclick();
assert.equal(r1.profileOpened, 1, 'Change password opens profile modal');
assert.equal(r1.timers.length, 1, 'defers expanding password section');
r1.runNow(r1.timers);
assert.equal(r1.toggled, 1, 'password section expanded');
assert.equal(r1.focused, 1, 'new password field focused');

const r2 = runBootReminder({ temp: true, storedSeen: true });
assert.equal(r2.modalHtml, null, 'no reminder again in same browser session');
const r3 = runBootReminder({ temp: false, storedSeen: false });
assert.equal(r3.modalHtml, null, 'normal account never gets temp reminder');

console.log('ok   Moonfin prompt contract + temp-password reset reminder behavior');
