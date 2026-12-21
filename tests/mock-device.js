'use strict';
/**
 * Simulated EtherNet/IP device (synthetic): ListIdentity (UDP) + Get/Set_Attribute_Single on 0xF5/1/3, 0xF5/1/5, 0xF6/1/3 (TCP).
 * Used by tests/service-tests.js; can also be started standalone to try the service without a real device:
 *   node tests/mock-device.js [ip] [--port n]   (default 127.0.0.2:44819; 44818 is often in use by FactoryTalk Linx on the laptop)
 */
const net = require('net');
const dgram = require('dgram');
const cip = require('../service/lib/cip');

/**
 * @param {{ip?:string, port?:number, identity?:Object, cfg?:number, ifc?:Object, mac?:string, noTcpip?:boolean, readOnlyCfg?:boolean}} o
 */
function createDevice(o) {
  o = o || {};
  const ip = o.ip || '127.0.0.2';
  const port = o.port || cip.PORT;
  const dev = {
    ip,
    identity: Object.assign({ ip, vendorId: 1182, deviceType: 0x2B, productCode: 0x1234, revision: '1.3', serial: '0x5E0000B7', productName: 'Promass 500 (mock)', state: 3 }, o.identity || {}),
    cfg: o.cfg === undefined ? 0x02 : o.cfg,
    ifc: o.ifc || { ip, mask: '255.255.255.0', gw: '0.0.0.0', dns1: '0.0.0.0', dns2: '0.0.0.0', domain: '' },
    mac: o.mac || '02:1A:00:00:00:0B',
    writes: []
  };

  function handleMr(mr) {
    const svc = mr[0], words = mr[1], p = mr.subarray(2, 2 + words * 2), data = mr.subarray(2 + words * 2);
    const cls = p[1], inst = p[3], attr = p.length >= 6 ? p[5] : undefined;
    const reply = (status, d) => Buffer.concat([Buffer.from([svc | 0x80, 0, status, 0]), d || Buffer.alloc(0)]);
    if (cls === cip.CLASS.TCPIP && o.noTcpip) return reply(0x05);
    if (inst !== 1) return reply(0x05);
    const key = cls.toString(16) + '/' + attr;
    if (svc === cip.SVC.GET_ATTRIBUTE_SINGLE) {
      if (key === 'f5/3') { const b = Buffer.alloc(4); b.writeUInt32LE(dev.cfg >>> 0, 0); return reply(0, b); }
      if (key === 'f5/5') return reply(0, cip.encodeInterfaceConfig(dev.ifc));
      if (key === 'f6/3') return reply(0, Buffer.from(dev.mac.replace(/:/g, ''), 'hex'));
      return reply(0x14);
    }
    if (svc === cip.SVC.SET_ATTRIBUTE_SINGLE) {
      if (key === 'f5/3') {
        if (o.readOnlyCfg) return reply(0x0E);
        if (data.length < 4) return reply(0x13);
        dev.cfg = data.readUInt32LE(0); dev.writes.push({ attr: 3, value: dev.cfg }); return reply(0);
      }
      if (key === 'f5/5') {
        if ((dev.cfg & 0x0F) !== 0) return reply(0x0C); // method must be static first
        try { dev.ifc = cip.decodeInterfaceConfig(data); } catch (e) { return reply(0x13); }
        dev.writes.push({ attr: 5, value: dev.ifc }); return reply(0);
      }
      return reply(0x0E);
    }
    return reply(0x08);
  }

  const tcp = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      let e;
      while ((e = cip.parseEncap(buf))) {
        buf = buf.subarray(24 + e.length);
        if (e.command === cip.CMD.REGISTER_SESSION) s.write(cip.encap(cip.CMD.REGISTER_SESSION, 0x00001234, Buffer.from([1, 0, 0, 0])));
        else if (e.command === cip.CMD.SEND_RR_DATA) {
          const cnt = e.data.readUInt16LE(6);
          let off = 8, mr = null;
          for (let i = 0; i < cnt; i++) { const t = e.data.readUInt16LE(off), l = e.data.readUInt16LE(off + 2); if (t === 0x00B2) mr = e.data.subarray(off + 4, off + 4 + l); off += 4 + l; }
          const r = handleMr(mr);
          const h = Buffer.alloc(16);
          h.writeUInt16LE(2, 6); h.writeUInt16LE(0, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(0x00B2, 12); h.writeUInt16LE(r.length, 14);
          s.write(cip.encap(cip.CMD.SEND_RR_DATA, e.session, Buffer.concat([h, r])));
        } else if (e.command === cip.CMD.UNREGISTER_SESSION) s.end();
      }
    });
  });
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('message', (m, r) => {
    const e = cip.parseEncap(m);
    if (e && e.command === cip.CMD.LIST_IDENTITY) udp.send(cip.buildListIdentityReply(Object.assign({}, dev.identity, { ip: dev.ifc.ip === ip ? ip : dev.identity.ip })), r.port, r.address);
  });

  dev.start = () => Promise.all([
    new Promise((res, rej) => { tcp.once('error', rej); tcp.listen(port, ip, res); }),
    new Promise((res, rej) => { udp.once('error', rej); udp.bind(port, ip, res); })
  ]);
  dev.stop = () => { tcp.close(); try { udp.close(); } catch (e) { /* */ } };
  return dev;
}

module.exports = { createDevice };

if (require.main === module) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const port = Number(arg('--port') || 44819);
  const mac = arg('--mac') ? arg('--mac').toUpperCase().replace(/-/g, ':') : undefined; // e.g. MAC of the laptop NIC (Get-NetAdapter)
  const d = createDevice({ ip: process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '127.0.0.2', port, mac });
  d.start().then(() => console.log('Mock device "' + d.identity.productName + '" at ' + d.ip + ':' + port + ', MAC ' + d.mac + ' (DHCP on, attr 3 = 0x02). Ctrl+C to stop.'))
    .catch((e) => { console.error('Start failed: ' + e.message); process.exit(1); });
}
