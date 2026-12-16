'use strict';
// A LOCAL, throwaway PeerServer (the official `peer` package), plus a TCP proxy in front of it so the harness can simulate a
// half-open / frozen network link that the server does not notice.
const http = require('http');
const net = require('net');
const { ExpressPeerServer } = require('peer');

async function startPeerServer({ expire_timeout = 5000, alive_timeout = 90000 } = {}) {
  const server = http.createServer();
  const app = ExpressPeerServer(server, { path: '/', key: 'peerjs', expire_timeout, alive_timeout, allow_discovery: true });
  // ExpressPeerServer only initialises once it is mounted on an express app
  const express = require('express');
  const root = express();
  root.use('/', app);
  server.on('request', root);

  const clients = new Map(); // id -> IClient
  const log = []; // server-side message log: {t, dir:'in', src, dst, type}
  app.on('connection', (c) => clients.set(c.getId(), c));
  app.on('disconnect', (c) => {
    if (clients.get(c.getId()) === c) clients.delete(c.getId());
  });
  app.on('message', (c, m) => log.push({ t: Date.now(), src: c.getId(), dst: m.dst, type: m.type }));
  app.on('error', () => {});

  await new Promise((res, rej) => server.listen(0, '127.0.0.1', (e) => (e ? rej(e) : res())));
  const port = server.address().port;
  return {
    port,
    app,
    server,
    clients,
    log,
    /** registered ids on the server */
    ids: () => Array.from(clients.keys()),
    /** server-side hard close of one client's websocket */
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

/** TCP proxy: clients connect here, bytes are forwarded to the PeerServer. Per-websocket control by peer id. */
async function startProxy(targetPort) {
  const conns = []; // {id, client, upstream, frozen}
  let refusing = false;
  const server = net.createServer((client) => {
    if (refusing) {
      // like a gateway whose upstream is down: answer the WebSocket upgrade with 503
      client.once('data', () => client.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
      client.on('error', () => {});
      return;
    }
    const entry = { id: null, client, upstream: null, frozen: false, buffered: [] };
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
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const live = (id) => conns.filter((c) => c.id === id && !c.client.destroyed);
  return {
    port: server.address().port,
    connectionsFor: (id) => conns.filter((c) => c.id === id),
    /** The client's TCP link dies (RST), but the server is NEVER told: its socket for this peer stays "open" (half-open). */
    dropClientKeepUpstream(id) {
      const l = live(id);
      l.forEach((c) => {
        c.keepUpstream = true;
        c.client.destroy();
      });
      return l.length;
    },
    /** New connections are reset immediately (server down) while true. */
    setRefuse(v) {
      refusing = !!v;
    },
    /** Destroy both sides of every connection of this peer id (clean up after freeze/half-open tests). */
    killAll(id) {
      conns.filter((c) => c.id === id).forEach((c) => {
        c.client.destroy();
        c.upstream.destroy();
      });
    },
    /** Both directions go silent without any close (a dead network). */
    freeze(id) {
      const l = live(id);
      l.forEach((c) => (c.frozen = true));
      return l.length;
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
