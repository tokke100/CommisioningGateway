'use strict';
/**
 * Commissioning Gateway — Node service (phase 2). No npm dependencies.
 *   node service/server.js [--config path/to/config.json]
 * Serves web/ + JSON API + Server-Sent Events on cfg.http (Pi: wlan0 address, laptop: 127.0.0.1).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Gateway } = require('./lib/gateway');
const netif = require('./lib/netif');
const I18n = require('../web/js/i18n.js');

const VERSION = '0.4.0';
const WEB = path.join(__dirname, '..', 'web');

function loadConfig() {
  const i = process.argv.indexOf('--config');
  const file = i > 0 ? process.argv[i + 1] : path.join(__dirname, 'config.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    console.error('Config not readable (' + file + '): ' + e.message + '\nCopy config.laptop.example.json or config.pi.example.json to config.json.');
    process.exit(2);
  }
  cfg.version = VERSION;
  if (!cfg.http || !cfg.http.host) { console.error('config.http.host is missing'); process.exit(2); }
  if (cfg.http.host === '0.0.0.0') { console.error('Refused: the web UI must not listen on all interfaces (0.0.0.0). Use the wlan0 address or 127.0.0.1.'); process.exit(2); }
  if (cfg.dataDir && !path.isAbsolute(cfg.dataDir)) cfg.dataDir = path.join(path.dirname(file), cfg.dataDir);
  return cfg;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

/**
 * Network mode of the Pi, set by commgw-net-up at boot: "ap" (field) or "home" (development mode on the home wifi).
 * In home mode the web UI listens on the wlan0 address from the home router and eth0 stays fully disabled.
 * @returns {Promise<void>}
 */
async function applyNetMode(cfg) {
  if (cfg.platform !== 'pi') return;
  let mode = 'ap';
  try { mode = fs.readFileSync(cfg.modeFile || '/run/commgw/mode', 'utf8').trim(); } catch (e) { /* no file = ap */ }
  if (mode !== 'home') return;
  cfg.devMode = true;
  const wlan = cfg.wlan || 'wlan0';
  for (let i = 0; i < 90; i++) {
    const a = (require('os').networkInterfaces()[wlan] || []).find((x) => x.family === 'IPv4' || x.family === 4);
    if (a) { cfg.http.host = a.address; cfg.proxyHost = a.address; return; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('Development mode: no IPv4 address on ' + wlan + ' after 90 s');
  process.exit(1);
}

async function main() {
  const cfg = loadConfig();
  await applyNetMode(cfg);
  const nif = netif.create(cfg);
  const gw = new Gateway(cfg, nif);
  const clients = new Set();
  /** User language (server setting) for error messages in API responses. */
  const L = () => gw.state.settings.lang;
  const publicState = () => JSON.stringify(gw.state, (k, v) => (k.startsWith('_') ? undefined : v));

  gw.on('change', () => {
    const msg = 'event: state\ndata: ' + publicState() + '\n\n';
    clients.forEach((res) => res.write(msg));
  });

  const send = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (d) => { n += d.length; if (n > 64 * 1024) { reject(I18n.err('err.tooBig')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { reject(I18n.err('err.badJson')); } });
    req.on('error', reject);
  });

  const ROUTES = {
    '/api/assign': (b) => gw.assign(b),
    '/api/identify': (b) => gw.identify(b.ip || undefined),
    '/api/disable': () => gw.disableBootp(),
    '/api/setip': (b) => gw.setIp(b),
    '/api/proxy/start': () => gw.proxyStart(),
    '/api/proxy/stop': () => gw.proxyStop('manual'),
    '/api/next': () => gw.next(),
    '/api/settings': (b) => gw.saveSettings(b),
    '/api/reservations': (b) => gw.setReservations(b.list),
    '/api/log/clear': () => gw.clearLog(),
    '/api/time': (b) => gw.setClock(b.now)
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, JSON.parse(publicState()));
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('event: state\ndata: ' + publicState() + '\n\n');
        clients.add(res);
        const ka = setInterval(() => res.write(': ka\n\n'), 20000);
        req.on('close', () => { clients.delete(res); clearInterval(ka); });
        return undefined;
      }
      if (req.method === 'POST' && ROUTES[url.pathname]) {
        // simple CSRF guard: custom header required (cross-origin cannot set it without a preflight, which we do not answer)
        if (req.headers['x-gw'] !== '1') return send(res, 403, { error: I18n.t(L(), 'err.noHeader') });
        const body = await readJson(req);
        await ROUTES[url.pathname](body);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        let p = decodeURIComponent(url.pathname);
        if (p === '/') p = '/index.html';
        const file = path.normalize(path.join(WEB, p));
        if (!file.startsWith(WEB + path.sep)) return send(res, 403, { error: I18n.t(L(), 'err.forbidden') });
        return fs.readFile(file, (err, data) => {
          if (err) return send(res, 404, { error: I18n.t(L(), 'err.notFound') });
          res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
          res.end(req.method === 'HEAD' ? undefined : data);
        });
      }
      return send(res, 405, { error: I18n.t(L(), 'err.method') });
    } catch (e) {
      return send(res, 400, { error: I18n.errText(L(), e) });
    }
  });

  server.on('error', (e) => { console.error('HTTP ' + cfg.http.host + ':' + cfg.http.port + ': ' + e.message); process.exit(1); });
  server.listen(cfg.http.port, cfg.http.host, async () => {
    console.log('Commissioning Gateway ' + VERSION + ' (' + cfg.platform + ') at http://' + cfg.http.host + ':' + cfg.http.port + '/');
    try { await gw.start(); } catch (e) { console.error('Start failed: ' + e.message); }
  });

  const stop = async () => { try { await gw.finishCurrent('serviceStopped'); } catch (e) { /* */ } process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

main().catch((e) => { console.error(e); process.exit(1); });
