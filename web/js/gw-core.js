/**
 * Commissioning Gateway — core without DOM (browser and Node).
 * IP/MAC validation, assignment check, CIP Configuration Control (TCP/IP Object 0xF5, attr 3) as text.
 * Also used by the Node service in phase 2 (same rules on server and client side).
 */
(function (root, factory) {
  'use strict';
  const api = factory(typeof module === 'object' && module.exports ? require('./i18n.js') : root.GwI18n);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GwCore = api;
})(typeof self !== 'undefined' ? self : this, function (I18n) {
  'use strict';

  /** @param {string} s @returns {number|null} IPv4 as unsigned 32-bit int, or null */
  function ipToInt(s) {
    if (typeof s !== 'string') return null;
    const m = s.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const p = m.slice(1).map(Number);
    if (p.some((n) => n > 255)) return null;
    if (m.slice(1).some((t) => t.length > 1 && t[0] === '0')) return null; // no leading zeros (octal ambiguity)
    return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
  }

  /** @param {number} n @returns {string} */
  function intToIp(n) {
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }

  /** @param {string} s @returns {boolean} contiguous mask, /1…/30 (no /31, /32 or 0.0.0.0) */
  function isValidMask(s) {
    const n = ipToInt(s);
    if (n === null || n === 0) return false;
    const inv = (~n) >>> 0;
    if ((inv & (inv + 1)) !== 0) return false; // ones must be contiguous on the left
    return prefixLen(s) <= 30;
  }

  /** @param {string} mask @returns {number} */
  function prefixLen(mask) {
    let n = ipToInt(mask) || 0, c = 0;
    while (n & 0x80000000) { c++; n = (n << 1) >>> 0; }
    return c;
  }

  /** @param {string} mac @returns {string|null} normalised AA:BB:CC:DD:EE:FF */
  function normMac(mac) {
    if (typeof mac !== 'string') return null;
    const hex = mac.replace(/[^0-9a-fA-F]/g, '');
    if (hex.length !== 12 || /[^0-9a-fA-F:\-. ]/.test(mac)) return null;
    return hex.toUpperCase().match(/../g).join(':');
  }

  /** Locally administered bit (2nd bit of the first octet): typical for synthetic/demo MACs. */
  function isLocalMac(mac) {
    const m = normMac(mac);
    return !!m && (parseInt(m.slice(0, 2), 16) & 0x02) !== 0;
  }

  /**
   * Check of a planned assignment.
   * @param {{ip:string, mask:string, gw?:string}} a
   * @param {{selfIp?:string, used?:Array<{ip:string, mac?:string, label?:string}>, mac?:string, pool?:{start:string,end:string}, lang?:string}} ctx
   * @returns {{errors:string[], warnings:string[], errorKeys:string[]}} errorKeys = keys (val.*) parallel to errors
   */
  function checkAssignment(a, ctx) {
    const errors = [], warnings = [], errorKeys = [];
    ctx = ctx || {};
    const L = ctx.lang || 'en';
    const err = (key, vars) => { errors.push(I18n.t(L, key, vars)); errorKeys.push(key); };
    const ip = ipToInt(a.ip);
    const maskOk = isValidMask(a.mask);
    if (ip === null) err('val.ipInvalid');
    if (!maskOk) err('val.maskInvalid');
    if (ip !== null && maskOk) {
      const mask = ipToInt(a.mask);
      const net = (ip & mask) >>> 0;
      const bc = (net | (~mask >>> 0)) >>> 0;
      const first = ip >>> 24;
      if (first === 0 || (first === 127 && !ctx.allowLoopback) || first >= 224) err('val.ipReserved');
      if (ip === net) err('val.ipNetwork');
      if (ip === bc) err('val.ipBroadcast');
      if (a.gw) {
        const gw = ipToInt(a.gw);
        if (gw === null) err('val.gwInvalid');
        else if (gw !== 0) {
          if (((gw & mask) >>> 0) !== net) err('val.gwSubnet');
          if (gw === ip) err('val.gwEqualsIp');
        }
      }
      if (ctx.selfIp) {
        const self = ipToInt(ctx.selfIp);
        if (self === ip) err('val.ipSelf');
      }
      if (ctx.pool) {
        const s = ipToInt(ctx.pool.start), e = ipToInt(ctx.pool.end);
        if (s !== null && e !== null && (ip < s || ip > e)) warnings.push(I18n.t(L, 'val.ipOutsidePool', { start: ctx.pool.start, end: ctx.pool.end }));
      }
    }
    const mac = ctx.mac ? normMac(ctx.mac) : null;
    (ctx.used || []).forEach((u) => {
      if (u.ip === a.ip && (!mac || normMac(u.mac || '') !== mac)) {
        err('val.ipDuplicate', { who: u.label || u.mac || I18n.t(L, 'val.otherDevice') });
      }
    });
    return { errors, warnings, errorKeys };
  }

  /**
   * Helper address for eth0 in the device subnet (1:1 connection): highest usable host,
   * skipping the device IP and the gateway.
   * @param {string} ip @param {string} mask @param {string} [gw] @returns {string|null}
   */
  function helperIp(ip, mask, gw) {
    const n = ipToInt(ip);
    if (n === null || !isValidMask(mask)) return null;
    const m = ipToInt(mask), net = (n & m) >>> 0, bc = (net | (~m >>> 0)) >>> 0;
    const avoid = new Set([n, gw ? ipToInt(gw) : -1]);
    for (let h = bc - 1; h > net; h--) if (!avoid.has(h)) return intToIp(h);
    return null;
  }

  /**
   * Next free address in the range.
   * @param {{start:string,end:string}} pool @param {string[]} used @returns {string|null}
   */
  function nextFreeIp(pool, used) {
    const s = ipToInt(pool.start), e = ipToInt(pool.end);
    if (s === null || e === null || s > e) return null;
    const taken = new Set(used.map(ipToInt));
    for (let n = s; n <= e; n++) if (!taken.has(n)) return intToIp(n);
    return null;
  }

  /**
   * CIP TCP/IP Interface Object (0xF5) attribute 3 Configuration Control (DWORD, CIP Vol 2):
   * bits 0-3 Configuration Method: 0 = static, 1 = BOOTP, 2 = DHCP. Bit 4 = DNS Enable.
   * @param {number} v @param {string} [lang] @returns {{method:'static'|'bootp'|'dhcp'|'unknown', text:string, dns:boolean}}
   */
  function configControl(v, lang) {
    const m = v & 0x0F;
    const map = { 0: ['static', I18n.t(lang || 'en', 'cc.static')], 1: ['bootp', 'BOOTP'], 2: ['dhcp', 'DHCP'] };
    const r = map[m] || ['unknown', I18n.t(lang || 'en', 'cc.unknown', { m })];
    return { method: r[0], text: r[1], dns: (v & 0x10) !== 0 };
  }

  /** New value for attr 3 to disable BOOTP/DHCP: method → 0, other bits preserved. */
  function configControlStatic(v) {
    return (v & ~0x0F) >>> 0;
  }

  /** @param {Array<Object>} rows @param {string[]} cols @returns {string} CSV with ; (Excel NL/BE) */
  function toCsv(rows, cols) {
    const esc = (x) => {
      const s = x === undefined || x === null ? '' : String(x);
      return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [cols.join(';')].concat(rows.map((r) => cols.map((c) => esc(r[c])).join(';'))).join('\r\n');
  }

  return { ipToInt, intToIp, isValidMask, prefixLen, normMac, isLocalMac, checkAssignment, helperIp, nextFreeIp, configControl, configControlStatic, toCsv };
});
