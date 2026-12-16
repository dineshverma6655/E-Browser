'use strict';
const crypto = require('crypto');
const assert = require('assert');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf)).digest('hex');
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const randomPeerId = () => 'P2P-' + Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');

class TimeoutError extends Error {}

class Ctx {
  constructor(id, title, env, opts = {}) {
    this.id = id;
    this.title = title;
    this.env = env;
    this.checks = [];
    this.metrics = {};
    this.notes = [];
    this.warnings = [];
    this.cleanups = [];
    this.t0 = Date.now();
    this.verbose = !!opts.verbose;
    this.defects = []; // short ids of real app defects this scenario's failing checks evidence
  }
  log(...a) {
    if (this.verbose) console.log(`  [${this.id} +${((Date.now() - this.t0) / 1000).toFixed(2)}s]`, ...a);
  }
  check(name, cond, detail) {
    const pass = !!cond;
    this.checks.push({ name, pass, detail: detail === undefined ? '' : String(detail) });
    if (!pass) this.log('CHECK FAILED:', name, detail === undefined ? '' : detail);
    return pass;
  }
  /** Like check() but a failure aborts the scenario (later steps depend on it). */
  require(name, cond, detail) {
    if (!this.check(name, cond, detail)) throw new Error('required check failed: ' + name + (detail ? ' (' + detail + ')' : ''));
  }
  metric(name, value, unit = '') {
    this.metrics[name] = unit ? `${typeof value === 'number' ? round(value) : value} ${unit}` : typeof value === 'number' ? round(value) : value;
  }
  note(s) {
    this.notes.push(s);
  }
  onCleanup(fn) {
    this.cleanups.push(fn);
  }
  /** Poll until fn() is truthy. Resolves with the elapsed ms; rejects with TimeoutError. */
  async waitFor(fn, timeoutMs, label) {
    const t = Date.now();
    for (;;) {
      let v;
      try {
        v = fn();
      } catch {
        v = false;
      }
      if (v) return Date.now() - t;
      if (Date.now() - t > timeoutMs) throw new TimeoutError(`timeout after ${timeoutMs} ms waiting for ${label || 'condition'}`);
      await sleep(15);
    }
  }
  /** waitFor that records a check instead of throwing; resolves to elapsed ms or -1. */
  async tryWait(name, fn, timeoutMs) {
    try {
      const ms = await this.waitFor(fn, timeoutMs, name);
      this.check(name, true, `${ms} ms`);
      return ms;
    } catch (e) {
      this.check(name, false, e.message);
      return -1;
    }
  }
  /** Promise for the next `event` on an app Emitter, armed immediately. */
  armed(emitter, event, timeoutMs, label) {
    const t = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new TimeoutError(`timeout after ${timeoutMs} ms waiting for '${event}' ${label || ''}`)), timeoutMs);
      emitter.once(event, (...args) => {
        clearTimeout(timer);
        resolve({ args, ms: Date.now() - t });
      });
    });
  }
  async runCleanups() {
    for (const fn of this.cleanups.reverse()) {
      try {
        await fn();
      } catch {
        /* ignore */
      }
    }
  }
}

function round(n) {
  return Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 100) / 100;
}

/** Records every event of an app Emitter with timestamps. */
function record(emitter, names) {
  const rec = { events: [], t0: Date.now() };
  for (const n of names) emitter.on(n, (...a) => rec.events.push({ n, t: Date.now() - rec.t0, a }));
  rec.count = (n) => rec.events.filter((e) => e.n === n).length;
  rec.first = (n) => rec.events.find((e) => e.n === n);
  rec.names = () => rec.events.map((e) => e.n + '@' + e.t);
  return rec;
}

/** Installs a spy on the global WebSocket so the signalling traffic (types only) can be inspected. */
function installWsSpy() {
  const NativeWS = globalThis.WebSocket;
  const log = [];
  globalThis.WebSocket = class SpyWS extends NativeWS {
    constructor(url, ...rest) {
      super(url, ...rest);
      const u = new URL(url);
      this.__id = u.searchParams.get('id');
      this.__seq = log.filter((l) => l.dir === 'new' && l.id === this.__id).length + 1;
      this.__url = url;
      log.push({ t: Date.now(), id: this.__id, dir: 'new', url, seq: this.__seq });
      this.addEventListener('open', () => log.push({ t: Date.now(), id: this.__id, dir: 'open', seq: this.__seq }));
      let closed = false;
      this.addEventListener('close', (e) => {
        closed = true;
        log.push({ t: Date.now(), id: this.__id, dir: 'close', seq: this.__seq, code: e.code });
      });
      // Node's undici WebSocket fires 'error' but NEVER 'close' when the handshake fails (readyState stays CONNECTING).
      // Browsers and react-native (OkHttp onFailure) fire error THEN close, and signal.ts relies on that ("onclose follows").
      this.addEventListener('error', () => {
        setTimeout(() => {
          if (closed || this.readyState === 1 || this.readyState === 3) return;
          const ev = new Event('close');
          ev.code = 1006;
          ev.wasClean = false;
          this.dispatchEvent(ev);
        }, 10);
      });
      this.addEventListener('message', (e) => {
        try {
          const m = JSON.parse(String(e.data));
          log.push({ t: Date.now(), id: this.__id, dir: 'in', type: m.type, src: m.src, seq: this.__seq });
        } catch {
          /* ignore */
        }
      });
    }
    send(d) {
      try {
        const m = JSON.parse(d);
        log.push({ t: Date.now(), id: this.__id, dir: 'out', type: m.type, dst: m.dst, seq: this.__seq });
      } catch {
        /* ignore */
      }
      return super.send(d);
    }
  };
  return log;
}

/** Collects console.warn / console.error output of the app code during a scenario. */
function captureConsole() {
  const orig = { warn: console.warn, error: console.error };
  const lines = [];
  const fmt = (a) => a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.warn = (...a) => lines.push('warn: ' + fmt(a));
  console.error = (...a) => lines.push('error: ' + fmt(a));
  return {
    lines,
    restore() {
      console.warn = orig.warn;
      console.error = orig.error;
    },
  };
}

module.exports = { sleep, sha256, randomPeerId, Ctx, record, installWsSpy, captureConsole, TimeoutError, assert };
