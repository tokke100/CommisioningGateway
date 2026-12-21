'use strict';
/* Tests for the translations (web/js/i18n.js): same keys and placeholders in en/nl, fallback, used keys exist. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const I = require('../web/js/i18n.js');
const C = require('../web/js/gw-core.js');

const tests = [];
const t = (name, fn) => tests.push({ name, fn });
const ph = (s) => (s.match(/\{(\w+)\}/g) || []).sort().join(',');

t('i18n: every key in en also exists in nl and vice versa', () => {
  const en = Object.keys(I.DICT.en), nl = Object.keys(I.DICT.nl);
  assert.deepStrictEqual(en.filter((k) => !(k in I.DICT.nl)), [], 'missing in nl');
  assert.deepStrictEqual(nl.filter((k) => !(k in I.DICT.en)), [], 'missing in en');
  assert.ok(en.length > 100);
});

t('i18n: same {placeholders} in en and nl', () => {
  const bad = Object.keys(I.DICT.en).filter((k) => ph(I.DICT.en[k]) !== ph(I.DICT.nl[k]));
  assert.deepStrictEqual(bad, []);
});

t('i18n: t() replaces placeholders, falls back to en and then to the key', () => {
  assert.strictEqual(I.t('en', 'ago.s', { n: 5 }), '5 s ago');
  assert.strictEqual(I.t('nl', 'ago.s', { n: 5 }), '5 s geleden');
  assert.strictEqual(I.t('de', 'ago.s', { n: 5 }), '5 s ago', 'unknown language → en');
  assert.strictEqual(I.t(undefined, 'busy'), 'Working…');
  assert.strictEqual(I.t('nl', 'does.not.exist'), 'does.not.exist');
  assert.strictEqual(I.t('en', 'ago.s'), '{n} s ago', 'missing variable is left as is');
});

t('i18n: err()/errText() translate afterwards', () => {
  const e = I.err('err.badIp', { ip: 'x' });
  assert.strictEqual(e.message, 'Invalid IP: x');
  assert.strictEqual(I.errText('nl', e), 'Ongeldig IP: x');
  assert.strictEqual(I.errText('nl', new Error('plain')), 'plain');
});

t('i18n: validation and configControl follow the language', () => {
  assert.match(C.checkAssignment({ ip: '1.2.3', mask: '255.255.255.0' }, { lang: 'nl' }).errors[0], /ongeldig/);
  assert.match(C.checkAssignment({ ip: '1.2.3', mask: '255.255.255.0' }, {}).errors[0], /invalid/);
  const r = C.checkAssignment({ ip: '192.168.1.12', mask: '255.255.255.0', gw: '10.0.0.1' }, {});
  assert.deepStrictEqual(r.errorKeys, ['val.gwSubnet']);
  assert.strictEqual(C.configControl(0, 'nl').text, 'Vast IP (opgeslagen)');
  assert.strictEqual(C.configControl(0).text, 'Static IP (stored)');
});

t('i18n: time per language (24 h)', () => {
  const ts = new Date(2026, 0, 5, 14, 7, 9).getTime();
  assert.strictEqual(I.time('en', ts, true), '14:07:09');
  assert.strictEqual(I.time('nl', ts, false), '14:07');
});

t('i18n: all keys used in the code exist', () => {
  const root = path.join(__dirname, '..');
  const files = ['web/js/app.js', 'web/js/mock-api.js', 'web/js/gw-core.js', 'web/index.html', 'service/server.js']
    .concat(fs.readdirSync(path.join(root, 'service/lib')).map((f) => 'service/lib/' + f));
  const prefix = /^(tab|sim|hist|log|sys|f|theme|ago|fld|step|dev|req|proxy|toast|sheet|h|clock|csv|state|sec|set|res|ban|chip|mode|val|cc|err|cip|why|mock|busy)\.[A-Za-z0-9]+$/;
  const missing = [];
  files.forEach((f) => {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    (src.match(/['"][A-Za-z]+\.[A-Za-z0-9]+['"]/g) || []).map((x) => x.slice(1, -1)).filter((k) => prefix.test(k) && !['val.ip', 'val.gw', 'state.json'].includes(k)).forEach((k) => { if (!(k in I.DICT.en)) missing.push(f + ': ' + k); });
    (src.match(/data-i18n[a-z-]*="([^"]+)"/g) || []).map((x) => x.replace(/^[^=]+="|"$/g, '')).forEach((k) => { if (!(k in I.DICT.en)) missing.push(f + ': ' + k); });
  });
  assert.deepStrictEqual(missing, []);
  // dynamic keys
  ['manual', 'cableOut', 'nextDevice', 'serviceStopped', 'ipChanged', 'replaced', 'timeout', 'networkDetected'].forEach((w) => assert.ok(('why.' + w) in I.DICT.en, w));
  ['time', 'clock', 'name', 'mac', 'ip', 'mask', 'gateway', 'product', 'vendor', 'serial', 'method', 'status', 'type', 'text'].forEach((c) => assert.ok(('csv.' + c) in I.DICT.en, c));
  ['waiting', 'request', 'assigned', 'confirmed', 'done'].forEach((s) => assert.ok(('state.' + s) in I.DICT.en, s));
  Object.keys(require('../service/lib/cip').GENERAL_STATUS).forEach((c) => assert.ok(('cip.st.' + c) in I.DICT.en, 'cip.st.' + c));
});

module.exports = async function run() {
  let ok = 0, fail = 0;
  for (const x of tests) {
    try { await x.fn(); ok++; } catch (e) { fail++; console.log('FOUT  ' + x.name + '\n      ' + (e.stack || e.message).split('\n').slice(0, 40).join('\n      ')); }
  }
  return { ok, fail };
};
