'use strict';
/**
 * Network interface helpers. Two platforms:
 *  - 'pi'     (Linux): eth0 managed by the service. Helper addresses via `ip addr` (needs CAP_NET_ADMIN, ambient via systemd).
 *  - 'laptop' (Windows/ander): read-only. No helper addresses: the user sets the NIC to the right subnet manually.
 */
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const I18n = require('../../web/js/i18n.js');

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 5000 }, (err, stdout, stderr) => {
    if (err) reject(new Error(cmd + ' ' + args.join(' ') + ': ' + (stderr || err.message).trim()));
    else resolve(stdout);
  });
});

/** IPv4 addresses of an interface (os.networkInterfaces). */
function ipv4Of(name) {
  const list = os.networkInterfaces()[name] || [];
  return list.filter((a) => a.family === 'IPv4' || a.family === 4).map((a) => ({ ip: a.address, mask: a.netmask, mac: (a.mac || '').toUpperCase() }));
}

/** @param {{platform:'pi'|'laptop', eth:string, wlan?:string}} cfg */
function create(cfg) {
  const isPi = cfg.platform === 'pi';
  let wifiCache = { t: 0, macs: new Set() };

  return {
    platform: cfg.platform,
    canHelper: isPi,

    /** Link on eth? Pi: carrier; laptop: interface exists and has an IPv4 address. */
    carrier() {
      if (isPi) {
        try { return fs.readFileSync('/sys/class/net/' + cfg.eth + '/carrier', 'utf8').trim() === '1'; } catch (e) { return false; }
      }
      return ipv4Of(cfg.eth).length > 0;
    },

    addresses() { return ipv4Of(cfg.eth); },

    async linkUp() { if (isPi) await run('ip', ['link', 'set', 'dev', cfg.eth, 'up']); },

    /** @param {string} ip @param {number} prefix */
    async addAddr(ip, prefix) {
      if (!isPi) throw I18n.err('err.laptopHelper');
      await run('ip', ['addr', 'replace', ip + '/' + prefix, 'dev', cfg.eth]);
    },
    async delAddr(ip, prefix) {
      if (!isPi) return;
      try { await run('ip', ['addr', 'del', ip + '/' + prefix, 'dev', cfg.eth]); } catch (e) { /* already gone */ }
    },

    /** Send limited broadcast (255.255.255.255) via eth instead of wlan. */
    async routeBroadcast() {
      if (isPi) await run('ip', ['route', 'replace', '255.255.255.255/32', 'dev', cfg.eth]);
    },

    /** MAC addresses of wifi clients (phone): their DHCP requests also arrive on the UDP 67 socket. */
    lastWifi() { return wifiCache.macs; },

    async wifiClients(force) {
      if (!isPi || !cfg.wlan) return new Set();
      if (!force && Date.now() - wifiCache.t < 2000) return wifiCache.macs;
      const macs = new Set();
      try {
        const out = await run('iw', ['dev', cfg.wlan, 'station', 'dump']);
        out.replace(/^Station ([0-9a-f:]{17})/gim, (m, mac) => { macs.add(mac.toUpperCase()); return m; });
      } catch (e) { /* iw missing: ARP only */ }
      try {
        fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1).forEach((l) => {
          const p = l.trim().split(/\s+/);
          if (p.length >= 6 && p[5] === cfg.wlan) macs.add(p[3].toUpperCase());
        });
      } catch (e) { /* */ }
      wifiCache = { t: Date.now(), macs };
      return macs;
    },

    /** Neighbours on eth (ARP table) as an extra 1:1 check. */
    neighbours() {
      if (!isPi) return [];
      try {
        return fs.readFileSync('/proc/net/arp', 'utf8').split('\n').slice(1).map((l) => l.trim().split(/\s+/))
          .filter((p) => p.length >= 6 && p[5] === cfg.eth && p[2] !== '0x0' && p[3] !== '00:00:00:00:00:00')
          .map((p) => ({ ip: p[0], mac: p[3].toUpperCase() }));
      } catch (e) { return []; }
    },

    ipForward() {
      try { return fs.readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8').trim() === '1'; } catch (e) { return null; }
    },

    overlayFs() {
      try { return /\boverlay\b/.test(fs.readFileSync('/proc/mounts', 'utf8').split('\n').find((l) => l.split(' ')[1] === '/') || ''); } catch (e) { return null; }
    }
  };
}

module.exports = { create, ipv4Of };
