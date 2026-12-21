'use strict';
/**
 * EtherNet/IP (CIP Vol 2) encapsulation: ListIdentity (UDP 44818) and unconnected explicit messaging
 * (RegisterSession + SendRRData over TCP 44818) for Get/Set_Attribute_Single.
 * Encode/decode is pure (testable); the client functions at the bottom do the network I/O.
 * All CIP fields are little-endian, except the sockaddr in ListIdentity (big-endian, like sockaddr_in).
 */

const net = require('net');
const dgram = require('dgram');
const { ipToInt, intToIp } = require('../../web/js/gw-core.js');
const I18n = require('../../web/js/i18n.js');

const PORT = 44818;
const CMD = { LIST_IDENTITY: 0x0063, REGISTER_SESSION: 0x0065, UNREGISTER_SESSION: 0x0066, SEND_RR_DATA: 0x006F };
const SVC = { GET_ATTRIBUTE_SINGLE: 0x0E, SET_ATTRIBUTE_SINGLE: 0x10 };
const CLASS = { IDENTITY: 0x01, TCPIP: 0xF5, ETHERNET_LINK: 0xF6 };

/** CIP general status (Vol 1, appendix B) — the most common ones. The texts are in web/js/i18n.js under 'cip.st.<code>'. */
const GENERAL_STATUS = {};
[0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x08, 0x09, 0x0C, 0x0E, 0x0F, 0x10, 0x11, 0x13, 0x14, 0x15, 0x16, 0x1C, 0x20, 0x26].forEach((c) => { GENERAL_STATUS[c] = 'cip.st.' + c; });
/** @param {number} s @param {string} [lang] */
const statusText = (s, lang) => I18n.t(lang || 'en', GENERAL_STATUS[s] || 'cip.stUnknown') + ' (0x' + s.toString(16).padStart(2, '0').toUpperCase() + ')';

/* ---------- encapsulation ---------- */

/**
 * @param {number} command @param {number} session @param {Buffer} [data] @param {Buffer} [context]
 * @returns {Buffer} 24-byte header + data
 */
function encap(command, session, data, context) {
  data = data || Buffer.alloc(0);
  const h = Buffer.alloc(24);
  h.writeUInt16LE(command, 0);
  h.writeUInt16LE(data.length, 2);
  h.writeUInt32LE(session >>> 0, 4);
  h.writeUInt32LE(0, 8); // status
  (context || Buffer.from('CommGw\0\0', 'latin1')).copy(h, 12, 0, 8);
  h.writeUInt32LE(0, 20); // options
  return Buffer.concat([h, data]);
}

/** @param {Buffer} buf @returns {{command:number,length:number,session:number,status:number,data:Buffer}|null} null = incomplete */
function parseEncap(buf) {
  if (buf.length < 24) return null;
  const length = buf.readUInt16LE(2);
  if (buf.length < 24 + length) return null;
  return { command: buf.readUInt16LE(0), length, session: buf.readUInt32LE(4), status: buf.readUInt32LE(8), data: buf.subarray(24, 24 + length) };
}

/** RegisterSession: protocol version 1, options 0. */
const registerSession = () => encap(CMD.REGISTER_SESSION, 0, Buffer.from([1, 0, 0, 0]));

/* ---------- ListIdentity ---------- */

/**
 * @typedef {Object} Identity
 * @property {string} ip @property {number} vendorId @property {number} deviceType @property {number} productCode
 * @property {string} revision "maj.min" @property {number} status @property {string} serial "0x…" @property {string} productName @property {number} state
 */

/** @param {Buffer} data encapsulation data of a ListIdentity reply @returns {Identity[]} */
function parseListIdentity(data) {
  const out = [];
  if (data.length < 2) return out;
  const count = data.readUInt16LE(0);
  let off = 2;
  for (let i = 0; i < count && off + 4 <= data.length; i++) {
    const type = data.readUInt16LE(off), len = data.readUInt16LE(off + 2);
    const item = data.subarray(off + 4, off + 4 + len);
    off += 4 + len;
    if (type !== 0x000C || item.length < 33) continue;
    // item: encap version(2) | sockaddr: family(2,BE) port(2,BE) addr(4,BE) zero(8) | vendor(2) type(2) product(2) rev(2) status(2) serial(4) name(1+n) state(1)
    const nameLen = item[32];
    out.push({
      ip: intToIp(item.readUInt32BE(6)),
      vendorId: item.readUInt16LE(18), deviceType: item.readUInt16LE(20), productCode: item.readUInt16LE(22),
      revision: item[24] + '.' + String(item[25]).padStart(3, '0'),
      status: item.readUInt16LE(26),
      serial: '0x' + item.readUInt32LE(28).toString(16).toUpperCase().padStart(8, '0'),
      productName: item.toString('latin1', 33, 33 + nameLen).replace(/\0+$/, ''),
      state: item.length > 33 + nameLen ? item[33 + nameLen] : 0xFF
    });
  }
  return out;
}

/** Builds a ListIdentity reply (for tests and the mock client only). */
function buildListIdentityReply(id) {
  const name = Buffer.from(id.productName, 'latin1');
  const item = Buffer.alloc(34 + name.length);
  item.writeUInt16LE(1, 0);
  item.writeUInt16BE(2, 2); item.writeUInt16BE(PORT, 4); item.writeUInt32BE(ipToInt(id.ip), 6);
  item.writeUInt16LE(id.vendorId, 18); item.writeUInt16LE(id.deviceType, 20); item.writeUInt16LE(id.productCode, 22);
  const [maj, min] = id.revision.split('.').map(Number);
  item[24] = maj; item[25] = min;
  item.writeUInt16LE(id.status || 0, 26); item.writeUInt32LE(parseInt(id.serial, 16) >>> 0, 28);
  item[32] = name.length; name.copy(item, 33); item[33 + name.length] = id.state === undefined ? 3 : id.state;
  const hdr = Buffer.alloc(6); hdr.writeUInt16LE(1, 0); hdr.writeUInt16LE(0x000C, 2); hdr.writeUInt16LE(item.length, 4);
  return encap(CMD.LIST_IDENTITY, 0, Buffer.concat([hdr, item]));
}

/* ---------- Message Router request via SendRRData ---------- */

/** Logical path class/instance/attribute with 8-bit segments (all values here < 256). */
function path(cls, inst, attr) {
  const p = [0x20, cls, 0x24, inst];
  if (attr !== undefined) p.push(0x30, attr);
  return Buffer.from(p);
}

/** @returns {Buffer} SendRRData data: interface handle 0, timeout, CPF [Null address, Unconnected data(MR-request)] */
function sendRRData(service, cls, inst, attr, payload) {
  const p = path(cls, inst, attr);
  const mr = Buffer.concat([Buffer.from([service, p.length / 2]), p, payload || Buffer.alloc(0)]);
  const d = Buffer.alloc(16);
  d.writeUInt32LE(0, 0);   // interface handle (CIP)
  d.writeUInt16LE(10, 4);  // timeout (s)
  d.writeUInt16LE(2, 6);   // item count
  d.writeUInt16LE(0x0000, 8); d.writeUInt16LE(0, 10);       // Null Address item
  d.writeUInt16LE(0x00B2, 12); d.writeUInt16LE(mr.length, 14); // Unconnected Data item
  return Buffer.concat([d, mr]);
}

/**
 * @param {Buffer} data SendRRData reply data
 * @returns {{service:number, status:number, extStatus:number[], data:Buffer}}
 */
function parseRRReply(data) {
  if (data.length < 8) throw I18n.err('err.cipRRShort');
  const count = data.readUInt16LE(6);
  let off = 8;
  for (let i = 0; i < count; i++) {
    const type = data.readUInt16LE(off), len = data.readUInt16LE(off + 2);
    const item = data.subarray(off + 4, off + 4 + len);
    off += 4 + len;
    if (type === 0x00B2) {
      if (item.length < 4) throw I18n.err('err.cipMRShort');
      const extN = item[3];
      const ext = [];
      for (let k = 0; k < extN; k++) ext.push(item.readUInt16LE(4 + 2 * k));
      return { service: item[0], status: item[2], extStatus: ext, data: item.subarray(4 + 2 * extN) };
    }
  }
  throw I18n.err('err.cipNoItem');
}

/* ---------- TCP/IP Interface Object (0xF5) ---------- */

/**
 * Attribute 5 Interface Configuration: IP, mask, gateway, DNS1, DNS2 (UDINT, little-endian) + domain name (STRING: UINT len + characters, padded to even length).
 * @param {{ip:string, mask:string, gw?:string, dns1?:string, dns2?:string, domain?:string}} c @returns {Buffer}
 */
function encodeInterfaceConfig(c) {
  const dom = Buffer.from(c.domain || '', 'latin1');
  const b = Buffer.alloc(22 + dom.length + (dom.length % 2));
  [c.ip, c.mask, c.gw, c.dns1, c.dns2].forEach((ip, i) => {
    const n = ip ? ipToInt(ip) : 0;
    if (n === null) throw I18n.err('err.badIp', { ip });
    b.writeUInt32LE(n >>> 0, i * 4);
  });
  b.writeUInt16LE(dom.length, 20);
  dom.copy(b, 22);
  return b;
}
/** @param {Buffer} b */
function decodeInterfaceConfig(b) {
  if (b.length < 22) throw I18n.err('err.cipIfcShort', { n: b.length });
  const ip = (i) => intToIp(b.readUInt32LE(i * 4));
  const n = b.readUInt16LE(20);
  return { ip: ip(0), mask: ip(1), gw: ip(2), dns1: ip(3), dns2: ip(4), domain: b.toString('latin1', 22, 22 + n) };
}

/** Ethernet Link Object attr 3 Physical Address (6 bytes) → AA:BB:… */
const decodeMac = (b) => Array.from(b.subarray(0, 6)).map((x) => x.toString(16).padStart(2, '0').toUpperCase()).join(':');

/* ---------- client (network) ---------- */

/**
 * ListIdentity as broadcast/unicast; collects replies until the timeout.
 * @param {{targets:string[], bindIp?:string, timeoutMs?:number, port?:number}} o @returns {Promise<Identity[]>}
 */
function listIdentity(o) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Map();
    sock.on('error', (e) => { try { sock.close(); } catch (x) { /* */ } reject(e); });
    sock.on('message', (msg, rinfo) => {
      const e = parseEncap(msg);
      if (!e || e.command !== CMD.LIST_IDENTITY) return;
      parseListIdentity(e.data).forEach((id) => {
        if (id.ip === '0.0.0.0') id.ip = rinfo.address;
        id.from = rinfo.address;
        found.set(rinfo.address, id);
      });
    });
    sock.bind({ address: o.bindIp || '0.0.0.0', port: 0 }, () => {
      sock.setBroadcast(true);
      const pkt = encap(CMD.LIST_IDENTITY, 0);
      o.targets.forEach((t) => sock.send(pkt, o.port || PORT, t, () => { /* ignore per-target errors (e.g. no route) */ }));
      setTimeout(() => { try { sock.close(); } catch (x) { /* */ } resolve(Array.from(found.values())); }, o.timeoutMs || 1500);
    });
  });
}

/**
 * Opens a session, runs requests, closes the session.
 * @template T
 * @param {string} ip @param {(req:(svc:number,cls:number,inst:number,attr:number|undefined,payload?:Buffer)=>Promise<ReturnType<typeof parseRRReply>>)=>Promise<T>} fn
 * @param {{localAddress?:string, timeoutMs?:number, port?:number}} [opt]
 * @returns {Promise<T>}
 */
function withSession(ip, fn, opt) {
  opt = opt || {};
  return new Promise((resolve, reject) => {
    const port = opt.port || PORT;
    const sock = net.createConnection({ host: ip, port, localAddress: opt.localAddress || undefined });
    let buf = Buffer.alloc(0), session = 0, waiter = null, done = false;
    const finish = (err, val) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { if (session) sock.write(encap(CMD.UNREGISTER_SESSION, session)); } catch (e) { /* */ }
      sock.end(); sock.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(I18n.err('err.cipNoReply', { ip, port })), opt.timeoutMs || 5000);
    sock.on('error', (e) => finish(I18n.err('err.cipTcp', { ip, port, msg: e.message })));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      let e;
      while ((e = parseEncap(buf))) {
        buf = buf.subarray(24 + e.length);
        if (waiter) { const w = waiter; waiter = null; w(e); }
      }
    });
    const next = () => new Promise((r) => { waiter = r; });
    sock.on('connect', async () => {
      try {
        sock.write(registerSession());
        const r = await next();
        if (r.command !== CMD.REGISTER_SESSION || r.status !== 0) throw I18n.err('err.cipRegister', { status: r.status.toString(16) });
        session = r.session;
        const req = async (svc, cls, inst, attr, payload) => {
          sock.write(encap(CMD.SEND_RR_DATA, session, sendRRData(svc, cls, inst, attr, payload)));
          const a = await next();
          if (a.status !== 0) throw I18n.err('err.cipSendRR', { status: a.status.toString(16) });
          return parseRRReply(a.data);
        };
        finish(null, await fn(req));
      } catch (e) { finish(e); }
    });
  });
}

/** Throws an Error with a readable CIP status (in `lang`) if the reply was not successful. */
function ok(r, what, lang) {
  if (r.status !== 0) {
    const err = new Error(what + ': ' + statusText(r.status, lang) + (r.extStatus.length ? ', ext. ' + r.extStatus.map((x) => '0x' + x.toString(16)).join(' ') : ''));
    err.cipStatus = r.status;
    throw err;
  }
  return r;
}

module.exports = {
  PORT, CMD, SVC, CLASS, GENERAL_STATUS, statusText,
  encap, parseEncap, registerSession, parseListIdentity, buildListIdentityReply, path, sendRRData, parseRRReply,
  encodeInterfaceConfig, decodeInterfaceConfig, decodeMac,
  listIdentity, withSession, ok
};
