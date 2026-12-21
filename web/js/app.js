/**
 * Commissioning Gateway — UI (DOM, events, rendering). Talks only to window.GwApi (mock in phase 1, Pi service in phase 2).
 * 1:1 workflow: one device on the cable on eth0, configure it, put the cable back on the OT network, next device.
 */
(function () {
  'use strict';
  const C = window.GwCore;
  const I = window.GwI18n;
  const api = window.GwApi;
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const esc = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** Language = server setting (settings.lang); English by default. */
  const lang = () => (S && S.settings && S.settings.lang) || 'en';
  const T = (k, v) => I.t(lang(), k, v);
  const hhmmss = (t) => I.time(lang(), t, true);
  const hhmm = (t) => I.time(lang(), t, false);
  const ago = (t) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? T('ago.s', { n: s }) : s < 3600 ? T('ago.min', { n: Math.round(s / 60) }) : hhmmss(t); };
  const cc = (v) => C.configControl(v, lang());
  const hex8 = (v) => '0x' + (v >>> 0).toString(16).toUpperCase().padStart(8, '0');

  let S = api.state;
  let tab = 'device';
  const onNetwork = () => !!S.system.otherServer || S.system.macsSeen > 1;

  /* ---------- language: static texts ---------- */
  /** Translates all elements with data-i18n (text), data-i18n-html (trusted markup from the dictionary), -title, -placeholder and -aria. */
  function applyStatic() {
    document.documentElement.lang = lang();
    $$('[data-i18n]').forEach((el) => { el.textContent = T(el.dataset.i18n); });
    $$('[data-i18n-html]').forEach((el) => { el.innerHTML = T(el.dataset.i18nHtml); });
    $$('[data-i18n-title]').forEach((el) => { el.title = T(el.dataset.i18nTitle); });
    $$('[data-i18n-placeholder]').forEach((el) => { el.placeholder = T(el.dataset.i18nPlaceholder); });
    $$('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', T(el.dataset.i18nAria)); });
  }

  /* ---------- tabs ---------- */
  function go(name) {
    if (!$('#tab-' + name)) name = 'device';
    tab = name;
    $$('.tab').forEach((t) => { t.hidden = t.dataset.tab !== name; });
    $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.go === name));
    try { history.replaceState(null, '', '#' + name); } catch (e) { /* file:// */ }
    window.scrollTo(0, 0);
  }
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));

  /* ---------- toast ---------- */
  let toastT;
  function toast(msg, err) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3000);
  }

  /* ---------- bottom sheet ---------- */
  function openSheet(title, html, bind) {
    $('#sheetTitle').textContent = title;
    $('#sheetBody').innerHTML = html;
    $('#sheet').hidden = false; $('#sheetBack').hidden = false;
    if (bind) bind($('#sheetBody'));
  }
  function closeSheet() { $('#sheet').hidden = true; $('#sheetBack').hidden = true; $('#sheetBody').innerHTML = ''; }
  $('#sheetBack').addEventListener('click', closeSheet);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); });

  async function run(btn, fn, okMsg, keepSheet) {
    btn.disabled = true; const txt = btn.textContent; btn.textContent = T('busy');
    try { await fn(); if (okMsg) toast(okMsg); if (!keepSheet) closeSheet(); }
    catch (e) { toast(e.message || String(e), true); btn.disabled = false; btn.textContent = txt; }
  }
  const msgsHtml = (chk) => chk.errors.map((m) => '<div class="e">✕ ' + esc(m) + '</div>').join('') + chk.warnings.map((m) => '<div class="w">⚠ ' + esc(m) + '</div>').join('');

  /* ---------- IP/mask/gateway form ---------- */
  function ipFields(v) {
    return '<label>' + T('fld.name') + ' <input name="label" autocomplete="off" placeholder="' + esc(T('fld.namePh')) + '" value="' + esc(v.label || '') + '"></label>' +
      '<label>' + T('fld.ip') + ' <input name="ip" inputmode="decimal" autocomplete="off" value="' + esc(v.ip || '') + '"></label>' +
      '<div class="pair"><label>' + T('f.mask') + ' <input name="mask" inputmode="decimal" autocomplete="off" value="' + esc(v.mask || '') + '"></label>' +
      '<label>' + T('f.gw') + ' <input name="gw" inputmode="decimal" autocomplete="off" placeholder="' + esc(T('f.gwPh')) + '" value="' + esc(v.gw || '') + '"></label></div>' +
      '<div class="msgs" data-msgs></div>';
  }
  const readIp = (body) => ({ label: $('[name=label]', body).value.trim(), ip: $('[name=ip]', body).value.trim(), mask: $('[name=mask]', body).value.trim(), gw: $('[name=gw]', body).value.trim() });
  function bindCheck(body, ctxFn, submit, extraOk) {
    const upd = () => {
      const chk = C.checkAssignment(readIp(body), Object.assign({ lang: lang() }, ctxFn()));
      $('[data-msgs]', body).innerHTML = msgsHtml(chk);
      $('[name=ip]', body).classList.toggle('bad', chk.errorKeys.some((k) => k.indexOf('val.ip') === 0));
      submit.disabled = chk.errors.length > 0 || onNetwork() || (extraOk && !extraOk());
    };
    $$('input', body).forEach((i) => i.addEventListener('input', upd));
    upd();
    return upd;
  }
  const poolOf = () => ({ start: S.settings.poolStart, end: S.settings.poolEnd });

  /* ---------- Device ---------- */
  const STEPS = ['step.connected', 'step.assigned', 'step.identified', 'step.off'];
  function stepIndex(c) {
    if (!c) return -1;
    return { waiting: 0, request: 0, assigned: 1, confirmed: 2, done: 4 }[c.state];
  }
  function stepper(c) {
    const i = stepIndex(c);
    return '<ol class="steps">' + STEPS.map((s, k) => '<li class="' + (k < i ? 'done' : k === i ? 'now' : '') + '">' + T(s) + '</li>').join('') + '</ol>';
  }

  function viewKey() {
    const c = S.current, p = S.system.proxy;
    return [lang(), S.system.eth0.link, S.system.offline, S.system.helperMode, (S.system.eth0.addresses || []).join(','), onNetwork(), c && c.mac, c && c.state, c && c.ip, c && c.dev && c.dev.cfg, p && p.target, p && p.until, S.system.eth0.helper && S.system.eth0.helper.ip].join('|');
  }

  function devHtml() {
    const c = S.current, s = S.system;
    if (!s.eth0.link || !c) {
      return '<div class="card hero"><div class="hero-ic" aria-hidden="true">⇄</div><h2>' + T('dev.none') + '</h2>' +
        '<ol class="howto"><li>' + T('dev.how1') + '</li><li>' + T('dev.how2') + '</li><li>' + T('dev.how3') + '</li></ol>' +
        '<p class="hint">' + T('dev.hasIpHint') + '</p></div>';
    }
    const res = S.reservations.find((x) => x.mac === c.mac);
    let h = '<div class="card item">' +
      '<div class="item-head"><div class="item-title"><div class="big">' + esc(c.mac || T('dev.macUnknown')) + '</div>' +
      '<div class="sub">' + (c.label ? esc(c.label) + ' · ' : '') + (c.dev ? esc(c.dev.product) : !c.mac ? T('dev.connected') : C.isLocalMac(c.mac) ? T('dev.ouiDemo') : 'OUI ' + esc(c.mac.slice(0, 8))) + '</div></div>' +
      '<div class="badges">' + (c.proto ? '<span class="badge proto">' + esc(c.proto) + '</span>' : '<span class="badge proto">' + T('dev.hasIp') + '</span>') + '</div></div>' +
      stepper(c) +
      (c.proto ? '<div class="hint" data-live="req">' + reqLine(c) + '</div>' : '') +
      (s.helperMode === 'manual' ? '<div class="hint">' + T('dev.laptop', { name: esc(s.eth0.name || ''), addrs: esc((s.eth0.addresses || []).join(', ') || T('dev.noIpv4')) }) + '</div>' : '') +
      (s.eth0.helper ? '<div class="hint">' + T('dev.helper', { addr: esc(s.eth0.helper.ip) + '/' + C.prefixLen(s.eth0.helper.mask) }) + '</div>' : '') +
      '</div>';

    if (c.state === 'waiting') {
      h += '<form class="card form" data-ident><p class="hint">' + T('dev.waitHint') + '</p>' +
        '<label>' + T('dev.curIp') + ' <input name="hint" inputmode="decimal" autocomplete="off" placeholder="' + esc(T('dev.curIpPh')) + '"></label>' +
        '<button type="submit" class="primary">' + T('dev.search') + '</button></form>';
    } else if (c.state === 'request') {
      const used = api.usedList().filter((u) => u.mac !== c.mac).map((u) => u.ip).concat(S.reservations.filter((x) => x.mac !== c.mac).map((x) => x.ip));
      const v = { label: c.label || (res && res.label) || '', ip: (res && res.ip) || C.nextFreeIp(poolOf(), used) || '', mask: S.settings.mask, gw: S.settings.gw };
      h += '<form class="card form" data-assign>' +
        '<h2>' + T('dev.assignTitle') + '</h2>' +
        '<div class="hint">' + (res ? T('dev.resv', { ip: esc(res.ip) }) + (res.label ? ' (' + esc(res.label) + ')' : '') : T('dev.noResv')) + '</div>' +
        ipFields(v) +
        (c.proto === 'DHCP' ? '<div class="note warn">' + T('dev.dhcpNote') + '</div>' : '') +
        '<button type="submit" class="primary" data-ok>' + T('dev.send', { what: c.proto === 'DHCP' ? 'DHCPOFFER/ACK' : 'BOOTREPLY' }) + '</button></form>';
    } else if (c.state === 'assigned') {
      h += '<div class="card"><p><span class="spin" aria-hidden="true"></span> ' + T('dev.assigned', { ip: esc(c.ip) }) + '</p>' +
        '<p class="hint">' + T('dev.slow') + '</p>' +
        '<div class="actions"><button type="button" data-act="identify">' + T('dev.searchAgain') + '</button></div></div>';
    }

    if (c.dev) {
      const known = c.dev.cfg !== null && c.dev.cfg !== undefined;
      const m = known ? cc(c.dev.cfg) : { method: 'unknown', text: 'BOOTP/DHCP' };
      h += '<div class="card item"><div class="item-head"><div class="item-title"><div class="big">' + esc(c.ip) + '</div><div class="sub">' + esc(c.dev.product) + '</div></div>' +
        '<div class="badges">' + (m.method === 'static' ? '<span class="badge ok">' + T('dev.static') + '</span>' : known ? '<span class="badge warn">' + T('dev.methodOn', { text: esc(m.text) }) + '</span>' : '<span class="badge">' + T('dev.attr3Unknown') + '</span>') + '</div></div>' +
        '<dl class="kv"><dt>' + T('dev.vendor') + '</dt><dd>' + esc(c.dev.vendor) + (c.dev.vendorId ? ' (' + c.dev.vendorId + ')' : '') + '</dd>' +
        '<dt>' + T('dev.type') + '</dt><dd>' + esc(c.dev.type) + '</dd><dt>' + T('dev.serial') + '</dt><dd>' + esc(c.dev.serial) + '</dd><dt>' + T('dev.rev') + '</dt><dd>' + esc(c.dev.rev) + '</dd>' +
        '<dt>' + T('dev.attr3') + '</dt><dd>' + (known ? hex8(c.dev.cfg) : T('dev.notReadable')) + '</dd>' + (c.mask ? '<dt>' + T('dev.mask') + '</dt><dd>' + esc(c.mask) + (c.gw ? ' · gw ' + esc(c.gw) : '') + '</dd>' : '') + '</dl>' +
        '<div class="actions">' + (m.method !== 'static' ? '<button type="button" class="primary" data-act="disable">' + T('dev.disable', { text: esc(m.text) }) + '</button>' : '') +
        '<button type="button" data-act="web">' + T('dev.web') + '</button><button type="button" data-act="setip">' + T('dev.changeIp') + '</button></div></div>';
      h += proxyHtml();
      if (c.state === 'done') {
        h += '<div class="card done"><b>' + T('dev.done') + '</b><p>' + T('dev.doneText', { name: esc(c.label || c.mac), ip: esc(c.ip) }) + '</p>' +
          '<div class="actions"><button type="button" class="primary" data-act="next">' + T('dev.next') + '</button></div></div>';
      }
    }
    return h;
  }

  function reqLine(c) { return c.count ? T('req.line', { n: c.count, ago: ago(c.last) }) : T('req.waiting'); }

  function proxyHtml() {
    const p = S.system.proxy;
    if (!p) return '';
    const base = p.host || S.system.wlan0.ip;
    return '<div class="card proxy"><div class="row between"><b>' + T('proxy.active') + '</b><span class="badge busy">' + T('proxy.until', { time: hhmm(p.until) }) + '</span></div>' +
      '<p class="hint">' + T('proxy.only', { target: esc(p.target) }) + '</p>' +
      '<div class="actions"><a class="btn primary" href="http://' + esc(base) + ':8080/" target="_blank" rel="noopener">' + T('proxy.openHttp') + '</a>' +
      '<a class="btn" href="https://' + esc(base) + ':8443/" target="_blank" rel="noopener">' + T('proxy.openHttps') + '</a>' +
      '<button type="button" data-act="proxystop">' + T('proxy.stop') + '</button></div>' +
      (api.mode === 'mock' ? '<p class="hint">' + T('proxy.mock') + '</p>' : '<p class="hint">' + T('proxy.cert') + '</p>') +
      '</div>';
  }

  let lastKey = null;
  function renderDev() {
    const k = viewKey();
    if (k !== lastKey) {
      lastKey = k;
      $('#devView').innerHTML = devHtml();
      const fi = $('#devView [data-ident]');
      if (fi) fi.addEventListener('submit', (e) => {
        e.preventDefault();
        const ip = fi.elements.hint.value.trim();
        if (ip && C.ipToInt(ip) === null) { toast(T('toast.badIp'), true); return; }
        run(fi.querySelector('button'), () => api.identify(ip || undefined), null, true);
      });
      const f = $('#devView [data-assign]');
      if (f) {
        const ok = $('[data-ok]', f);
        bindCheck(f, () => ({ used: api.usedList(), mac: S.current.mac, pool: poolOf() }), ok);
        f.addEventListener('submit', (e) => { e.preventDefault(); run(ok, () => api.assign(readIp(f)), T('toast.replySent'), true); });
      }
    } else {
      const live = $('#devView [data-live=req]');
      if (live && S.current) live.textContent = reqLine(S.current);
    }
    $('#simPlug').hidden = api.mode !== 'mock';
  }

  function sheetDisable() {
    const c = S.current; if (!c || !c.dev) return;
    const known = c.dev.cfg !== null && c.dev.cfg !== undefined;
    const m = known ? cc(c.dev.cfg) : { text: 'BOOTP/DHCP' }, nv = known ? C.configControlStatic(c.dev.cfg) : 0;
    openSheet(T('sheet.disableTitle', { text: m.text }), '<div class="form">' +
      '<div class="note"><b>' + esc(c.dev.product) + '</b><br>' + esc(c.ip) + (c.label ? ' · ' + esc(c.label) : '') + '</div>' +
      '<dl class="kv"><dt>' + T('sheet.message') + '</dt><dd>Set_Attribute_Single (0x10)</dd><dt>' + T('sheet.object') + '</dt><dd>' + T('sheet.objectVal') + '</dd><dt>' + T('sheet.value') + '</dt><dd>' + (known ? hex8(c.dev.cfg) + ' → ' + hex8(nv) : T('sheet.valueUnknown')) + '</dd><dt>' + T('sheet.transport') + '</dt><dd>' + T('sheet.transportVal') + '</dd></dl>' +
      '<div class="note">' + T('sheet.disableNote') + '</div>' +
      '<div class="actions"><button type="button" data-x>' + T('sheet.cancel') + '</button><button type="button" class="primary" data-ok>' + T('sheet.disableBtn') + '</button></div></div>',
    (body) => {
      $('[data-x]', body).addEventListener('click', closeSheet);
      $('[data-ok]', body).addEventListener('click', (e) => run(e.currentTarget, () => api.disableBootp(), T('toast.disabled', { text: m.text })));
    });
  }

  function sheetSetIp() {
    const c = S.current; if (!c || !c.dev) return;
    openSheet(T('sheet.ipTitle'), '<form class="form" data-f>' +
      '<div class="note"><b>' + esc(c.dev.product) + '</b><br>' + T('sheet.now', { ip: esc(c.ip) }) + '</div>' +
      ipFields({ label: c.label, ip: c.ip, mask: c.mask || S.settings.mask, gw: c.gw !== null && c.gw !== undefined ? c.gw : S.settings.gw }) +
      '<div class="note warn">' + T('sheet.ipNote') + '</div>' +
      '<div class="actions"><button type="button" data-x>' + T('sheet.cancel') + '</button><button type="submit" class="primary" data-ok>' + T('sheet.ipTitle') + '</button></div></form>',
    (body) => {
      const ok = $('[data-ok]', body);
      bindCheck(body, () => ({ used: api.usedList(), mac: c.mac }), ok);
      $('[data-x]', body).addEventListener('click', closeSheet);
      $('[data-f]', body).addEventListener('submit', (e) => {
        e.preventDefault();
        const a = readIp(body);
        if (a.ip === c.ip) { toast(T('toast.sameIp'), true); return; }
        run(ok, () => api.setIp(a), T('toast.ipChanged', { ip: a.ip }));
      });
    });
  }

  function sheetWeb() {
    const c = S.current; if (!c || !c.dev) return;
    if (S.system.proxy && S.system.proxy.target === c.ip) { toast(T('toast.proxyActive')); return; }
    openSheet(T('sheet.webTitle'), '<div class="form">' +
      '<div class="note"><b>' + esc(c.dev.product) + '</b> ' + T('sheet.on') + ' ' + esc(c.ip) + '</div>' +
      '<p>' + T('sheet.webIntro') + '</p>' +
      '<dl class="kv"><dt>http</dt><dd>' + esc(S.system.wlan0.ip) + ':8080 → ' + esc(c.ip) + ':80</dd><dt>https</dt><dd>' + esc(S.system.wlan0.ip) + ':8443 → ' + esc(c.ip) + ':443</dd><dt>' + T('sheet.duration') + '</dt><dd>' + T('sheet.durationVal', { n: S.settings.proxyMinutes }) + '</dd></dl>' +
      '<div class="note">' + T('sheet.webNote') + '</div>' +
      '<div class="actions"><button type="button" data-x>' + T('sheet.cancel') + '</button><button type="button" class="primary" data-ok>' + T('sheet.openProxy') + '</button></div></div>',
    (body) => {
      $('[data-x]', body).addEventListener('click', closeSheet);
      $('[data-ok]', body).addEventListener('click', (e) => run(e.currentTarget, () => api.proxyStart(), T('toast.proxyOpen')));
    });
  }

  /* ---------- History ---------- */
  function renderHist() {
    const h = S.history;
    $('#cntHist').hidden = !h.length; $('#cntHist').textContent = h.length;
    $('#histList').innerHTML = h.length ? h.map((d) => {
      const m = d.cfg === null || d.cfg === undefined ? null : cc(d.cfg);
      const ok = d.state === 'done';
      return '<article class="card item' + (ok ? '' : ' is-warn') + '"><div class="item-head"><div class="item-title"><div class="big">' + esc(d.ip || '—') + '</div>' +
        '<div class="sub">' + esc(d.label || T('h.noName')) + (d.product ? ' · ' + esc(d.product) : '') + '</div></div>' +
        '<div class="badges">' + (ok ? '<span class="badge ok">' + T('h.done') + '</span>' : '<span class="badge warn">' + T('h.notDone') + '</span>') + '</div></div>' +
        '<dl class="kv"><dt>MAC</dt><dd>' + esc(d.mac) + '</dd>' + (d.serial ? '<dt>' + T('h.serial') + '</dt><dd>' + esc(d.serial) + '</dd>' : '') +
        '<dt>' + T('h.method') + '</dt><dd>' + (m ? esc(m.text) : '—') + '</dd><dt>' + T('h.time') + '</dt><dd>' + tijd(d) + '</dd></dl></article>';
    }).join('') : '<div class="empty">' + T('h.empty') + '</div>';
  }
  function download(name, csv) {
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T-]/g, '');
  /** Entries from a start where the clock was never synced (Pi without RTC) get ≈ and a "clock" column. */
  function tijd(x) { return x.nosync ? '<span title="' + esc(T('clock.uncertain')) + '">≈ ' + hhmmss(x.ts) + '</span>' : hhmmss(x.ts); }
  /** CSV with column headers in the user language: rows with fixed keys, columns = list of keys (header = csv.<key>). */
  function csvOf(rows, cols) {
    const heads = cols.map((c) => T('csv.' + c));
    return C.toCsv(rows.map((r) => { const o = {}; cols.forEach((c, i) => { o[heads[i]] = r[c]; }); return o; }), heads);
  }
  const stateText = (st) => (st ? T('state.' + st) : '');
  $('#btnHistCsv').addEventListener('click', () => {
    const rows = S.history.slice().reverse().map((d) => ({ time: new Date(d.ts).toISOString(), clock: d.nosync ? T('csv.unsynced') : '', name: d.label, mac: d.mac, ip: d.ip, mask: d.mask, gateway: d.gw, product: d.product, vendor: d.vendor, serial: d.serial, method: d.cfg === null || d.cfg === undefined ? '' : cc(d.cfg).text, status: stateText(d.state) }));
    download(T('csv.fileHist') + stamp() + '.csv', csvOf(rows, ['time', 'clock', 'name', 'mac', 'ip', 'mask', 'gateway', 'product', 'vendor', 'serial', 'method', 'status']));
  });

  /* ---------- Log ---------- */
  function renderLog() {
    $('#logList').innerHTML = S.log.length ? S.log.map((l) =>
      '<div class="log' + (l.ok === false ? ' warn' : '') + '"><time>' + tijd(l) + '</time><div class="t">' + esc(l.text) + '</div>' +
      ((l.mac || l.ip || l.label) ? '<div class="m">' + [l.label, l.mac, l.ip].filter(Boolean).map(esc).join(' · ') + '</div>' : '') + '</div>').join('') :
      '<div class="empty">' + T('log.empty') + '</div>';
  }
  $('#btnCsv').addEventListener('click', () => {
    const rows = S.log.slice().reverse().map((l) => ({ time: new Date(l.ts).toISOString(), clock: l.nosync ? T('csv.unsynced') : '', type: l.type, text: l.text, name: l.label, mac: l.mac, ip: l.ip }));
    download(T('csv.fileLog') + stamp() + '.csv', csvOf(rows, ['time', 'clock', 'type', 'text', 'name', 'mac', 'ip']));
  });
  $('#btnClearLog').addEventListener('click', () => { if (confirm(T('log.confirmClear'))) api.clearLog(); });

  /* ---------- System ---------- */
  function renderSys() {
    const s = S.system, p = s.proxy;
    const chk = (cls, sym, title, d) => '<div class="check ' + cls + '"><span class="s">' + sym + '</span><span>' + title + '</span>' + (d ? '<span class="d">' + d + '</span>' : '') + '</div>';
    $('#secList').innerHTML =
      chk(onNetwork() ? 'err' : 'ok', onNetwork() ? '✕' : '✓', T('sec.oneToOne'), onNetwork() ? (T('sec.macs', { n: s.macsSeen }) + (s.otherServer ? T('sec.otherServer', { ip: esc(s.otherServer.ip) }) : '') + T('sec.blocked')) : (s.eth0.link ? T('sec.oneSeen') : T('sec.noLink'))) +
      chk(s.ipForward ? 'err' : 'ok', s.ipForward ? '✕' : '✓', T('sec.noRouting'), 'net.ipv4.ip_forward = ' + (s.ipForward ? 1 : 0)) +
      chk(p ? 'warn' : 'ok', p ? '!' : '✓', T('sec.proxy'), p ? T('sec.proxyOn', { target: esc(p.target), time: hhmm(p.until) }) : T('sec.off')) +
      chk(s.webOnlyWlan0 ? 'ok' : 'err', s.webOnlyWlan0 ? '✓' : '✕', T('sec.webOnly'), T('sec.webOnlyD', { ip: esc(s.wlan0.ip) })) +
      (s.mode === 'home' ? chk('warn', '!', T('sec.devMode'), T('sec.devModeD', { ip: esc(s.wlan0.ip) })) :
        chk('ok', '✓', T('sec.ap'), T('sec.apD', { ssid: esc(s.wlan0.ssid), sec: esc(s.wlan0.security), n: s.wlan0.clients }))) +
      chk(s.overlayFs ? 'ok' : 'warn', s.overlayFs ? '✓' : '!', T('sec.overlay'), s.overlayFs ? T('sec.on') : T('sec.overlayOff'));
    const f = $('#setForm');
    if (!f.contains(document.activeElement)) ['mask', 'gw', 'poolStart', 'poolEnd', 'proxyMinutes'].forEach((k) => { f.elements[k].value = S.settings[k]; });
    $('#autoReply').checked = !!S.settings.autoReply;
    if (document.activeElement !== $('#resText')) $('#resText').value = S.reservations.map((r) => [r.mac, r.ip, r.label].join(';')).join('\n');
    $$('input[name="lang"]').forEach((r) => { r.checked = r.value === lang(); });
    $('#verInfo').textContent = T('sys.version', { v: s.version, mode: api.mode });
    $('#simBox').hidden = api.mode !== 'mock';
  }

  $('#setForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget, v = {};
    ['mask', 'gw', 'poolStart', 'poolEnd', 'proxyMinutes'].forEach((k) => { v[k] = f.elements[k].value.trim(); });
    const errs = [];
    if (!C.isValidMask(v.mask)) errs.push(T('set.maskInvalid'));
    if (v.gw && C.ipToInt(v.gw) === null) errs.push(T('val.gwInvalid'));
    const s = C.ipToInt(v.poolStart), en = C.ipToInt(v.poolEnd);
    if (s === null || en === null || s > en) errs.push(T('set.rangeInvalid'));
    v.proxyMinutes = Number(v.proxyMinutes);
    if (!(v.proxyMinutes >= 1 && v.proxyMinutes <= 60)) errs.push(T('set.proxyRange'));
    if (!errs.length) {
      const chk = C.checkAssignment({ ip: v.poolStart, mask: v.mask, gw: v.gw }, { lang: lang() });
      chk.errors.forEach((m, i) => { if (chk.errorKeys[i].indexOf('val.gw') === 0) errs.push(m); });
    }
    $('#setMsgs').innerHTML = errs.map((m) => '<div class="e">✕ ' + esc(m) + '</div>').join('');
    if (!errs.length) api.saveSettings(v).then(() => toast(T('toast.saved')));
  });
  $('#autoReply').addEventListener('change', (e) => api.saveSettings({ autoReply: e.target.checked }));

  $('#btnRes').addEventListener('click', () => {
    const out = [], errs = [], seenMac = new Set(), seenIp = new Set();
    $('#resText').value.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim() || /^\s*#/.test(line)) return;
      const p = line.split(/[;\t,]/).map((x) => x.trim());
      const mac = C.normMac(p[0] || ''), ip = p[1] || '';
      const n = T('res.line', { n: i + 1 });
      if (!mac) { errs.push(n + T('res.macInvalid')); return; }
      if (C.ipToInt(ip) === null) { errs.push(n + T('res.ipInvalid')); return; }
      if (seenMac.has(mac)) errs.push(n + T('res.macDup'));
      if (seenIp.has(ip)) errs.push(n + T('res.ipDup'));
      seenMac.add(mac); seenIp.add(ip);
      out.push({ mac, ip, label: p[2] || '' });
    });
    $('#resMsgs').innerHTML = errs.map((m) => '<div class="e">✕ ' + esc(m) + '</div>').join('');
    if (!errs.length) api.setReservations(out).then(() => toast(T('toast.resSaved', { n: out.length })));
  });

  /* ---------- banners at the top ---------- */
  function renderBanners() {
    const s = S.system, out = [];
    if (s.offline) out.push('<div class="banner err"><span><b>' + T('ban.offlineT') + '</b>' + T('ban.offlineB') + '</span></div>');
    if (s.platform === 'pi' && s.cipPort && s.cipPort !== 44818) out.push('<div class="banner err"><span><b>' + T('ban.testT', { port: esc(String(s.cipPort)) }) + '</b>' + T('ban.testB') + '</span></div>');
    if (s.mode === 'home') out.push('<div class="banner warn"><span><b>' + T('ban.devT') + '</b>' + T('ban.devB') + '</span></div>');
    if (onNetwork()) out.push('<div class="banner err"><span><b>' + T('ban.netT') + '</b>' + T('ban.netB', { n: s.macsSeen, other: s.otherServer ? T('ban.netOther', { ip: esc(s.otherServer.ip) }) : '' }) + '</span></div>');
    $('#banners').innerHTML = out.join('');
  }

  /* ---------- IP fields: comma → dot ----------
   * inputmode="decimal" shows a numeric keypad with a comma instead of a dot on an iPhone with a BE/NL region.
   * Every comma becomes a dot while typing (also in dialogs that open later: delegation on document). */
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!t || !t.matches || !t.matches('input[inputmode="decimal"]') || t.value.indexOf(',') < 0) return;
    const pos = t.selectionStart;
    t.value = t.value.replace(/,/g, '.');
    try { t.setSelectionRange(pos, pos); } catch (err) { /* some browsers */ }
  });

  /* ---------- clicks (delegation) ---------- */
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const a = b.dataset.act;
    if (a === 'identify') run(b, () => api.identify(), null, true);
    else if (a === 'disable') sheetDisable();
    else if (a === 'setip') sheetSetIp();
    else if (a === 'web') sheetWeb();
    else if (a === 'proxystop') api.proxyStop();
    else if (a === 'next') api.next();
    else if (b.dataset.sim) api.simulate[b.dataset.sim]();
  });

  /* ---------- rendering ---------- */
  function render() {
    S = api.state;
    const chip = $('#linkChip');
    chip.classList.toggle('up', S.system.eth0.link && !onNetwork());
    chip.textContent = !S.system.eth0.link ? T('chip.none') : onNetwork() ? T('chip.net') : T('chip.dev');
    $('#modeTag').textContent = api.mode === 'mock' ? T('mode.mock') : T('mode.pi', { ip: S.system.wlan0.ip });
    if (lastLang !== lang()) { lastLang = lang(); applyStatic(); }
    renderBanners(); renderDev(); renderHist(); renderLog(); renderSys();
  }
  let lastLang = null;
  /* language switch: apply immediately (also locally), then store via the settings API (server setting) */
  $$('input[name="lang"]').forEach((r) => r.addEventListener('change', () => {
    if (!r.checked) return;
    api.state.settings.lang = r.value;
    render();
    api.saveSettings({ lang: r.value });
  }));
  api.on(render);
  setInterval(() => { if (tab === 'device') renderDev(); }, 5000);
  const h = (location.hash || '').slice(1);
  go(h === 'demo' || !h ? 'device' : h);
})();
