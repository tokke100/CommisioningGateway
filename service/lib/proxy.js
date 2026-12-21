'use strict';
/**
 * TCP pass-through port: listens on the wifi address (wlan0) and forwards connections 1:1 to a single target (device on eth0).
 * No IP routing: only these ports, only this target, only while it is enabled.
 */
const net = require('net');
const I18n = require('../../web/js/i18n.js');

/**
 * @param {{listenHost:string, target:string, localAddress?:string, ports:Array<[number, number]>, lang?:string, onLog?:(t:string)=>void}} o
 * @returns {Promise<{stop:()=>void, ports:Array<[number, number]>}>}
 */
async function start(o) {
  const servers = [], sockets = new Set();
  const log = o.onLog || (() => {});
  for (const [lp, tp] of o.ports) {
    const srv = net.createServer((client) => {
      sockets.add(client);
      const up = net.createConnection({ host: o.target, port: tp, localAddress: o.localAddress || undefined });
      sockets.add(up);
      const close = () => { client.destroy(); up.destroy(); sockets.delete(client); sockets.delete(up); };
      client.on('error', close); up.on('error', (e) => { log(I18n.t(o.lang, 'log.proxyConn', { lp, target: o.target, tp, err: e.message })); close(); });
      client.on('close', close); up.on('close', close);
      client.pipe(up); up.pipe(client);
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(lp, o.listenHost, () => { srv.removeListener('error', reject); resolve(); });
    }).catch((e) => { servers.forEach((s) => s.close()); throw I18n.err('err.portOpen', { port: lp, err: e.message }); });
    servers.push(srv);
  }
  return {
    ports: o.ports,
    stop() { servers.forEach((s) => s.close()); sockets.forEach((s) => s.destroy()); sockets.clear(); }
  };
}

module.exports = { start };
