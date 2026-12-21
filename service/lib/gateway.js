'use strict';
/**
 * Gateway logic (phase 2): one device on the cable on eth, BOOTP/DHCP with fixed binding, CIP identification,
 * BOOTP/DHCP off (0xF5 attr 3), IP change (attr 5), helper address, pass-through port. Same state and methods as web/js/mock-api.js.
 */
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const C = require('../../web/js/gw-core.js');
const I18n = require('../../web/js/i18n.js');
const dhcp = require('./dhcp');
const cip = require('./cip');
const proxy = require('./proxy');

/** Vendors (ODVA vendor ID). Extend during testing, with source. */
const VENDORS = { 1: 'Rockwell Automation/Allen-Bradley', 1182: 'Endress+Hauser' /* 0x049E, BA01749D p.235 */ };
const DEVICE_TYPES = { 0x00: 'Generic Device', 0x02: 'AC Drive', 0x07: 'General Purpose Discrete I/O', 0x0C: 'Communications Adapter', 0x0E: 'Programmable Logic Controller', 0x2B: 'Generic Device (keyable)', 0x7B: 'Safety Discrete I/O' };

class Gateway extends EventEmitter {
  /** @param {Object} cfg @param {ReturnType<import('./netif').create>} nif */
  constructor(cfg, nif) {
    super();
    this.cfg = cfg;
    this.nif = nif;
    this.state = {
      system: {
        platform: cfg.platform, helperMode: nif.canHelper ? 'auto' : 'manual',
        eth0: { name: cfg.eth, link: false, speed: '', helper: null, addresses: [] },
        wlan0: { ip: cfg.http.host, ssid: cfg.ssid || '', security: cfg.wifiSecurity || '', clients: 0 },
        ipForward: false, webOnlyWlan0: cfg.platform === 'pi', overlayFs: false, version: cfg.version,
        otherServer: null, macsSeen: 0, proxy: null, dhcpPort: null,
        mode: cfg.devMode ? 'home' : 'ap',
        cipPort: cfg.cipPort || cip.PORT
      },
      settings: Object.assign({ mask: '255.255.255.0', gw: '', poolStart: '192.168.1.10', poolEnd: '192.168.1.99', autoReply: false, proxyMinutes: 15, lang: 'en' }, cfg.defaults || {}),
      current: null, history: [], reservations: [], log: []
    };
    this.fixLang();
    this.macs = new Set();
    this.lastReq = null;
    this.proxyHandle = null;
    this.proxyTimer = null;
    this.helpers = [];
    this.poller = null;
    /** Phone time + monotonic clock at the moment of syncing; null = not yet synced since this start. */
    this.clockBase = null;
    /** Clock not yet synced since this start: entries get `nosync` + `boot` + `mono` and are corrected in setClock. */
    this.clockSynced = false;
    this.boot = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.load();
  }

  /* ---------- language ---------- */
  /** User language (server setting settings.lang); an invalid value (config, state.json) becomes 'en'. */
  fixLang() { if (I18n.LANGS.indexOf(this.state.settings.lang) < 0) this.state.settings.lang = 'en'; }
  /** Translation in the current language. A log entry is stored in the language at the time of logging. */
  T(key, vars) { return I18n.t(this.state.settings.lang, key, vars); }
  /** Error with a message in the current language (for API responses). */
  err(key, vars) { return new Error(this.T(key, vars)); }
  /** Message of a caught error in the current language (errors from cip/dhcp/netif/proxy carry a key). */
  errText(e) { return I18n.errText(this.state.settings.lang, e); }
  hhmm(ts) { return I18n.time(this.state.settings.lang, ts, false); }

  /* ---------- helpers ---------- */
  /** Monotonic clock (ms): does not jump when the system clock is changed (NTP in home mode). */
  mono() { return performance.now(); }
  /** After syncing: phone time + elapsed monotonic time, immune to system clock jumps. */
  now() { return this.clockBase ? this.clockBase.wall + (this.mono() - this.clockBase.mono) : Date.now(); }
  /** Timestamp for a new log or history entry; without a synced clock it is marked for correction. */
  stamp() { return this.clockSynced ? { ts: this.now() } : { ts: this.now(), nosync: true, boot: this.boot, mono: this.mono() }; }
  /**
   * Sync the clock with the phone (the Pi has no RTC; without internet it starts at the last shutdown time,
   * with internet the system clock jumps later via NTP). Entries from this start made before the first sync
   * get their time recalculated from the monotonic clock. Entries from a previous start without sync stay `nosync`.
   */
  async setClock(ms) {
    const wall = Number(ms);
    if (!Number.isFinite(wall)) throw this.err('err.timeInvalid');
    const first = !this.clockSynced;
    const delta = wall - this.now();
    if (!first && Math.abs(delta) <= 60000) return;
    const m = this.mono();
    let n = 0;
    if (first) {
      for (const e of this.state.log.concat(this.state.history)) {
        if (!(e.nosync && e.boot === this.boot)) continue;
        e.ts = typeof e.mono === 'number' ? Math.round(wall - (m - e.mono)) : e.ts + delta;
        delete e.nosync; delete e.boot; delete e.mono; n++;
      }
    }
    this.clockBase = { wall, mono: m };
    this.clockSynced = true;
    if (first && Math.abs(delta) <= 60000 && !n) return;
    this.log('sys', this.T('log.clockSync', { s: Math.round(delta / 1000), extra: n ? this.T('log.clockAdjusted', { n }) : '' }), { mac: null, ip: null, label: null });
  }
  emitChange() {
    if (this._t) return;
    this._t = setTimeout(() => { this._t = null; this.emit('change', this.state); this.save(); }, 30);
  }
  log(type, text, extra) {
    const c = this.state.current;
    this.state.log.unshift(Object.assign(this.stamp(), { type, text, ok: true, mac: c && c.mac, ip: c && c.ip, label: c && c.label }, extra || {}));
    if (this.state.log.length > 1000) this.state.log.length = 1000;
    console.log(new Date().toISOString(), type, text);
    this.emitChange();
  }
  /** Development mode (Pi on the home wifi, network with internet): eth0 stays fully closed. IT/OT boundary, cannot be disabled. */
  devBlock() {
    if (this.cfg.devMode) throw this.err('err.devMode');
  }
  onNetwork() { return !!this.state.system.otherServer || this.state.system.macsSeen > 1; }
  usedList() { return this.state.history.filter((h) => h.ip).map((h) => ({ ip: h.ip, mac: h.mac, label: h.label || h.product || h.mac })); }
  ownMacs() {
    const s = new Set();
    Object.values(require('os').networkInterfaces()).forEach((l) => (l || []).forEach((a) => { if (a.mac && a.mac !== '00:00:00:00:00:00') s.add(a.mac.toUpperCase()); }));
    return s;
  }
  ourIps() {
    const all = [];
    Object.values(require('os').networkInterfaces()).forEach((l) => (l || []).forEach((a) => { if (a.family === 'IPv4' || a.family === 4) all.push(a.address); }));
    return new Set(all.concat(this.nif.addresses().map((a) => a.ip), this.helpers.map((h) => h.ip)));
  }

  load() {
    if (!this.cfg.dataDir) return;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, 'state.json'), 'utf8'));
      Object.assign(this.state.settings, d.settings || {});
      this.fixLang();
      this.state.reservations = d.reservations || [];
      // state values were Dutch before v1 (wacht/toegewezen/bevestigd/klaar): map them on load
      const OLD_STATE = { wacht: 'waiting', toegewezen: 'assigned', bevestigd: 'confirmed', klaar: 'done' };
      this.state.history = (d.history || []).map((h) => (h && OLD_STATE[h.state] ? Object.assign({}, h, { state: OLD_STATE[h.state] }) : h));
      this.state.log = d.log || [];
    } catch (e) { /* first start or read-only */ }
  }
  save() {
    if (!this.cfg.dataDir) return;
    const s = this.state;
    try {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      fs.writeFileSync(path.join(this.cfg.dataDir, 'state.json'), JSON.stringify({ settings: s.settings, reservations: s.reservations, history: s.history, log: s.log.slice(0, 300) }));
    } catch (e) { /* read-only overlay: RAM only */ }
  }

  /* ---------- helper address ---------- */
  async setHelper(ip, mask, gw) {
    const h = ip ? C.helperIp(ip, mask, gw) : null;
    const old = this.state.system.eth0.helper;
    if (old && h === old.ip && old.mask === mask) return;
    if (!this.nif.canHelper) {
      this.state.system.eth0.helper = null;
      if (h) {
        const m = C.ipToInt(mask), net = (C.ipToInt(ip) & m) >>> 0;
        const mine = this.nif.addresses().some((a) => a.ip !== ip && ((C.ipToInt(a.ip) & m) >>> 0) === net);
        if (!mine) this.log('warn', this.T('log.laptopHelper', { eth: this.cfg.eth, ip, prefix: C.prefixLen(mask), h }), { ok: false });
      }
      return;
    }
    if (old) { await this.nif.delAddr(old.ip, C.prefixLen(old.mask)); this.helpers = this.helpers.filter((x) => x.ip !== old.ip); this.log('sys', this.T('log.helperRemoved', { ip: old.ip })); }
    this.state.system.eth0.helper = null;
    if (h) {
      try {
        await this.nif.addAddr(h, C.prefixLen(mask));
        this.state.system.eth0.helper = { ip: h, mask };
        this.helpers.push({ ip: h, mask });
        this.log('sys', this.T('log.helperAdded', { ip: h, prefix: C.prefixLen(mask) }));
      } catch (e) { this.log('warn', this.T('log.helperFail', { err: this.errText(e) }), { ok: false }); }
    }
  }
  serverIp() {
    const h = this.state.system.eth0.helper;
    if (h) return h.ip;
    const c = this.state.current, a = this.nif.addresses();
    if (c && c.ip && c.mask) {
      const m = C.ipToInt(c.mask), net = (C.ipToInt(c.ip) & m) >>> 0;
      const same = a.find((x) => ((C.ipToInt(x.ip) & m) >>> 0) === net);
      if (same) return same.ip;
    }
    return a.length ? a[0].ip : '0.0.0.0';
  }

  sessOpt() { return { port: this.cfg.cipPort, localAddress: this.cfg.platform === 'pi' ? (this.state.system.eth0.helper || {}).ip : undefined }; }

  /* ---------- start / link ---------- */
  async start() {
    this.state.system.ipForward = this.nif.ipForward() === true;
    this.state.system.overlayFs = this.nif.overlayFs() === true;
    if (this.state.system.ipForward) this.log('warn', this.T('log.ipForward'), { ok: false });
    if (this.cfg.platform === 'pi' && this.state.system.cipPort !== cip.PORT) {
      this.log('warn', this.T('log.testCip', { port: this.state.system.cipPort, std: cip.PORT }), { ok: false, mac: null, ip: null, label: null });
    }
    if (this.cfg.devMode) {
      this.log('warn', this.T('log.devMode', { host: this.cfg.http.host }), { ok: false, mac: null, ip: null, label: null });
      return;
    }
    if (this.cfg.platform === 'pi') {
      try { await this.nif.linkUp(); await this.nif.routeBroadcast(); } catch (e) { this.log('warn', this.errText(e), { ok: false }); }
    }
    await this.openDhcp();
    setInterval(() => this.checkLink(), 1000);
    this.checkLink();
    this.log('sys', this.T('log.started', { platform: this.cfg.platform, eth: this.cfg.eth }), { mac: null, ip: null, label: null });
  }

  async checkLink() {
    const s = this.state.system;
    const up = this.nif.carrier();
    s.eth0.addresses = this.nif.addresses().map((a) => a.ip + '/' + C.prefixLen(a.mask));
    if (this.cfg.platform === 'pi') {
      const n = this.nif.neighbours().map((x) => x.mac);
      n.forEach((m) => this.macs.add(m));
      if (this.macs.size !== s.macsSeen) { s.macsSeen = this.macs.size; this.emitChange(); }
      try { s.wlan0.clients = (await this.nif.wifiClients()).size; } catch (e) { /* */ }
    }
    if (up === s.eth0.link) return;
    s.eth0.link = up;
    if (up) {
      this.log('sys', this.T('log.linkUp'), { mac: null, ip: null, label: null });
      if (this.cfg.platform === 'pi' && this.cfg.baseAddr) {
        const [ip, pre] = this.cfg.baseAddr.split('/');
        try { await this.nif.addAddr(ip, Number(pre)); } catch (e) { this.log('warn', this.T('log.baseAddr', { err: this.errText(e) }), { ok: false }); }
      }
      if (this.cfg.platform === 'laptop' && this.dhcpBoundTo !== this.bindIp()) await this.openDhcp();
      this.newCurrent(null, null);
    } else {
      this.log('sys', this.T('log.linkDown'), { mac: null, ip: null, label: null });
      await this.finishCurrent('cableOut');
      this.macs.clear(); s.macsSeen = 0; s.otherServer = null;
    }
    this.emitChange();
  }

  /** Known name for a MAC: the reservation first, otherwise the most recent history entry with a name. */
  knownLabel(mac) {
    if (!mac) return '';
    const res = this.state.reservations.find((x) => x.mac === mac && x.label);
    if (res) return res.label;
    const h = this.state.history.find((x) => x.mac === mac && x.label);
    return h ? h.label : '';
  }

  newCurrent(mac, proto) {
    this.state.current = { mac, proto, count: 0, first: this.now(), last: this.now(), state: proto ? 'request' : 'waiting', ip: null, mask: null, gw: null, label: this.knownLabel(mac), dev: null };
    this.lastReq = null;
  }

  archive() {
    const c = this.state.current;
    if (c && (c.ip || c.count || c.dev)) {
      this.state.history.unshift({ mac: c.mac, label: c.label, ip: c.ip, mask: c.mask, gw: c.gw, proto: c.proto, product: c.dev && c.dev.product, vendor: c.dev && c.dev.vendor, serial: c.dev && c.dev.serial, rev: c.dev && c.dev.rev, cfg: c.dev ? c.dev.cfg : null, state: c.state, ...this.stamp() });
    }
  }

  async finishCurrent(reason) {
    this.archive();
    this.stopPoll();
    await this.proxyStop(reason);
    await this.setHelper(null);
    this.state.current = null;
    this.lastReq = null;
  }

  /* ---------- BOOTP/DHCP ---------- */
  bindIp() { const a = this.nif.addresses(); return a.length ? a[0].ip : null; }

  async openDhcp() {
    if (this.sock) { try { this.sock.close(); } catch (e) { /* */ } this.sock = null; }
    const addr = this.cfg.platform === 'pi' ? '0.0.0.0' : this.bindIp();
    if (!addr) { this.state.system.dhcpPort = this.T('sys.dhcpWait', { eth: this.cfg.eth }); return; }
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('message', (m, r) => this.onDhcp(m, r).catch((e) => this.log('warn', this.T('log.dhcpErr', { err: this.errText(e) }), { ok: false })));
    sock.on('error', (e) => { this.state.system.dhcpPort = this.T('sys.dhcpErr', { err: e.message }); this.log('warn', this.T('log.udp67', { err: e.message }), { ok: false }); });
    await new Promise((resolve) => sock.bind({ address: addr, port: 67 }, () => { sock.setBroadcast(true); resolve(); }));
    this.sock = sock; this.dhcpBoundTo = addr;
    this.state.system.dhcpPort = addr + ':67';
    if (this.cfg.platform === 'pi' && this.cfg.detectOtherServers !== false && !this.sock68) {
      // other BOOTP/DHCP servers: their replies go to UDP 68
      const s68 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s68.on('error', () => { /* port in use: detection off */ });
      s68.on('message', (m, r) => {
        if (this.ourIps().has(r.address)) return;
        let p; try { p = dhcp.parse(m); } catch (e) { return; }
        if (p.op !== dhcp.BOOTREPLY) return;
        if (this.nif.lastWifi && this.nif.lastWifi().has(p.chaddr)) return;
        if (!this.state.system.otherServer) {
          this.state.system.otherServer = { ip: r.address, seen: this.now() };
          this.log('warn', this.T('log.otherServer', { ip: r.address }), { ok: false });
          this.proxyStop('networkDetected');
        }
      });
      s68.bind({ address: '0.0.0.0', port: 68 });
      this.sock68 = s68;
    }
  }

  async onDhcp(msg, rinfo) {
    this.devBlock();
    let p;
    try { p = dhcp.parse(msg); } catch (e) { return; }
    if (p.op !== dhcp.BOOTREQUEST) return;
    if (this.ownMacs().has(p.chaddr)) return; // own DHCP client (e.g. laptop NIC on DHCP)
    let wifi = await this.nif.wifiClients();
    if (!wifi.has(p.chaddr) && !this.macs.has(p.chaddr)) wifi = await this.nif.wifiClients(true);
    if (wifi.has(p.chaddr)) return; // phone on the AP: dnsmasq answers
    const s = this.state.system;
    if (!s.eth0.link && this.cfg.platform === 'pi') return;
    this.macs.add(p.chaddr);
    s.macsSeen = this.macs.size;
    let c = this.state.current;
    if (!c || (!c.mac && !c.ip)) { this.newCurrent(p.chaddr, p.dhcp ? 'DHCP' : 'BOOTP'); c = this.state.current; }
    else if (!c.mac) { c.mac = p.chaddr; c.proto = p.dhcp ? 'DHCP' : 'BOOTP'; }
    if (c.mac !== p.chaddr) { this.emitChange(); return; } // second device: onNetwork() blocks
    if (!c.proto) c.proto = p.dhcp ? 'DHCP' : 'BOOTP';
    c.count++; c.last = this.now();
    if (c.state === 'waiting') c.state = 'request';
    this.lastReq = p;
    if (c.count === 1) this.log('bootp', this.T('log.received', { what: dhcp.describe(p), xid: p.xid.toString(16) }));

    if (c.state === 'request') {
      const res = this.state.reservations.find((x) => x.mac === c.mac);
      if (res && this.state.settings.autoReply && !this.onNetwork()) {
        await this.assign({ ip: res.ip, mask: this.state.settings.mask, gw: this.state.settings.gw, label: res.label }, true);
        return;
      }
    }
    await this.answer(p);
    this.emitChange();
  }

  /** Reply to the (last) request if there is a binding. */
  async answer(p) {
    const c = this.state.current;
    if (!c || c.mac !== p.chaddr || this.onNetwork()) return;
    const binding = c.ip && c.state !== 'request' && c.state !== 'waiting' ? { ip: c.ip, mask: c.mask, gw: c.gw } : null;
    const serverIp = this.serverIp();
    const d = dhcp.decide(p, binding, serverIp, this.state.settings.lang);
    if (d.action === 'log') { this.log('warn', d.reason, { ok: false }); return; }
    if (d.action !== 'reply') return;
    const buf = dhcp.buildReply(p, { ip: binding && binding.ip, mask: binding && binding.mask, gw: binding && binding.gw, serverIp, dhcpType: d.type || undefined, message: I18n.t('en', 'cip.nakMessage') }); // to the device: always English
    await new Promise((resolve) => this.sock.send(buf, 68, '255.255.255.255', (e) => { if (e) this.log('warn', this.T('log.sendFail', { err: e.message }), { ok: false }); resolve(); }));
    if (d.type !== dhcp.DHCP.ACK || !c._acked) this.log('bootp', this.T('log.replySent', { name: d.name, bind: binding ? binding.ip + ' / ' + binding.mask + (binding.gw ? ' gw ' + binding.gw : '') : '', server: serverIp }));
    if (d.type === dhcp.DHCP.ACK) c._acked = true;
  }

  async assign(a, auto) {
    this.devBlock();
    const c = this.state.current;
    if (!c || !c.mac) throw this.err('err.noRequest');
    if (this.onNetwork()) throw this.err('err.blocked');
    const chk = C.checkAssignment(a, { lang: this.state.settings.lang, allowLoopback: !!this.cfg.allowLoopback, used: this.usedList(), mac: c.mac, pool: { start: this.state.settings.poolStart, end: this.state.settings.poolEnd } });
    if (this.ourIps().has(a.ip)) chk.errors.push(this.T('val.ipOwn'));
    if (chk.errors.length) throw new Error(chk.errors.join(' '));
    Object.assign(c, { ip: a.ip, mask: a.mask, gw: a.gw || '', label: a.label || c.label, state: 'assigned' });
    c._acked = false;
    this.log('bootp', (auto ? this.T('log.auto') : '') + this.T('log.binding', { mac: c.mac, ip: a.ip, prefix: C.prefixLen(a.mask) }));
    await this.setHelper(a.ip, a.mask, a.gw);
    if (this.lastReq) await this.answer(this.lastReq);
    this.startPoll(a.ip);
    this.emitChange();
  }

  /* ---------- CIP ---------- */
  startPoll(ip) {
    this.stopPoll();
    const until = this.now() + 120000;
    const tick = async () => {
      const c = this.state.current;
      if (!c || c.state !== 'assigned' || c.ip !== ip) return this.stopPoll();
      if (this.now() > until) { this.log('warn', this.T('log.noAnswerPoll', { ip }), { ok: false }); return this.stopPoll(); }
      try { if (await this.identify(ip, true)) this.stopPoll(); } catch (e) { /* next attempt */ }
    };
    this.poller = setInterval(tick, 3000);
    setTimeout(tick, 1500);
  }
  stopPoll() { if (this.poller) clearInterval(this.poller); this.poller = null; }

  retryWindow() { return this.cfg.retryWindowMs || 60000; }
  /** After "search" without a reply: repeat ListIdentity silently until the device replies, the cable is removed or the window expires. */
  startRetry(target) {
    this.stopPoll();
    const c0 = this.state.current, until = this.now() + this.retryWindow();
    let busy = false;
    const tick = async () => {
      if (busy) return;
      if (this.state.current !== c0 || (c0 && c0.dev)) return this.stopPoll();
      if (this.now() > until) {
        this.stopPoll();
        this.log('cip', this.T('log.noAnswerRetry', { target, s: Math.round(this.retryWindow() / 1000) }), { ok: false });
        return undefined;
      }
      busy = true;
      try { if (await this.identify(target, true)) this.stopPoll(); } catch (e) { /* next attempt */ } finally { busy = false; }
      return undefined;
    };
    this.poller = setInterval(tick, this.cfg.retryMs || 3000);
  }

  /**
   * ListIdentity + Get_Attribute_Single 0xF5/1/3 en 0xF6/1/3.
   * @param {string} [hint] known or assigned IP @param {boolean} [quiet] no log entry when there is no reply
   * @returns {Promise<boolean>} found
   */
  async identify(hint, quiet) {
    this.devBlock();
    const c = this.state.current || (this.newCurrent(null, null), this.state.current);
    const target = hint || c.ip;
    if (target && C.ipToInt(target) === null) throw this.err('err.badIp', { ip: target });
    if (target && !c.ip && hint) {
      c.mask = c.mask || this.state.settings.mask;
      await this.setHelper(target, c.mask);
    }
    const targets = ['255.255.255.255'];
    if (target) targets.unshift(target);
    if (!quiet) this.log('cip', this.T('log.listIdentityTo', { targets: targets.join(', ') }));
    const bind = this.cfg.platform === 'laptop' ? this.bindIp() : undefined;
    const ids = await cip.listIdentity({ targets, bindIp: bind, timeoutMs: 1500, port: this.cfg.cipPort });
    const own = this.ourIps();
    const found = ids.filter((x) => !own.has(x.ip));
    if (found.length > 1 && new Set(found.map((x) => x.ip)).size > 1) {
      this.state.system.macsSeen = Math.max(this.state.system.macsSeen, found.length);
      this.log('warn', this.T('log.manyDevices', { n: found.length }), { ok: false });
    }
    const id = found.find((x) => x.ip === target) || (found.length === 1 ? found[0] : null);
    if (!id) {
      if (!quiet && target) {
        // device may still be booting (Promass: >20 s after link up): retry silently
        this.log('cip', this.T('log.noAnswerBoot', { target, s: Math.round(this.retryWindow() / 1000) }), { ok: false });
        this.startRetry(target);
      } else if (!quiet) this.log('cip', this.T('log.noAnswer'), { ok: false });
      this.emitChange();
      return false;
    }
    let cfgVal = null, mac = null, ifc = null;
    try {
      await cip.withSession(id.ip, async (req) => {
        const r3 = await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3);
        if (r3.status === 0 && r3.data.length >= 4) cfgVal = r3.data.readUInt32LE(0);
        else this.log('cip', this.T('log.getFail', { status: cip.statusText(r3.status, this.state.settings.lang) }), { ok: false });
        const r5 = await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 5);
        if (r5.status === 0) { try { ifc = cip.decodeInterfaceConfig(r5.data); } catch (e) { /* */ } }
        const rm = await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.ETHERNET_LINK, 1, 3);
        if (rm.status === 0 && rm.data.length >= 6) mac = cip.decodeMac(rm.data);
      }, this.sessOpt());
    } catch (e) { this.log('warn', this.T('log.cipSession', { ip: id.ip, err: this.errText(e) }), { ok: false }); }
    if (mac && c.mac && mac !== c.mac) {
      this.log('warn', this.T('log.macMismatch', { ip: id.ip, mac, req: c.mac }), { ok: false });
    }
    c.mac = c.mac || mac;
    if (!c.label) c.label = this.knownLabel(c.mac);
    c.ip = id.ip;
    if (ifc && ifc.ip === id.ip) { c.mask = ifc.mask; if (!c.gw && ifc.gw !== '0.0.0.0') c.gw = ifc.gw; }
    c.mask = c.mask || this.state.settings.mask;
    c.dev = {
      vendor: VENDORS[id.vendorId] || 'Vendor ' + id.vendorId, vendorId: id.vendorId,
      product: id.productName, type: DEVICE_TYPES[id.deviceType] || 'Device type 0x' + id.deviceType.toString(16), productCode: id.productCode,
      rev: id.revision, serial: id.serial, cfg: cfgVal, ifc
    };
    c.state = cfgVal !== null && C.configControl(cfgVal).method === 'static' ? 'done' : (cfgVal === null ? 'confirmed' : 'confirmed');
    const L = this.state.settings.lang;
    this.log('cip', this.T('log.identified', {
      product: id.productName, vendor: c.dev.vendor, rev: id.revision, serial: id.serial, ip: id.ip,
      cfg: cfgVal !== null ? this.T('log.identCfg', { hex: cfgVal.toString(16).padStart(8, '0'), text: C.configControl(cfgVal, L).text }) : this.T('log.identNoCfg'),
      attr5: ifc ? this.T('log.identAttr5', { ip: ifc.ip, prefix: C.prefixLen(ifc.mask) }) : ''
    }));
    if (ifc && ifc.ip !== id.ip) this.log('warn', this.T('log.attr5Mismatch', { ifc: ifc.ip, ip: id.ip }), { ok: false });
    this.emitChange();
    return true;
  }

  async disableBootp() {
    this.devBlock();
    const c = this.state.current;
    if (!c || !c.dev || !c.ip) throw this.err('err.notIdentified');
    let before, after;
    await cip.withSession(c.ip, async (req) => {
      const r = cip.ok(await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3), 'Get 0xF5/1/3', this.state.settings.lang);
      before = r.data.readUInt32LE(0);
      const nv = C.configControlStatic(before);
      if (nv !== before) {
        const b = Buffer.alloc(4); b.writeUInt32LE(nv >>> 0, 0);
        cip.ok(await req(cip.SVC.SET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3, b), 'Set 0xF5/1/3', this.state.settings.lang);
      }
      const r2 = cip.ok(await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3), this.T('cip.verify'), this.state.settings.lang);
      after = r2.data.readUInt32LE(0);
    }, this.sessOpt()).catch((e) => {
      this.log('warn', this.T('log.disableFail', { err: this.errText(e) }), { ok: false });
      throw e;
    });
    c.dev.cfg = after;
    const okNow = C.configControl(after).method === 'static';
    c.state = okNow ? 'done' : 'confirmed';
    const hexB = before.toString(16).padStart(8, '0'), hexA = after.toString(16).padStart(8, '0');
    this.log(okNow ? 'cip' : 'warn', okNow ? this.T('log.disableOk', { before: hexB, after: hexA, text: C.configControl(before, this.state.settings.lang).text }) : this.T('log.disableNotTaken', { before: hexB, after: hexA }), { ok: okNow });
    this.emitChange();
  }

  async setIp(a) {
    this.devBlock();
    const c = this.state.current;
    if (!c || !c.dev || !c.ip) throw this.err('err.notIdentified');
    const chk = C.checkAssignment(a, { lang: this.state.settings.lang, allowLoopback: !!this.cfg.allowLoopback, used: this.usedList(), mac: c.mac });
    if (chk.errors.length) throw new Error(chk.errors.join(' '));
    const old = c.ip;
    await cip.withSession(old, async (req) => {
      const r5 = cip.ok(await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 5), 'Get 0xF5/1/5', this.state.settings.lang);
      const cur = cip.decodeInterfaceConfig(r5.data);
      if (cur.ip !== old) throw this.err('err.safetyStop', { cur: cur.ip, old });
      const r3 = cip.ok(await req(cip.SVC.GET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3), 'Get 0xF5/1/3', this.state.settings.lang);
      const v3 = r3.data.readUInt32LE(0);
      if (C.configControl(v3).method !== 'static') {
        const b = Buffer.alloc(4); b.writeUInt32LE(C.configControlStatic(v3) >>> 0, 0);
        cip.ok(await req(cip.SVC.SET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 3, b), 'Set 0xF5/1/3', this.state.settings.lang);
      }
      const payload = cip.encodeInterfaceConfig({ ip: a.ip, mask: a.mask, gw: a.gw || '0.0.0.0', dns1: cur.dns1, dns2: cur.dns2, domain: cur.domain });
      cip.ok(await req(cip.SVC.SET_ATTRIBUTE_SINGLE, cip.CLASS.TCPIP, 1, 5, payload), 'Set 0xF5/1/5', this.state.settings.lang);
    }, this.sessOpt()).catch((e) => {
      this.log('warn', this.T('log.setIpFail', { err: this.errText(e) }), { ok: false });
      throw e;
    });
    await this.proxyStop('ipChanged');
    this.log('cip', this.T('log.setIpOk', { old, ip: a.ip, mask: a.mask, gw: a.gw ? ' gw ' + a.gw : '' }));
    Object.assign(c, { ip: a.ip, mask: a.mask, gw: a.gw || '', label: a.label || c.label, state: 'assigned', dev: c.dev });
    await this.setHelper(a.ip, a.mask, a.gw);
    this.startPoll(a.ip);
    this.emitChange();
  }

  /* ---------- pass-through port ---------- */
  async proxyStart() {
    this.devBlock();
    const c = this.state.current;
    if (!c || !c.ip || !c.dev) throw this.err('err.notIdentified');
    if (this.onNetwork()) throw this.err('err.blocked1to1');
    await this.proxyStop('replaced', true);
    const ports = this.cfg.proxyPorts || [[8080, 80], [8443, 443]];
    this.proxyHandle = await proxy.start({
      listenHost: this.cfg.proxyHost || this.cfg.http.host, target: c.ip, ports,
      localAddress: this.cfg.platform === 'pi' ? (this.state.system.eth0.helper || {}).ip : undefined,
      lang: this.state.settings.lang,
      onLog: (t) => this.log('web', t, { ok: false })
    });
    const min = Math.min(60, Math.max(1, Number(this.state.settings.proxyMinutes) || 15));
    const until = this.now() + min * 60000;
    this.proxyTimer = setTimeout(() => this.proxyStop('timeout'), min * 60000);
    this.state.system.proxy = { target: c.ip, until, ports, host: this.cfg.proxyHost || this.cfg.http.host };
    this.log('web', this.T('log.proxyOn', { ports: ports.map((p) => (this.cfg.proxyHost || this.cfg.http.host) + ':' + p[0] + ' → ' + c.ip + ':' + p[1]).join(', '), time: this.hhmm(until) }));
  }
  /** @param {string} [reason] sleutel 'why.<reason>' (manual, cableOut, nextDevice, serviceStopped, ipChanged, replaced, timeout, networkDetected) */
  async proxyStop(reason, silent) {
    if (!this.proxyHandle) return;
    this.proxyHandle.stop(); this.proxyHandle = null;
    clearTimeout(this.proxyTimer);
    this.state.system.proxy = null;
    if (!silent) this.log('web', this.T('log.proxyOff', { reason: this.T('why.' + (reason || 'manual')) }));
  }

  async next() {
    await this.finishCurrent('nextDevice');
    this.macs.clear(); this.state.system.macsSeen = 0; this.state.system.otherServer = null;
    if (this.state.system.eth0.link) { this.newCurrent(null, null); this.log('sys', this.T('log.nextReady'), { mac: null, ip: null, label: null }); }
    this.emitChange();
  }

  async saveSettings(s) {
    const allowed = ['mask', 'gw', 'poolStart', 'poolEnd', 'autoReply', 'proxyMinutes', 'lang'];
    if (s.lang !== undefined && I18n.LANGS.indexOf(s.lang) < 0) throw this.err('err.badLang');
    allowed.forEach((k) => { if (s[k] !== undefined) this.state.settings[k] = s[k]; });
    // only the language changed: no log entry, but broadcast again so all clients switch
    if (Object.keys(s).every((k) => k === 'lang')) { this.emitChange(); return; }
    this.log('sys', this.T('log.saved'), { mac: null, ip: null, label: null });
  }
  async setReservations(list) {
    if (!Array.isArray(list)) throw this.err('err.listExpected');
    this.state.reservations = list.map((r) => ({ mac: C.normMac(r.mac), ip: String(r.ip), label: String(r.label || '').slice(0, 64) })).filter((r) => r.mac && C.ipToInt(r.ip) !== null);
    this.log('sys', this.T('log.resSaved', { n: this.state.reservations.length }), { mac: null, ip: null, label: null });
  }
  async clearLog() { this.state.log = []; this.emitChange(); }
}

module.exports = { Gateway, VENDORS, DEVICE_TYPES };
