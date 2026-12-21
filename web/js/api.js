/**
 * Real API (phase 2): JSON POST to the service + Server-Sent Events for the state.
 * Only active when the page is served over http(s) by the service and not with ?mock; otherwise mock-api.js takes over.
 */
(function () {
  'use strict';
  if (!/^https?:$/.test(location.protocol) || /[?&]mock\b/.test(location.search)) return;

  const listeners = [];
  let state = {
    system: { platform: '?', helperMode: 'auto', eth0: { link: false, helper: null, addresses: [] }, wlan0: { ip: location.hostname, ssid: '', security: '', clients: 0 }, ipForward: false, webOnlyWlan0: false, overlayFs: false, version: '…', otherServer: null, macsSeen: 0, proxy: null },
    settings: { mask: '255.255.255.0', gw: '', poolStart: '', poolEnd: '', autoReply: false, proxyMinutes: 15, lang: 'en' },
    current: null, history: [], reservations: [], log: []
  };
  let connected = false;
  const emit = () => listeners.forEach((f) => { try { f(state); } catch (e) { console.error(e); } });

  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Gw': '1' }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  function connect() {
    const es = new EventSource('/api/events');
    es.addEventListener('state', (e) => {
      const first = !connected;
      state = JSON.parse(e.data); connected = true; emit();
      if (first) post('/api/time', { now: Date.now() }).catch(() => {}); // the Pi has no clock
    });
    es.onerror = () => { if (connected) { connected = false; state.system.eth0.link = false; state.system.offline = true; emit(); } };
  }

  window.GwApi = {
    mode: 'service',
    get state() { return state; },
    get connected() { return connected; },
    on(fn) { listeners.push(fn); fn(state); },
    usedList() { return state.history.filter((h) => h.ip).map((h) => ({ ip: h.ip, mac: h.mac, label: h.label || h.product || h.mac })); },
    assign: (a) => post('/api/assign', a),
    identify: (ip) => post('/api/identify', { ip: ip || '' }),
    disableBootp: () => post('/api/disable'),
    setIp: (a) => post('/api/setip', a),
    proxyStart: () => post('/api/proxy/start'),
    proxyStop: () => post('/api/proxy/stop'),
    next: () => post('/api/next'),
    saveSettings: (s) => post('/api/settings', s),
    setReservations: (list) => post('/api/reservations', { list }),
    clearLog: () => post('/api/log/clear')
  };
  connect();
})();
