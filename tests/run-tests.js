'use strict';
/* Node tests for the core: node tests/run-tests.js */
const assert = require('assert');
const C = require('../web/js/gw-core.js');

let ok = 0, fail = 0;
function t(name, fn) {
  try { fn(); ok++; } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + e.message); }
}

t('ipToInt/intToIp', () => {
  assert.strictEqual(C.intToIp(C.ipToInt('192.168.50.10')), '192.168.50.10');
  assert.strictEqual(C.ipToInt('255.255.255.255'), 0xFFFFFFFF);
  assert.strictEqual(C.ipToInt('256.1.1.1'), null);
  assert.strictEqual(C.ipToInt('192.168.050.1'), null);
  assert.strictEqual(C.ipToInt('1.2.3'), null);
});

t('mask', () => {
  assert.ok(C.isValidMask('255.255.255.0'));
  assert.ok(C.isValidMask('255.255.252.0'));
  assert.ok(!C.isValidMask('255.0.255.0'));
  assert.ok(!C.isValidMask('255.255.255.255'));
  assert.ok(!C.isValidMask('0.0.0.0'));
  assert.strictEqual(C.prefixLen('255.255.255.0'), 24);
});

t('MAC', () => {
  assert.strictEqual(C.normMac('02-1a-00-00-00-0b'), '02:1A:00:00:00:0B');
  assert.strictEqual(C.normMac('021a.0000.000b'), '02:1A:00:00:00:0B');
  assert.strictEqual(C.normMac('02:1A:00:00:00'), null);
  assert.ok(C.isLocalMac('02:1A:00:00:00:0B'));
  assert.ok(!C.isLocalMac('00:1A:00:00:00:0B'));
});

const ctx = { selfIp: '192.168.50.250', used: [{ ip: '192.168.50.11', mac: '02:1A:00:00:00:11', label: 'DEMO_FT101' }], pool: { start: '192.168.50.10', end: '192.168.50.99' } };

t('assignment ok', () => {
  const r = C.checkAssignment({ ip: '192.168.50.12', mask: '255.255.255.0', gw: '192.168.50.1' }, ctx);
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(r.warnings, []);
});

t('assignment errors', () => {
  const e = (a, extra) => C.checkAssignment(a, Object.assign({}, ctx, extra)).errors.join(' | ');
  assert.match(e({ ip: '192.168.50.0', mask: '255.255.255.0' }), /network address/);
  assert.match(e({ ip: '192.168.50.255', mask: '255.255.255.0' }), /broadcast/);
  assert.match(e({ ip: '192.168.50.12', mask: '255.255.255.0', gw: '192.168.51.1' }), /Gateway is not/);
  assert.match(e({ ip: '192.168.50.250', mask: '255.255.255.0' }), /eth0/);
  assert.match(e({ ip: '192.168.50.11', mask: '255.255.255.0' }), /DEMO_FT101/);
  // same MAC gets the same IP again: no conflict
  assert.strictEqual(e({ ip: '192.168.50.11', mask: '255.255.255.0' }, { mac: '02:1a:00:00:00:11' }), '');
  assert.match(e({ ip: '127.0.0.5', mask: '255.0.0.0' }), /reserved/);
});

t('assignment warnings', () => {
  const w = C.checkAssignment({ ip: '10.1.1.5', mask: '255.255.255.0' }, ctx).warnings.join(' | ');
  assert.ok(!/eth0/.test(w), 'no more eth0 subnet warning (helper address)');
  assert.match(w, /outside the configured range/);
});

t('gateway 0.0.0.0 = no gateway', () => {
  assert.deepStrictEqual(C.checkAssignment({ ip: '192.168.50.12', mask: '255.255.255.0', gw: '0.0.0.0' }, ctx).errors, []);
});

t('helperIp', () => {
  assert.strictEqual(C.helperIp('10.20.30.45', '255.255.255.0', '10.20.30.1'), '10.20.30.254');
  assert.strictEqual(C.helperIp('10.20.30.254', '255.255.255.0', '10.20.30.253'), '10.20.30.252');
  assert.strictEqual(C.helperIp('10.20.30.5', '255.255.255.252'), '10.20.30.6');
  assert.strictEqual(C.helperIp('10.20.30.6', '255.255.255.252', '10.20.30.5'), null);
});

t('nextFreeIp', () => {
  assert.strictEqual(C.nextFreeIp({ start: '192.168.50.10', end: '192.168.50.12' }, ['192.168.50.10', '192.168.50.11']), '192.168.50.12');
  assert.strictEqual(C.nextFreeIp({ start: '192.168.50.10', end: '192.168.50.10' }, ['192.168.50.10']), null);
});

t('Configuration Control (0xF5 attr 3)', () => {
  assert.strictEqual(C.configControl(0x01).method, 'bootp');
  assert.strictEqual(C.configControl(0x12).method, 'dhcp');
  assert.strictEqual(C.configControl(0x12).dns, true);
  assert.strictEqual(C.configControl(0x00).method, 'static');
  assert.strictEqual(C.configControlStatic(0x11), 0x10);
  assert.strictEqual(C.configControlStatic(0x02), 0x00);
});

t('CSV', () => {
  assert.strictEqual(C.toCsv([{ a: 'x;y', b: 1 }], ['a', 'b']), 'a;b\r\n"x;y";1');
});

console.log(`core: ${ok} passed, ${fail} failed`);
(async () => {
  const sv = await require('./service-tests.js')();
  console.log(`service: ${sv.ok} passed, ${sv.fail} failed`);
  const tr = await require('./i18n-tests.js')();
  console.log(`translations: ${tr.ok} passed, ${tr.fail} failed`);
  const passed = ok + sv.ok + tr.ok, failed = fail + sv.fail + tr.fail;
  console.log(`
Total: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
