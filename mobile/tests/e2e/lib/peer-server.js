'use strict';
// A LOCAL, throwaway PeerServer (the official `peer` package, resolved from tests/rtc/node_modules) on a fixed port, plus a TCP proxy
// in front of it so the harness can refuse / freeze / cut the signalling link of one phone (or of all phones).
// Adapted from tests/rtc/lib/server.js (not edited): fixed ports, control of ALL connections, kill + restart.
const http = require('http');
const net = require('net');
const path = require('path');

const RTC_DIR = path.resolve(__dirname, '..', '..', 'rtc');
const rtcRequire = (m) => require(require.resolve(m, { paths: [RTC_DIR] }));

async function startPeerServer({ port = 0, expire_timeout = 5000, alive_timeout = 90000 } = {}) {
  const { ExpressPeerServer } = rtcRequire('peer');
  const express = rtcRequire('express');
  const server = http.createServer();
  const app = ExpressPeerServer(server, { path: '/', key: 'peerjs', expire_timeout, alive_timeout, allow_discovery: true });
  const root = express();
  root.use('/', app);
  server.on('request', root);

  const clients = new Map();
  const log = []; // { t, src, dst, type }
  const connects = []; // { t, id } every time a client registers
  app.on('connection', (c) => {
    clients.set(c.getId(), c);
    connects.push({ t: Date.now(), id: c.getId() });
  });
  app.on('disconnect', (c) => {
    if (clients.get(c.getId()) === c) clients.delete(c.getId());
  });
  app.on('message', (c, m) => log.push({ t: Date.now(), src: c.getId(), dst: m.dst, type: m.type }));
  app.on('error', () => {});

  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(port, '127.0.0.1', res);
  });
  return {
    port: server.address().port,
    app,
    server,
    clients,
    log,
    connects,
    ids: () => Array.from(clients.keys()),
    /** server-side hard close of one client's websocket (the client sees the socket close) */
    killSocket(id) {
      const c = clients.get(id);
      const ws = c && c.getSocket();
      if (!ws) return false;
      ws.terminate();
      return true;
    },
    async close() {
      for (const c of clients.values()) {
        try {
          c.getSocket() && c.getSocket().terminate();
        } catch {
          /* ignore */
        }
      }
      await new Promise((r) => server.close(r));
      server.closeAllConnections && server.closeAllConnections();
    },
  };
}

/** TCP proxy: phones connect here, bytes are forwarded to the PeerServer. */
async function startProxy(targetPort, listenPort = 0) {
  const conns = []; // { id, client, upstream, frozen }
  let refusing = false;
  let frozenAll = false;
  const server = net.createServer((client) => {
    if (refusing) {
      // like a gateway whose upstream is down: the WebSocket upgrade is answered with 503
      client.once('data', () => client.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
      client.on('error', () => {});
      return;
    }
    const entry = { id: null, client, upstream: null, frozen: frozenAll, keepUpstream: false };
    conns.push(entry);
    const upstream = net.connect(targetPort, '127.0.0.1');
    entry.upstream = upstream;
    client.on('data', (d) => {
      if (!entry.id) {
        const m = /GET [^ ]*[?&]id=([^&\s]+)/.exec(d.toString('latin1'));
        if (m) entry.id = decodeURIComponent(m[1]);
      }
      if (entry.frozen) return; // swallowed: a dead link
      upstream.write(d);
    });
    upstream.on('data', (d) => {
      if (entry.frozen) return;
      client.write(d);
    });
    client.on('close', () => {
      if (!entry.keepUpstream) upstream.destroy();
    });
    upstream.on('close', () => client.destroy());
    client.on('error', () => {});
    upstream.on('error', () => {});
  });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(listenPort, '127.0.0.1', res);
  });
  const live = (id) => conns.filter((c) => (id == null || c.id === id) && !c.client.destroyed);
  return {
    port: server.address().port,
    connectionsFor: (id) => conns.filter((c) => c.id === id),
    liveCount: (id) => live(id).length,
    /** New connections are answered with 503 while true. Existing connections are not touched. */
    setRefuse(v) {
      refusing = !!v;
    },
    /** Destroy both sides of every connection (of one peer id, or of everybody). */
    killAll(id) {
      conns.filter((c) => id == null || c.id === id).forEach((c) => {
        c.client.destroy();
        c.upstream.destroy();
      });
    },
    /** Both directions go silent without any close (a dead network): this peer's CURRENT connections, new ones keep working. */
    freeze(id) {
      const l = live(id);
      l.forEach((c) => (c.frozen = true));
      return l.length;
    },
    /** Every current and future connection is swallowed (nothing reaches the PeerServer; no OFFER can pass). */
    freezeAll(v = true) {
      frozenAll = !!v;
      conns.forEach((c) => (c.frozen = frozenAll));
    },
    unfreeze(id) {
      conns.filter((c) => id == null || c.id === id).forEach((c) => (c.frozen = false));
    },
    async close() {
      conns.forEach((c) => {
        c.client.destroy();
        c.upstream.destroy();
      });
      await new Promise((r) => server.close(r));
    },
  };
}

module.exports = { startPeerServer, startProxy };
