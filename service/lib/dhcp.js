'use strict';
/**
 * BOOTP (RFC 951/1542) and DHCP (RFC 2131/2132): parsing and building packets. Pure, no sockets.
 * The gateway only answers with a fixed binding per MAC (no lease pool).
 */

const { ipToInt, intToIp } = require('../../web/js/gw-core.js');
const I18n = require('../../web/js/i18n.js');

const BOOTREQUEST = 1;
const BOOTREPLY = 2;
const MAGIC = 0x63825363;
const MIN_LEN = 300; // BOOTP minimum (RFC 951: 300 bytes); many embedded clients require this

const DHCP = { DISCOVER: 1, OFFER: 2, REQUEST: 3, DECLINE: 4, ACK: 5, NAK: 6, RELEASE: 7, INFORM: 8 };
const DHCP_NAME = { 1: 'DHCPDISCOVER', 2: 'DHCPOFFER', 3: 'DHCPREQUEST', 4: 'DHCPDECLINE', 5: 'DHCPACK', 6: 'DHCPNAK', 7: 'DHCPRELEASE', 8: 'DHCPINFORM' };

const OPT = { PAD: 0, MASK: 1, ROUTER: 3, HOSTNAME: 12, REQ_IP: 50, LEASE: 51, MSG_TYPE: 53, SERVER_ID: 54, PARAMS: 55, MESSAGE: 56, VENDOR_CLASS: 60, CLIENT_ID: 61, END: 255 };

/**
 * @typedef {Object} BootpPacket
 * @property {number} op @property {number} htype @property {number} hlen @property {number} hops
 * @property {number} xid @property {number} secs @property {number} flags
 * @property {string} ciaddr @property {string} yiaddr @property {string} siaddr @property {string} giaddr
 * @property {string} chaddr MAC as AA:BB:CC:DD:EE:FF
 * @property {string} sname @property {string} file
 * @property {boolean} dhcp true if a DHCP message type (option 53) is present
 * @property {number|null} msgType
 * @property {Object<number, Buffer>} options
 */

function readIp(buf, off) { return intToIp(buf.readUInt32BE(off)); }
function cstr(buf) { const z = buf.indexOf(0); return buf.toString('latin1', 0, z < 0 ? buf.length : z); }

/**
 * @param {Buffer} buf
 * @returns {BootpPacket} throws an Error on an invalid packet
 */
function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 236) throw I18n.err('err.dhcpShort', { n: buf ? buf.length : 0 });
  const hlen = buf[2];
  if (buf[1] !== 1 || hlen !== 6) throw I18n.err('err.dhcpHw', { htype: buf[1], hlen });
  const mac = Array.from(buf.subarray(28, 34)).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  /** @type {Object<number, Buffer>} */
  const options = {};
  let msgType = null;
  if (buf.length >= 240 && buf.readUInt32BE(236) === MAGIC) {
    let i = 240;
    while (i < buf.length) {
      const code = buf[i];
      if (code === OPT.PAD) { i++; continue; }
      if (code === OPT.END) break;
      if (i + 1 >= buf.length) throw I18n.err('err.dhcpOptLen', { code });
      const len = buf[i + 1];
      if (i + 2 + len > buf.length) throw I18n.err('err.dhcpOptOver', { code });
      const val = buf.subarray(i + 2, i + 2 + len);
      options[code] = options[code] ? Buffer.concat([options[code], val]) : Buffer.from(val); // RFC 3396: concatenate
      i += 2 + len;
    }
    if (options[OPT.MSG_TYPE] && options[OPT.MSG_TYPE].length === 1) msgType = options[OPT.MSG_TYPE][0];
  }
  return {
    op: buf[0], htype: buf[1], hlen, hops: buf[3],
    xid: buf.readUInt32BE(4), secs: buf.readUInt16BE(8), flags: buf.readUInt16BE(10),
    ciaddr: readIp(buf, 12), yiaddr: readIp(buf, 16), siaddr: readIp(buf, 20), giaddr: readIp(buf, 24),
    chaddr: mac,
    sname: cstr(buf.subarray(44, 108)), file: cstr(buf.subarray(108, 236)),
    dhcp: msgType !== null, msgType, options
  };
}

/** @param {Buffer|undefined} b @returns {string|null} */
function optIp(b) { return b && b.length >= 4 ? intToIp(b.readUInt32BE(0)) : null; }

/** Readable packet name: DHCPDISCOVER, BOOTREQUEST, … */
function describe(p) {
  if (p.dhcp) return DHCP_NAME[p.msgType] || 'DHCP(' + p.msgType + ')';
  return p.op === BOOTREQUEST ? 'BOOTREQUEST' : 'BOOTREPLY';
}

function putIp(buf, off, ip) {
  const n = ip ? ipToInt(ip) : 0;
  if (n === null) throw I18n.err('err.badIp', { ip });
  buf.writeUInt32BE(n, off);
}
function ipOpt(code, ip) { const b = Buffer.alloc(6); b[0] = code; b[1] = 4; putIp(b, 2, ip); return b; }

/**
 * Builds a BOOTREPLY (BOOTP) or DHCPOFFER/ACK/NAK for a received request.
 * @param {BootpPacket} req
 * @param {{ip?:string, mask?:string, gw?:string, serverIp:string, dhcpType?:number, message?:string}} a
 *   dhcpType: DHCP.OFFER / DHCP.ACK / DHCP.NAK; omit = BOOTP reply
 * @returns {Buffer}
 */
function buildReply(req, a) {
  const head = Buffer.alloc(240);
  head[0] = BOOTREPLY; head[1] = 1; head[2] = 6; head[3] = 0;
  head.writeUInt32BE(req.xid >>> 0, 4);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(req.flags & 0x8000, 10); // copy the broadcast flag from the client
  const nak = a.dhcpType === DHCP.NAK;
  putIp(head, 12, nak ? null : (req.dhcp && req.ciaddr !== '0.0.0.0' ? req.ciaddr : null));
  putIp(head, 16, nak ? null : a.ip);
  putIp(head, 20, nak ? null : a.serverIp);
  putIp(head, 24, req.giaddr !== '0.0.0.0' ? req.giaddr : null);
  const mac = Buffer.from(req.chaddr.replace(/:/g, ''), 'hex');
  mac.copy(head, 28);
  head.writeUInt32BE(MAGIC, 236);

  const opts = [];
  if (a.dhcpType) opts.push(Buffer.from([OPT.MSG_TYPE, 1, a.dhcpType]), ipOpt(OPT.SERVER_ID, a.serverIp));
  if (!nak) {
    if (a.mask) opts.push(ipOpt(OPT.MASK, a.mask));
    if (a.gw && a.gw !== '0.0.0.0') opts.push(ipOpt(OPT.ROUTER, a.gw));
    if (a.dhcpType) { const l = Buffer.from([OPT.LEASE, 4, 0, 0, 0, 0]); l.writeUInt32BE(0xFFFFFFFF, 2); opts.push(l); } // infinite: fixed binding
  } else if (a.message) {
    const m = Buffer.from(a.message.slice(0, 250), 'latin1');
    opts.push(Buffer.concat([Buffer.from([OPT.MESSAGE, m.length]), m]));
  }
  opts.push(Buffer.from([OPT.END]));
  let out = Buffer.concat([head].concat(opts));
  if (out.length < MIN_LEN) out = Buffer.concat([out, Buffer.alloc(MIN_LEN - out.length)]);
  return out;
}

/** Builds a request (for tests and the mock client only). */
function buildRequest(o) {
  const head = Buffer.alloc(240);
  head[0] = BOOTREQUEST; head[1] = 1; head[2] = 6;
  head.writeUInt32BE((o.xid || 0x12345678) >>> 0, 4);
  head.writeUInt16BE(o.flags === undefined ? 0x8000 : o.flags, 10);
  putIp(head, 12, o.ciaddr || null);
  Buffer.from(o.mac.replace(/[:-]/g, ''), 'hex').copy(head, 28);
  head.writeUInt32BE(MAGIC, 236);
  const opts = [];
  if (o.dhcpType) opts.push(Buffer.from([OPT.MSG_TYPE, 1, o.dhcpType]));
  if (o.requestedIp) opts.push(ipOpt(OPT.REQ_IP, o.requestedIp));
  if (o.serverId) opts.push(ipOpt(OPT.SERVER_ID, o.serverId));
  opts.push(Buffer.from([OPT.END]));
  const out = Buffer.concat([head].concat(opts));
  return out.length < MIN_LEN ? Buffer.concat([out, Buffer.alloc(MIN_LEN - out.length)]) : out;
}

/**
 * Server decision on an incoming request, given the binding for this MAC.
 * @param {BootpPacket} req
 * @param {{ip:string, mask:string, gw?:string}|null} binding
 * @param {string} serverIp own address in the device subnet (helper address)
 * @param {string} [lang] language for the reason of action 'log' (which goes into the log)
 * @returns {{action:'reply', type:number|null, name:string}|{action:'ignore'|'wait'|'log', reason:string}}
 */
function decide(req, binding, serverIp, lang) {
  if (req.op !== BOOTREQUEST) return { action: 'ignore', reason: 'not a request' };
  if (!req.dhcp) return binding ? { action: 'reply', type: null, name: 'BOOTREPLY' } : { action: 'wait', reason: 'no IP assigned yet' };
  const t = req.msgType;
  if (t === DHCP.DISCOVER) return binding ? { action: 'reply', type: DHCP.OFFER, name: 'DHCPOFFER' } : { action: 'wait', reason: 'no IP assigned yet' };
  if (t === DHCP.REQUEST) {
    const sid = optIp(req.options[OPT.SERVER_ID]);
    if (sid && sid !== serverIp) return { action: 'ignore', reason: 'request for another server (' + sid + ')' };
    if (!binding) return sid ? { action: 'reply', type: DHCP.NAK, name: 'DHCPNAK' } : { action: 'wait', reason: 'no IP assigned yet' };
    const want = optIp(req.options[OPT.REQ_IP]) || (req.ciaddr !== '0.0.0.0' ? req.ciaddr : null);
    if (want && want !== binding.ip) return { action: 'reply', type: DHCP.NAK, name: 'DHCPNAK' };
    return { action: 'reply', type: DHCP.ACK, name: 'DHCPACK' };
  }
  if (t === DHCP.DECLINE) return { action: 'log', reason: I18n.t(lang, 'log.dhcpDecline', { ip: optIp(req.options[OPT.REQ_IP]) || I18n.t(lang, 'log.dhcpDeclineAddr') }) };
  if (t === DHCP.RELEASE) return { action: 'log', reason: 'DHCPRELEASE' };
  return { action: 'ignore', reason: (DHCP_NAME[t] || 'DHCP ' + t) + ' not supported' };
}

module.exports = { parse, buildReply, buildRequest, decide, describe, optIp, DHCP, OPT, BOOTREQUEST, BOOTREPLY, MAGIC, MIN_LEN };
