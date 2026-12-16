'use strict';
// Latency / fault proxy in front of the backend (plain node:http).
//   profile: { delayMs, jitterMs, dropBefore, failAfter }
//     delayMs +- jitterMs : latency added to every request, round trip (half before forwarding, half before answering)
//     dropBefore          : probability the connection is destroyed BEFORE the request is forwarded (server never sees it)
//     failAfter           : probability the connection is destroyed AFTER the server answered (server did the work, client gets nothing)
//   blackout(ms, mode)    : for ms every request fails ('fail': connection destroyed at once, 'hang': held until the blackout is over,
//                           then destroyed - like a dead link whose TCP connections finally reset). Requests that were already forwarded
//                           and whose answer is ready during the blackout are lost too.
const http = require('http');
const { sleep } = require('./util');

class FaultProxy {
  constructor({ listenPort, targetPort, targetHost = '127.0.0.1' }) {
    this.listenPort = listenPort;
    this.targetPort = targetPort;
    this.targetHost = targetHost;
    this.profile = { delayMs: 0, jitterMs: 0, dropBefore: 0, failAfter: 0 };
    this.blackoutUntil = 0;
    this.blackoutMode = 'fail';
    this.held = new Set();
    this.log = []; // { t, event, outcome, status, ms }
    this.agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.keepAliveTimeout = 30000;
    this.sockets = new Set();
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
  }
  get url() {
    return `http://127.0.0.1:${this.listenPort}`;
  }
  start() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.listenPort, '127.0.0.1', resolve);
    });
  }
  async stop() {
    this.releaseHeld();
    for (const s of this.sockets) s.destroy();
    this.agent.destroy();
    await new Promise((r) => this.server.close(() => r()));
  }
  setProfile(p) {
    this.profile = { delayMs: 0, jitterMs: 0, dropBefore: 0, failAfter: 0, ...(p || {}) };
  }
  reset() {
    this.setProfile(null);
    this.blackoutUntil = 0;
    this.releaseHeld();
    this.log = [];
  }
  blackout(ms, mode = 'fail') {
    this.blackoutUntil = Date.now() + ms;
    this.blackoutMode = mode;
    setTimeout(() => this.releaseHeld(), ms + 5);
    return this;
  }
  inBlackout() {
    return Date.now() < this.blackoutUntil;
  }
  releaseHeld() {
    for (const res of this.held) res.socket && res.socket.destroy();
    this.held.clear();
  }
  count(filter = () => true, sinceMs = 0) {
    return this.log.filter((l) => l.t >= sinceMs && filter(l)).length;
  }
  summary() {
    const by = {};
    for (const l of this.log) {
      const k = `${l.event}:${l.outcome}`;
      by[k] = (by[k] || 0) + 1;
    }
    return by;
  }

  lat() {
    const { delayMs, jitterMs } = this.profile;
    return Math.max(0, delayMs + (Math.random() * 2 - 1) * jitterMs);
  }

  handle(req, res) {
    const t = Date.now();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', () => {});
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let event = req.method + ' ' + req.url.split('?')[0];
      if (body.length && req.url.startsWith('/api/rt')) {
        try {
          event = JSON.parse(body.toString('utf8')).event || event;
          if (event === 'heartbeat') {
            const p = JSON.parse(body.toString('utf8')).payload;
            if (!p || !p.wait) event = 'heartbeat(short)';
          }
        } catch {
          /* keep default */
        }
      }
      const rec = { t, event, outcome: 'ok', status: 0, ms: 0 };
      this.log.push(rec);
      const finish = (outcome) => {
        rec.outcome = outcome;
        rec.ms = Date.now() - t;
      };
      const lose = (outcome, hold) => {
        finish(outcome);
        if (hold) {
          this.held.add(res);
          res.on('close', () => this.held.delete(res));
        } else res.socket && res.socket.destroy();
      };
      let closed = false;
      res.on('close', () => (closed = true));

      if (this.inBlackout()) return lose('blackout', this.blackoutMode === 'hang');
      if (Math.random() < this.profile.dropBefore) return lose('drop-before', false);
      const wait = this.lat() / 2;
      if (wait) await sleep(wait);
      if (closed) return finish('client-gone');

      const up = http.request(
        { host: this.targetHost, port: this.targetPort, path: req.url, method: req.method, headers: { ...req.headers, connection: 'keep-alive' }, agent: this.agent },
        (ur) => {
          const parts = [];
          ur.on('data', (c) => parts.push(c));
          ur.on('end', async () => {
            const buf = Buffer.concat(parts);
            rec.status = ur.statusCode;
            if (this.inBlackout()) return lose('blackout', this.blackoutMode === 'hang');
            if (Math.random() < this.profile.failAfter) return lose('fail-after', false);
            const w2 = this.lat() / 2;
            if (w2) await sleep(w2);
            if (closed) return finish('client-gone');
            if (this.inBlackout()) return lose('blackout', this.blackoutMode === 'hang');
            const headers = { ...ur.headers };
            delete headers['transfer-encoding'];
            headers['content-length'] = buf.length;
            res.writeHead(ur.statusCode, headers);
            res.end(buf);
            finish('ok');
          });
          ur.on('error', () => lose('upstream-error', false));
        }
      );
      up.on('error', () => lose('upstream-error', false));
      up.end(body);
    });
  }
}

module.exports = { FaultProxy };
