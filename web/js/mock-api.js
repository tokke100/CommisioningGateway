/**
 * Mock API for phase 1: simulates the Pi service for a 1:1 connection (one device on the cable on eth0).
 * BOOTP/DHCP on UDP 67/68, CIP ListIdentity / Set_Attribute_Single on 44818, helper address on eth0, TCP pass-through port 80/443.
 * Synthetic data only: "locally administered" MACs (02:…), IPs 192.168.50.0/24.
 * Phase 2 replaces this file with api.js (fetch + Server-Sent Events) with the same methods.
 */
(function () {
  'use strict';
  if (window.GwApi) return; // real service active (api.js)
  const C = window.GwCore;
  const I = window.GwI18n;
  const listeners = [];
  const now = () => Date.now();
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  const state = {
    system: {
      eth0: { link: false, speed: '100 Mb/s', helper: null },
      wlan0: { ip: '10.42.0.1', ssid: 'COMGW-DEMO', security: 'WPA2/WPA3', clients: 1 },
      ipForward: false, webOnlyWlan0: true, overlayFs: false, version: '0.2.0-prototype',
      otherServer: null, macsSeen: 0,
      proxy: null
    },
    settings: { mask: '255.255.255.0', gw: '192.168.50.1', poolStart: '192.168.50.10', poolEnd: '192.168.50.99', autoReply: false, proxyMinutes: 15, lang: 'en' },
    current: null,
    history: [],
    reservations: [{ mac: '02:1A:00:00:00:31', ip: '192.168.50.31', label: 'DEMO_FT102' }],
    log: []
  };

  /* Synthetic devices that you "connect" with the simulation buttons. */
  const catalog = [
    { mac: '02:1A:00:00:00:0B', proto: 'DHCP', vendor: 'Endress+Hauser', product: 'Promass 300 (demo)', type: 'Generic Device', rev: '1.03', serial: '0x5E0000B7', web: 'http' },
    { mac: '02:1A:00:00:00:0C', proto: 'BOOTP', vendor: 'Rockwell Automation/Allen-Bradley', vendorId: 1, product: '1734-AENTR/C POINT I/O Adapter', type: 'Communications Adapter', rev: '6.012', serial: '0x40D00D01', web: 'http' },
    { mac: '02:1A:00:00:00:31', proto: 'DHCP', vendor: 'Endress+Hauser', product: 'Promass 300 (demo)', type: 'Generic Device', rev: '1.03', serial: '0x5E0000C3', web: 'https' },
    { mac: '02:1A:00:00:00:0D', proto: 'BOOTP', vendor: 'Rockwell Automation/Allen-Bradley', vendorId: 1, product: '5094-AEN2TR FLEX 5000 Adapter', type: 'Communications Adapter', rev: '2.011', serial: '0x40C0FFEE', web: 'https' }
  ];
  const existing = { mac: '02:1A:00:00:00:22', proto: null, vendor: 'Endress+Hauser', product: 'Promass 300 (demo)', type: 'Generic Device', rev: '1.03', serial: '0x5E0000A1', web: 'http', ip: '192.168.1.212', mask: '255.255.255.0', cfg: 0x00 };
  let catIdx = 0, hidden = null, timers = [];

  function emit() { listeners.forEach((f) => { try { f(state); } catch (e) { console.error(e); } }); }
  function log(type, text, extra) {
    const c = state.current;
    state.log.unshift(Object.assign({ ts: now(), type, text, ok: true, mac: c && c.mac, ip: c && c.ip, label: c && c.label }, extra || {}));
    if (state.log.length > 500) state.log.length = 500;
  }
  const onNetwork = () => !!state.system.otherServer || state.system.macsSeen > 1;
  /** Translation in the language of settings.lang (like the service); stored log entries stay in the language of the moment they were logged. */
  const T = (k, v) => I.t(state.settings.lang, k, v);
  const clock = (t) => I.time(state.settings.lang, t, false);

  function usedList() {
    return state.history.filter((h) => h.ip).map((h) => ({ ip: h.ip, mac: h.mac, label: h.label || h.product || h.mac }));
  }

  function setHelper(ip, mask, gw) {
    const h = C.helperIp(ip, mask, gw);
    const old = state.system.eth0.helper;
    if (old && old.ip === h) return;
    if (old) log('sys', T('log.helperRemoved', { ip: old.ip }));
    state.system.eth0.helper = h ? { ip: h, mask } : null;
    if (h) log('sys', T('log.helperAdded', { ip: h, prefix: C.prefixLen(mask) }));
  }

  function request() {
    const c = state.current;
    if (!c || !hidden || hidden.ip || !state.system.eth0.link) return;
    c.count++; c.last = now();
    if (c.count === 1) log('bootp', T('mock.discoverRecv', { what: c.proto === 'DHCP' ? 'DHCPDISCOVER' : 'BOOTREQUEST' }));
    const res = state.reservations.find((x) => x.mac === c.mac);
    if (res && state.settings.autoReply && c.state === 'request' && !onNetwork()) {
      doAssign({ ip: res.ip, mask: state.settings.mask, gw: state.settings.gw, label: res.label }, true);
    }
    emit();
  }

  function doAssign(a, auto) {
    const c = state.current;
    if (!c) throw new Error(T('mock.noDevice'));
    if (onNetwork()) throw new Error(T('err.blocked'));
    const chk = C.checkAssignment(a, { lang: state.settings.lang, used: usedList(), mac: c.mac, pool: { start: state.settings.poolStart, end: state.settings.poolEnd } });
    if (chk.errors.length) throw new Error(chk.errors.join(' '));
    Object.assign(c, { ip: a.ip, mask: a.mask, gw: a.gw, label: a.label || c.label, state: 'assigned' });
    log('bootp', T('mock.reply', { auto: auto ? T('log.auto') : '', kind: c.proto === 'DHCP' ? T('mock.offerAck') : T('mock.bootreply'), ip: a.ip, mask: a.mask, gw: a.gw ? ' gw ' + a.gw : '' }));
    setHelper(a.ip, a.mask, a.gw);
    timers.push(setTimeout(() => {
      if (state.current !== c || c.state !== 'assigned' || !hidden) return;
      hidden.ip = a.ip; hidden.mask = a.mask; hidden.cfg = c.proto === 'DHCP' ? 0x02 : 0x01;
      identifyNow();
      log('cip', T('mock.devAnswers', { ip: a.ip, product: hidden.product }));
      emit();
    }, 1600));
  }

  function identifyNow() {
    const c = state.current;
    c.dev = { vendor: hidden.vendor, vendorId: hidden.vendorId, product: hidden.product, type: hidden.type, rev: hidden.rev, serial: hidden.serial, cfg: hidden.cfg, web: hidden.web };
    c.ip = hidden.ip; c.mask = c.mask || hidden.mask;
    c.state = C.configControl(hidden.cfg).method === 'static' ? 'done' : 'confirmed';
  }

  function stopProxy(reason) {
    const p = state.system.proxy;
    if (!p) return;
    clearTimeout(p.timer);
    state.system.proxy = null;
    log('web', T('log.proxyOff', { reason: T('why.' + reason) }));
  }

  function archive() {
    const c = state.current;
    if (c && (c.ip || c.count)) {
      state.history.unshift({ mac: c.mac, label: c.label, ip: c.ip, mask: c.mask, gw: c.gw, proto: c.proto, product: c.dev && c.dev.product, vendor: c.dev && c.dev.vendor, serial: c.dev && c.dev.serial, cfg: c.dev ? c.dev.cfg : null, state: c.state, ts: now() });
    }
  }

  const api = {
    mode: 'mock',
    on(fn) { listeners.push(fn); fn(state); },
    get state() { return state; },
    usedList,

    async assign(a) { await delay(250); doAssign(a, false); emit(); },

    /** ListIdentity (broadcast + unicast on the helper address) and Get_Attribute_Single 0xF5/1/3. */
    async identify(ipHint) { // ipHint: known IP (only logged in the mock)
      if (ipHint) log('cip', T('mock.hintIp', { ip: ipHint }));
      log('cip', T('mock.listIdentity'));
      emit();
      await delay(900);
      const c = state.current;
      if (c && hidden && hidden.ip) {
        if (!state.system.eth0.helper) setHelper(hidden.ip, hidden.mask);
        identifyNow();
        log('cip', T('mock.answer', { product: hidden.product, ip: hidden.ip, text: C.configControl(hidden.cfg, state.settings.lang).text }));
      } else log('cip', T('mock.noAnswer'), { ok: false });
      emit();
    },

    async disableBootp() {
      const c = state.current;
      if (!c || !c.dev) throw new Error(T('mock.notIdentified'));
      await delay(700);
      const before = hidden.cfg, after = C.configControlStatic(before);
      hidden.cfg = after; c.dev.cfg = after; c.state = 'done';
      log('cip', T('mock.disableOk', { before: before.toString(16).padStart(8, '0'), after: after.toString(16).padStart(8, '0'), text: C.configControl(before, state.settings.lang).text }));
      emit();
    },

    async setIp(a) {
      const c = state.current;
      if (!c || !c.dev) throw new Error(T('mock.notIdentified'));
      const chk = C.checkAssignment(a, { lang: state.settings.lang, used: usedList(), mac: c.mac });
      if (chk.errors.length) throw new Error(chk.errors.join(' '));
      await delay(900);
      const old = c.ip;
      stopProxy('ipChanged');
      hidden.ip = a.ip; hidden.mask = a.mask; hidden.cfg = C.configControlStatic(hidden.cfg);
      Object.assign(c, { ip: a.ip, mask: a.mask, gw: a.gw, label: a.label || c.label, state: 'done' });
      c.dev.cfg = hidden.cfg;
      log('cip', T('mock.setIp', { old, ip: a.ip, mask: a.mask, gw: a.gw ? ' gw ' + a.gw : '' }));
      setHelper(a.ip, a.mask, a.gw);
      emit();
    },

    /** TCP pass-through port wlan0:8080 → device:80 and wlan0:8443 → device:443, only to the device on the cable. */
    async proxyStart() {
      const c = state.current;
      if (!c || !c.ip || !c.dev) throw new Error(T('mock.notIdentified'));
      if (onNetwork()) throw new Error(T('err.blocked1to1'));
      stopProxy('replaced');
      const min = state.settings.proxyMinutes;
      const until = now() + min * 60000;
      state.system.proxy = { target: c.ip, until, ports: [[8080, 80], [8443, 443]], timer: setTimeout(() => { stopProxy('timeout'); emit(); }, min * 60000) };
      log('web', T('mock.proxyOn', { wlan: state.system.wlan0.ip, ip: c.ip, time: clock(until) }));
      emit();
    },
    async proxyStop() { stopProxy('manual'); emit(); },

    /** Device done: moved to history, helper address and pass-through port removed, wait for the next one. */
    async next() {
      archive();
      stopProxy('nextDevice');
      setHelper(null);
      if (state.system.eth0.helper) state.system.eth0.helper = null;
      state.current = null;
      if (state.system.eth0.link) log('sys', T('log.nextReady'));
      emit();
    },

    async saveSettings(s) {
      if (s.lang !== undefined && I.LANGS.indexOf(s.lang) < 0) throw new Error(T('err.badLang'));
      const onlyLang = Object.keys(s).every((k) => k === 'lang');
      Object.assign(state.settings, s);
      if (!onlyLang) log('sys', T('log.saved'), { mac: null, ip: null, label: null });
      emit();
    },
    async setReservations(list) { state.reservations = list; log('sys', T('log.resSaved', { n: list.length }), { mac: null, ip: null, label: null }); emit(); },
    async clearLog() { state.log = []; emit(); },

    /* Prototype only: buttons under System → Simulation and on the Device screen. */
    simulate: {
      plugNew() {
        api.simulate.unplug(true);
        const d = catalog[catIdx++ % catalog.length];
        hidden = Object.assign({ ip: null, mask: null, cfg: null }, d);
        connect(d.mac, d.proto);
      },
      plugExisting() {
        api.simulate.unplug(true);
        hidden = Object.assign({}, existing);
        connect(existing.mac, null);
        log('sys', T('mock.arp', { ip: existing.ip }));
        setHelper(existing.ip, existing.mask);
        emit();
        timers.push(setTimeout(() => api.identify(), 800));
      },
      unplug(silent) {
        timers.forEach(clearTimeout); timers = [];
        if (state.system.eth0.link) {
          archive();
          stopProxy('cableOut');
          if (state.system.eth0.helper) { log('sys', T('log.helperRemoved', { ip: state.system.eth0.helper.ip })); state.system.eth0.helper = null; }
          state.system.eth0.link = false; state.current = null; hidden = null;
          state.system.macsSeen = 0; state.system.otherServer = null;
          log('sys', T('log.linkDown'), { mac: null, ip: null, label: null });
        }
        if (!silent) emit();
      },
      network() {
        const s = state.system;
        if (onNetwork()) { s.otherServer = null; s.macsSeen = state.current ? 1 : 0; }
        else {
          s.link = true; s.otherServer = { ip: '192.168.50.5' }; s.macsSeen = 23;
          log('warn', T('mock.otherDhcp'), { ok: false });
          stopProxy('networkDetected');
        }
        emit();
      }
    }
  };

  function connect(mac, proto) {
    const s = state.system;
    s.eth0.link = true; s.macsSeen = 1;
    log('sys', T('log.linkUpSpeed', { speed: s.eth0.speed }), { mac: null, ip: null, label: null });
    const res = state.reservations.find((x) => x.mac === mac);
    state.current = { mac, proto, count: 0, first: now(), last: now(), state: proto ? 'request' : 'waiting', ip: null, mask: null, gw: null, label: res ? res.label : '', dev: null };
    if (proto) timers.push(setTimeout(request, 600), setInterval(request, 4000));
  }

  // initial situation (#demo): a Promass in DHCP mode is on the cable
  if ((location.hash || '') === '#demo' || !location.hash) setTimeout(() => api.simulate.plugNew(), 300);
  setInterval(() => { if (state.system.proxy) emit(); }, 30000); // update countdown

  window.GwApi = api;
})();
