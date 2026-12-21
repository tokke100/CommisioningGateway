'use strict';
/* Service tests: packets (BOOTP/DHCP, CIP) and the gateway logic against a mock device on 127.0.0.2. */
const assert = require('assert');
const dhcp = require('../service/lib/dhcp');
const cip = require('../service/lib/cip');
const { Gateway } = require('../service/lib/gateway');
const { createDevice } = require('./mock-device');

const tests = [];
const t = (name, fn) => tests.push({ name, fn });
const MAC = '02:1A:00:00:00:0B';

/* ---------- BOOTP/DHCP ---------- */
t('DHCP: build and parse a request', () => {
  const p = dhcp.parse(dhcp.buildRequest({ mac: MAC, xid: 0xCAFEBABE, dhcpType: dhcp.DHCP.DISCOVER }));
  assert.strictEqual(p.chaddr, MAC);
  assert.strictEqual(p.xid, 0xCAFEBABE);
  assert.strictEqual(p.msgType, dhcp.DHCP.DISCOVER);
  assert.strictEqual(dhcp.describe(p), 'DHCPDISCOVER');
  assert.strictEqual(p.flags, 0x8000);
});

t('BOOTP: request without magic cookie', () => {
  const b = dhcp.buildRequest({ mac: MAC });
  b.writeUInt32BE(0, 236);
  const p = dhcp.parse(b);
  assert.strictEqual(p.dhcp, false);
  assert.strictEqual(dhcp.describe(p), 'BOOTREQUEST');
});

t('BOOTP: invalid packets', () => {
  assert.throws(() => dhcp.parse(Buffer.alloc(100)), /too short/);
  const b = dhcp.buildRequest({ mac: MAC }); b[2] = 8;
  assert.throws(() => dhcp.parse(b), /Ethernet/);
  const c = dhcp.buildRequest({ mac: MAC, dhcpType: 1 }); c[241] = 200; // option 53 with length 200
  assert.throws(() => dhcp.parse(c.subarray(0, 250)), /past the packet/);
});

t('BOOTREPLY: fields, options, minimum 300 bytes', () => {
  const req = dhcp.parse(dhcp.buildRequest({ mac: MAC, xid: 7 }));
  const r = dhcp.parse(dhcp.buildReply(req, { ip: '192.168.1.50', mask: '255.255.255.0', gw: '192.168.1.1', serverIp: '192.168.1.254' }));
  assert.strictEqual(r.op, dhcp.BOOTREPLY);
  assert.strictEqual(r.xid, 7);
  assert.strictEqual(r.yiaddr, '192.168.1.50');
  assert.strictEqual(r.siaddr, '192.168.1.254');
  assert.strictEqual(r.chaddr, MAC);
  assert.strictEqual(dhcp.optIp(r.options[dhcp.OPT.MASK]), '255.255.255.0');
  assert.strictEqual(dhcp.optIp(r.options[dhcp.OPT.ROUTER]), '192.168.1.1');
  assert.strictEqual(r.msgType, null);
  assert.ok(dhcp.buildReply(req, { ip: '192.168.1.50', mask: '255.255.255.0', serverIp: '192.168.1.254' }).length >= 300);
});

t('DHCPOFFER: type, server ID, infinite lease, no router without gateway', () => {
  const req = dhcp.parse(dhcp.buildRequest({ mac: MAC, dhcpType: dhcp.DHCP.DISCOVER }));
  const r = dhcp.parse(dhcp.buildReply(req, { ip: '10.0.0.5', mask: '255.255.255.0', gw: '', serverIp: '10.0.0.254', dhcpType: dhcp.DHCP.OFFER }));
  assert.strictEqual(r.msgType, dhcp.DHCP.OFFER);
  assert.strictEqual(dhcp.optIp(r.options[dhcp.OPT.SERVER_ID]), '10.0.0.254');
  assert.strictEqual(r.options[dhcp.OPT.LEASE].readUInt32BE(0), 0xFFFFFFFF);
  assert.strictEqual(r.options[dhcp.OPT.ROUTER], undefined);
});

t('DHCP: decisions', () => {
  const b = { ip: '10.0.0.5', mask: '255.255.255.0' };
  const P = (o) => dhcp.parse(dhcp.buildRequest(Object.assign({ mac: MAC }, o)));
  assert.strictEqual(dhcp.decide(P({ dhcpType: 1 }), null, '10.0.0.254').action, 'wait');
  assert.strictEqual(dhcp.decide(P({ dhcpType: 1 }), b, '10.0.0.254').name, 'DHCPOFFER');
  assert.strictEqual(dhcp.decide(P({ dhcpType: 3, requestedIp: '10.0.0.5', serverId: '10.0.0.254' }), b, '10.0.0.254').name, 'DHCPACK');
  assert.strictEqual(dhcp.decide(P({ dhcpType: 3, requestedIp: '10.0.0.9', serverId: '10.0.0.254' }), b, '10.0.0.254').name, 'DHCPNAK');
  assert.strictEqual(dhcp.decide(P({ dhcpType: 3, requestedIp: '10.0.0.5', serverId: '10.0.0.1' }), b, '10.0.0.254').action, 'ignore');
  assert.strictEqual(dhcp.decide(P({ dhcpType: 3, ciaddr: '10.0.0.5' }), b, '10.0.0.254').name, 'DHCPACK'); // renew
  assert.strictEqual(dhcp.decide(P({ dhcpType: 4, requestedIp: '10.0.0.5' }), b, '10.0.0.254').action, 'log');
  assert.strictEqual(dhcp.decide(P({}), b, '10.0.0.254').name, 'BOOTREPLY');
});

/* ---------- CIP ---------- */
t('CIP: encapsulation header', () => {
  const e = cip.encap(cip.CMD.REGISTER_SESSION, 0, Buffer.from([1, 0, 0, 0]));
  assert.strictEqual(e.length, 28);
  assert.deepStrictEqual(Array.from(e.subarray(0, 4)), [0x65, 0x00, 0x04, 0x00]);
  assert.strictEqual(cip.parseEncap(e.subarray(0, 20)), null);
  assert.strictEqual(cip.parseEncap(e).command, 0x65);
});

t('CIP: path and SendRRData for Set 0xF5/1/3', () => {
  assert.deepStrictEqual(Array.from(cip.path(0xF5, 1, 3)), [0x20, 0xF5, 0x24, 0x01, 0x30, 0x03]);
  const d = cip.sendRRData(cip.SVC.SET_ATTRIBUTE_SINGLE, 0xF5, 1, 3, Buffer.from([0, 0, 0, 0]));
  assert.strictEqual(d.readUInt16LE(6), 2);         // 2 CPF items
  assert.strictEqual(d.readUInt16LE(12), 0x00B2);   // unconnected data
  assert.deepStrictEqual(Array.from(d.subarray(16, 24)), [0x10, 0x03, 0x20, 0xF5, 0x24, 0x01, 0x30, 0x03]);
});

t('CIP: ListIdentity round trip', () => {
  const r = cip.parseEncap(cip.buildListIdentityReply({ ip: '192.168.1.212', vendorId: 1182, deviceType: 0x2B, productCode: 77, revision: '1.3', serial: '0x5E0000B7', productName: 'Promass 500 (demo)' }));
  const [id] = cip.parseListIdentity(r.data);
  assert.strictEqual(id.ip, '192.168.1.212');
  assert.strictEqual(id.vendorId, 1182);
  assert.strictEqual(id.productName, 'Promass 500 (demo)');
  assert.strictEqual(id.serial, '0x5E0000B7');
  assert.strictEqual(id.revision, '1.003');
});

t('CIP: attr 5 Interface Configuration (UDINT little-endian)', () => {
  const b = cip.encodeInterfaceConfig({ ip: '192.168.1.10', mask: '255.255.255.0', gw: '192.168.1.1', domain: 'abc' });
  assert.deepStrictEqual(Array.from(b.subarray(0, 4)), [10, 1, 168, 192]);
  assert.strictEqual(b.length, 26); // 22 + 3 characters + 1 padding
  const d = cip.decodeInterfaceConfig(b);
  assert.strictEqual(d.ip, '192.168.1.10'); assert.strictEqual(d.gw, '192.168.1.1'); assert.strictEqual(d.domain, 'abc');
});

t('CIP: status texts', () => {
  assert.match(cip.statusText(0x14), /not supported/);
  assert.throws(() => cip.ok({ status: 0x0E, extStatus: [] }, 'Set'), /not settable/);
});

/* ---------- gateway against mock device ---------- */
function stubNif() {
  return {
    platform: 'laptop', canHelper: false,
    carrier: () => true, addresses: () => [{ ip: '127.0.0.1', mask: '255.0.0.0' }],
    linkUp: async () => {}, addAddr: async () => {}, delAddr: async () => {}, routeBroadcast: async () => {},
    wifiClients: async () => new Set(), lastWifi: () => new Set(), neighbours: () => [], ipForward: () => false, overlayFs: () => false
  };
}
function newGw() {
  const gw = new Gateway({ platform: 'laptop', eth: 'test', cipPort: 44819, allowLoopback: true, http: { host: '127.0.0.1', port: 0 }, version: 'test', defaults: { mask: '255.0.0.0', poolStart: '127.0.0.10', poolEnd: '127.0.0.99' } }, stubNif());
  gw.state.system.eth0.link = true;
  gw.sent = [];
  gw.sock = { send: (buf, port, host, cb) => { gw.sent.push({ p: dhcp.parse(buf), port, host }); cb(); } };
  gw.on('error', () => {});
  return gw;
}

t('Gateway: DHCP flow DISCOVER → OFFER → REQUEST → ACK', async () => {
  const gw = newGw();
  await gw.onDhcp(dhcp.buildRequest({ mac: MAC, xid: 1, dhcpType: dhcp.DHCP.DISCOVER }), {});
  assert.strictEqual(gw.state.current.state, 'request');
  assert.strictEqual(gw.sent.length, 0, 'no reply without binding');
  await assert.rejects(gw.assign({ ip: '127.0.0.1', mask: '255.0.0.0' }), /own address/);
  assert.strictEqual(gw.state.current.state, 'request');
  await gw.assign({ ip: '127.0.0.50', mask: '255.0.0.0', gw: '', label: 'FT101' });
  gw.stopPoll();
  assert.strictEqual(gw.sent.length, 1);
  assert.strictEqual(gw.sent[0].p.msgType, dhcp.DHCP.OFFER);
  assert.strictEqual(gw.sent[0].p.yiaddr, '127.0.0.50');
  assert.strictEqual(gw.sent[0].host, '255.255.255.255');
  assert.strictEqual(gw.sent[0].port, 68);
  const sid = dhcp.optIp(gw.sent[0].p.options[dhcp.OPT.SERVER_ID]);
  await gw.onDhcp(dhcp.buildRequest({ mac: MAC, xid: 1, dhcpType: dhcp.DHCP.REQUEST, requestedIp: '127.0.0.50', serverId: sid }), {});
  gw.stopPoll();
  assert.strictEqual(gw.sent[1].p.msgType, dhcp.DHCP.ACK);
});

t('Gateway: second MAC = not 1:1, assignment blocked', async () => {
  const gw = newGw();
  await gw.onDhcp(dhcp.buildRequest({ mac: MAC, dhcpType: 1 }), {});
  await gw.onDhcp(dhcp.buildRequest({ mac: '02:1A:00:00:00:99', dhcpType: 1 }), {});
  assert.ok(gw.onNetwork());
  await assert.rejects(gw.assign({ ip: '127.0.0.50', mask: '255.0.0.0' }), /1-to-1/);
});

t('Gateway: duplicate IP from history rejected', async () => {
  const gw = newGw();
  gw.state.history.push({ ip: '127.0.0.50', mac: '02:1A:00:00:00:77', label: 'FT100' });
  await gw.onDhcp(dhcp.buildRequest({ mac: MAC, dhcpType: 1 }), {});
  await assert.rejects(gw.assign({ ip: '127.0.0.50', mask: '255.0.0.0' }), /FT100/);
});

t('Gateway + mock device: identify, DHCP off, change IP', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2' });
  await dev.start();
  try {
    const gw = newGw();
    gw.newCurrent(null, null);
    assert.ok(await gw.identify('127.0.0.2', true));
    const c = gw.state.current;
    assert.strictEqual(c.dev.vendor, 'Endress+Hauser');
    assert.strictEqual(c.dev.cfg, 0x02);
    assert.strictEqual(c.mac, MAC, 'MAC via 0xF6/1/3');
    assert.strictEqual(c.state, 'confirmed');
    await gw.disableBootp();
    assert.strictEqual(dev.cfg, 0x00);
    assert.strictEqual(c.state, 'done');
    await gw.setIp({ ip: '127.0.0.3', mask: '255.0.0.0', gw: '' });
    gw.stopPoll();
    assert.strictEqual(dev.ifc.ip, '127.0.0.3');
    assert.strictEqual(dev.writes.filter((w) => w.attr === 5).length, 1);
  } finally { dev.stop(); }
});

t('Gateway + mock device: slow start → retry, name from history', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2' });
  const gw = newGw();
  gw.cfg.retryMs = 200; gw.cfg.retryWindowMs = 10000;
  gw.state.history.push({ mac: MAC, ip: '127.0.0.2', label: 'FT-HIST', ts: 1 });
  try {
    gw.newCurrent(null, null);
    assert.strictEqual(await gw.identify('127.0.0.2'), false);
    assert.match(gw.state.log[0].text, /retrying/);
    await dev.start();
    for (let i = 0; i < 40 && !(gw.state.current && gw.state.current.dev); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(gw.state.current.dev, 'identified after retry');
    assert.strictEqual(gw.state.current.label, 'FT-HIST');
    assert.strictEqual(gw.poller, null, 'retrying stopped');
  } finally { gw.stopPoll(); dev.stop(); }
});

t('Gateway: name for MAC — reservation takes precedence over history', () => {
  const gw = newGw();
  gw.state.history.push({ mac: MAC, label: 'OLD' });
  assert.strictEqual(gw.knownLabel(MAC), 'OLD');
  gw.state.reservations.push({ mac: MAC, ip: '127.0.0.9', label: 'RES' });
  assert.strictEqual(gw.knownLabel(MAC), 'RES');
  gw.newCurrent(MAC, 'DHCP');
  assert.strictEqual(gw.state.current.label, 'RES');
  assert.strictEqual(gw.knownLabel(null), '');
});

t('Gateway + mock device: attr 3 not settable → clean error, nothing changed', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2', readOnlyCfg: true });
  await dev.start();
  try {
    const gw = newGw();
    gw.newCurrent(null, null);
    await gw.identify('127.0.0.2', true);
    await assert.rejects(gw.disableBootp(), /not settable/);
    assert.strictEqual(dev.cfg, 0x02);
    assert.ok(gw.state.log.some((l) => /web page/.test(l.text)));
  } finally { dev.stop(); }
});

t('Gateway + mock device: safety stop if attr 5 does not match', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2', ifc: { ip: '2.0.0.127', mask: '255.0.0.0', gw: '0.0.0.0', dns1: '0.0.0.0', dns2: '0.0.0.0', domain: '' } });
  await dev.start();
  try {
    const gw = newGw();
    gw.newCurrent(null, null);
    await gw.identify('127.0.0.2', true);
    await assert.rejects(gw.setIp({ ip: '127.0.0.3', mask: '255.0.0.0' }), /Safety stop/);
    assert.strictEqual(dev.writes.length, 0);
  } finally { dev.stop(); }
});

t('Gateway + mock device without TCP/IP object: identified, attr 3 unknown', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2', noTcpip: true });
  await dev.start();
  try {
    const gw = newGw();
    gw.newCurrent(null, null);
    assert.ok(await gw.identify('127.0.0.2', true));
    assert.strictEqual(gw.state.current.dev.cfg, null);
    assert.strictEqual(gw.state.current.state, 'confirmed');
  } finally { dev.stop(); }
});

t('Gateway: sync clock with the phone', async () => {
  const gw = newGw();
  await gw.setClock(Date.now() + 3600e3);
  assert.ok(Math.abs(gw.now() - Date.now() - 3600e3) < 1000);
  assert.match(gw.state.log[0].text, /Clock/);
  await assert.rejects(gw.setClock('x'), /Invalid/);
});

t('Gateway: entries before the phone clock sync are adjusted afterwards, previous start is not', async () => {
  const gw = newGw();
  const old = { ts: 1000, type: 'sys', text: 'previous start', nosync: true, boot: 'other' };
  gw.state.log.push(old);
  gw.log('sys', 'eth0 link up');
  gw.state.history.unshift({ mac: MAC, ip: '127.0.0.50', ...gw.stamp() });
  const before = gw.state.log[0].ts;
  assert.ok(gw.state.log[0].nosync);
  await gw.setClock(Date.now() + 74800e3);
  const link = gw.state.log.find((l) => l.text === 'eth0 link up');
  assert.ok(!link.nosync && Math.abs(link.ts - before - 74800e3) < 1000, 'entry of this start adjusted');
  assert.ok(!gw.state.history[0].nosync && gw.state.history[0].ts > before + 74000e3, 'history adjusted');
  assert.ok(old.nosync && old.ts === 1000, 'previous start untouched');
  assert.match(gw.state.log[0].text, /2 earlier entries adjusted/);
  gw.log('sys', 'after sync');
  assert.ok(!gw.state.log[0].nosync);
  const n = gw.state.log.length;
  await gw.setClock(Date.now() + 74810e3);
  assert.strictEqual(gw.state.log.length, n, 'small deviation after sync: nothing logged');
});

t('Gateway: development mode (home wifi) keeps eth0 closed', async () => {
  const gw = new Gateway({ platform: 'pi', devMode: true, eth: 'eth0', cipPort: 44819, http: { host: '192.168.0.50', port: 0 }, version: 'test' }, stubNif());
  gw.on('error', () => {});
  let linkUp = 0;
  gw.nif.linkUp = async () => { linkUp++; };
  await gw.start();
  assert.strictEqual(gw.state.system.mode, 'home');
  assert.strictEqual(gw.sock, undefined, 'no BOOTP/DHCP socket');
  assert.strictEqual(linkUp, 0, 'eth0 not brought up');
  assert.match(gw.state.log[0].text, /Development mode/);
  for (const f of [() => gw.assign({ ip: '192.168.1.10', mask: '255.255.255.0' }), () => gw.identify('192.168.1.10'), () => gw.disableBootp(),
    () => gw.setIp({ ip: '192.168.1.11', mask: '255.255.255.0' }), () => gw.proxyStart(), () => gw.onDhcp(dhcp.buildRequest({ mac: MAC, dhcpType: 1 }), {})]) {
    await assert.rejects(f(), /Development mode/);
  }
  assert.strictEqual(newGw().state.system.mode, 'ap');
});

t('Gateway: system clock jump (NTP, home mode) does not change the phone time', async () => {
  const gw = newGw();
  let m = 1000; gw.mono = () => m;
  gw.log('sys', 'before phone sync');
  m = 6000;
  const T = 1800000000000;
  await gw.setClock(T);
  assert.strictEqual(gw.state.log.find((l) => l.text === 'before phone sync').ts, T - 5000, 'recalculated via monotonic clock');
  const real = Date.now;
  try {
    Date.now = () => real() + 83795e3; // NTP moves the system clock forward by ±23 h
    m = 16000;
    assert.strictEqual(gw.now(), T + 10000);
    const n = gw.state.log.length;
    await gw.setClock(T + 10500);
    assert.strictEqual(gw.state.log.length, n, 'no new "synced" entry: phone and Pi stay in step');
  } finally { Date.now = real; }
});

t('Gateway: DHCP from a wifi client (phone) is ignored', async () => {
  const gw = newGw();
  gw.nif.wifiClients = async () => new Set(['02:AA:00:00:00:01']);
  await gw.onDhcp(dhcp.buildRequest({ mac: '02:AA:00:00:00:01', dhcpType: 1 }), {});
  assert.strictEqual(gw.state.current, null);
});

t('Gateway: own DHCP request (laptop NIC) is ignored', async () => {
  const gw = newGw();
  gw.ownMacs = () => new Set(['7C:00:00:00:00:01']);
  await gw.onDhcp(dhcp.buildRequest({ mac: '7C:00:00:00:00:01', dhcpType: 1 }), {});
  assert.strictEqual(gw.state.current, null);
  await gw.onDhcp(dhcp.buildRequest({ mac: MAC, dhcpType: 1 }), {});
  assert.strictEqual(gw.state.current.mac, MAC);
  assert.ok(!gw.onNetwork());
});

t('Gateway: language is a server setting (default en, only en/nl, log entry in the language of the moment)', async () => {
  const gw = newGw();
  assert.strictEqual(gw.state.settings.lang, 'en');
  await assert.rejects(gw.saveSettings({ lang: 'de' }), /Invalid language/);
  assert.strictEqual(gw.state.settings.lang, 'en');
  const n = gw.state.log.length;
  await gw.saveSettings({ lang: 'nl' });
  assert.strictEqual(gw.state.settings.lang, 'nl');
  assert.strictEqual(gw.state.log.length, n, 'only language changed: no log entry');
  await gw.saveSettings({ mask: '255.0.0.0' });
  assert.strictEqual(gw.state.log[0].text, 'Instellingen bewaard');
  await assert.rejects(gw.assign({ ip: '127.0.0.50', mask: '255.0.0.0' }), /Nog geen request/);
  await gw.saveSettings({ lang: 'en' });
  assert.strictEqual(gw.state.log[0].text, 'Instellingen bewaard', 'old entries not retranslated');
  await gw.saveSettings({ mask: '255.0.0.0' });
  assert.strictEqual(gw.state.log[0].text, 'Settings saved');
  await assert.rejects(gw.assign({ ip: '127.0.0.50', mask: '255.0.0.0' }), /No request received/);
  const gw2 = new Gateway({ platform: 'laptop', eth: 'test', http: { host: '127.0.0.1', port: 0 }, version: 'test', defaults: { lang: 'nl' } }, stubNif());
  assert.strictEqual(gw2.state.settings.lang, 'nl', 'config.defaults.lang');
  const gw3 = new Gateway({ platform: 'laptop', eth: 'test', http: { host: '127.0.0.1', port: 0 }, version: 'test', defaults: { lang: 'xx' } }, stubNif());
  assert.strictEqual(gw3.state.settings.lang, 'en', 'invalid language → en');
});

t('Gateway (nl): CIP error, validation and log entries in Dutch', async () => {
  const dev = createDevice({ port: 44819, ip: '127.0.0.2', readOnlyCfg: true });
  await dev.start();
  try {
    const gw = newGw();
    gw.state.settings.lang = 'nl';
    gw.newCurrent(null, null);
    await gw.identify('127.0.0.2', true);
    await assert.rejects(gw.disableBootp(), /Attribuut niet instelbaar/);
    assert.ok(gw.state.log.some((l) => /Herkend: /.test(l.text)));
    assert.ok(gw.state.log.some((l) => /Gebruik de webpagina/.test(l.text)));
    await assert.rejects(gw.setIp({ ip: '127.0.0.1x', mask: '255.0.0.0' }), /IP-adres is ongeldig/);
  } finally { dev.stop(); }
});

module.exports = async function run() {
  let ok = 0, fail = 0;
  for (const x of tests) {
    try { await x.fn(); ok++; } catch (e) { fail++; console.log('FAIL  ' + x.name + '\n      ' + (e.stack || e.message).split('\n').slice(0, 3).join('\n      ')); }
  }
  return { ok, fail };
};
