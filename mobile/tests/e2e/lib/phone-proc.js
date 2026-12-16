'use strict';
// Orchestrator side of ONE simulated phone: a child process (dist/phone.cjs = the real hook + stubs) driven over IPC.
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const pids = require('./pids');
const { killTree, sleep } = require('./util');

const HERE = path.resolve(__dirname, '..');
const BUNDLE = path.join(HERE, 'dist', 'phone.cjs');
const LOGS = path.join(HERE, 'logs', 'phones');

// luma / audio frequency identify a phone in the frames the partner receives
const IDENT = { A: { luma: 70, freq: 440 }, B: { luma: 170, freq: 660 }, C: { luma: 120, freq: 550 } };

class WaitError extends Error {}

class PhoneProc {
  /**
   * @param name  'A' | 'B' | 'C'
   * @param o { dataDir, apiUrl, peer:{host,port,secure}, extraEnv, runTag }
   */
  constructor(name, o) {
    this.name = name;
    this.o = o;
    this.dataDir = o.dataDir;
    this.child = null;
    this.seq = 0;
    this.pending = new Map();
    this.starts = 0;
    this.exited = null;
    this.events = [];
  }

  get alive() {
    return Boolean(this.child) && this.exited === null;
  }
  get kvFile() {
    return path.join(this.dataDir, 'kv.json');
  }
  kv() {
    try {
      return JSON.parse(fs.readFileSync(this.kvFile, 'utf8'));
    } catch {
      return {};
    }
  }
  get myId() {
    return this.id;
  }

  async start({ timeout = 20000 } = {}) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(LOGS, { recursive: true });
    this.starts++;
    const logFile = path.join(LOGS, `${this.o.runTag || 'run'}-${this.name}-${this.starts}.log`);
    this.logFile = logFile;
    const out = fs.createWriteStream(logFile);
    const ident = IDENT[this.name] || IDENT.C;
    this.exited = null;
    const child = fork(BUNDLE, [], {
      silent: true,
      execArgv: ['--disable-warning=ExperimentalWarning', '--enable-source-maps'],
      env: {
        ...process.env,
        EB_DATA_DIR: this.dataDir,
        EB_NAME: this.name,
        EB_LUMA: String(ident.luma),
        EB_FREQ: String(ident.freq),
        EXPO_PUBLIC_API_URL: this.o.apiUrl,
        EXPO_PUBLIC_SECRET_CODE: 'test',
        EXPO_PUBLIC_PEER_HOST: this.o.peer.host,
        EXPO_PUBLIC_PEER_PORT: String(this.o.peer.port),
        EXPO_PUBLIC_PEER_SECURE: String(this.o.peer.secure),
        ...(this.o.extraEnv || {}),
      },
    });
    this.child = child;
    pids.addPhone(child.pid, `${this.name}#${this.starts}`);
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    const ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`phone ${this.name} did not start within ${timeout} ms; see ${logFile}`)), timeout);
      child.on('message', (m) => {
        if (m && m.event === 'ready') {
          clearTimeout(t);
          resolve(m);
        } else if (m && typeof m.id === 'number') {
          const p = this.pending.get(m.id);
          if (p) {
            this.pending.delete(m.id);
            m.ok ? p.resolve(m.result) : p.reject(new Error(`[${this.name}] ${m.error}`));
          }
        } else if (m && m.event) this.events.push(m);
      });
      child.on('exit', (code, sig) => {
        clearTimeout(t);
        this.exited = { code, sig };
        pids.removePhone(child.pid);
        for (const p of this.pending.values()) p.reject(new Error(`phone ${this.name} exited (code ${code}, signal ${sig})`));
        this.pending.clear();
        reject(new Error(`phone ${this.name} exited before it was ready (code ${code}); see ${logFile}`));
      });
    });
    await ready;
    let st = await this.state();
    // The identity is derived from the Android ID (async), so it can appear a moment after the hook mounted.
    for (let i = 0; i < 100 && !st.myId; i++) {
      await new Promise((r) => setTimeout(r, 100));
      st = await this.state();
    }
    this.id = st.myId;
    return this;
  }

  send(op, payload = {}, timeout = 30000) {
    if (!this.alive) return Promise.reject(new Error(`phone ${this.name} is not running`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`[${this.name}] op ${op} timed out after ${timeout} ms`));
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      try {
        this.child.send({ id, op, ...payload });
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(t);
        reject(e);
      }
    });
  }

  // ---- hook API ----
  /** Call a function returned by the hook (like the UI does). Resolves with its return value (awaits promises). */
  async call(fn, ...args) {
    const r = await this.send('call', { fn, args }, 60000);
    return r.value;
  }
  /** Call without waiting for the returned promise (sendVideo, startCall ...). Returns a key for result(). */
  async callDetached(fn, ...args) {
    return (await this.send('call', { fn, args, detach: true })).detached;
  }
  result(key) {
    return this.send('result', { key });
  }
  async waitResult(key, timeout = 60000) {
    const t0 = Date.now();
    for (;;) {
      const r = await this.result(key);
      if (r && r.done) return r;
      if (Date.now() - t0 > timeout) throw new Error(`[${this.name}] detached call ${key} did not finish in ${timeout} ms`);
      await sleep(25);
    }
  }
  state() {
    return this.send('state');
  }
  /** Wait inside the phone until `expr(s, h, e)` is truthy (s = state snapshot). Throws WaitError on timeout. */
  async wait(expr, timeout = 15000, label) {
    const r = await this.send('wait', { expr, timeout }, timeout + 10000);
    if (!r.ok) {
      const e = new WaitError(`[${this.name}] ${label ? label + ': ' : ''}${r.error} | state ${JSON.stringify(r.state)}`);
      e.state = r.state;
      throw e;
    }
    return r;
  }
  /** Like wait() but resolves with null instead of throwing. */
  async tryWait(expr, timeout = 15000) {
    const r = await this.send('wait', { expr, timeout }, timeout + 10000);
    return r.ok ? r : null;
  }
  appState(value) {
    return this.send('appState', { value });
  }
  net(state) {
    return this.send('net', { state });
  }
  gum(patch) {
    return this.send('gum', { patch });
  }
  /** Fake Firebase on this phone: push({ fail }) / push({ token }) (see client.src.js). */
  push(o) {
    return this.send('push', o);
  }
  perms(o) {
    return this.send('perms', o);
  }
  /** Progress values (0..1) the bubble of message `msgId` showed. (NB: never put an `id` field in a payload: it is the request id.) */
  progress(msgId) {
    return this.send('progress', { msgId });
  }
  /** App start: ask for the permissions the app needs (once per install). api = Android API level of this phone. */
  startupPerms(api) {
    return this.send('startupPerms', { api });
  }
  rec(o = {}) {
    return this.send('rec', o).then((r) => r.rec);
  }
  timeline(o = {}) {
    return this.send('timeline', o);
  }
  control(fn, ...args) {
    return this.send('control', { fn, args });
  }
  socketInfo() {
    return this.send('socketInfo');
  }
  makeFile(name, size, seed, type) {
    return this.send('makeFile', { name, size, seed, type }, 60000);
  }
  fileInfo(uris) {
    return this.send('fileInfo', { uris: [].concat(uris) }, 60000);
  }
  sql(sql, params) {
    return this.send('sql', { sql, params }).then((r) => r.rows);
  }
  consoleLines(since = 0) {
    return this.send('console', { since });
  }
  errors() {
    return this.send('errors');
  }
  lib(fn, ...args) {
    return this.send('lib', { fn, args }, 60000);
  }

  // ---- process control ----
  /** The app is swiped away / crashes: no goodbye to the server, sockets just vanish. */
  async kill() {
    if (!this.child) return;
    const c = this.child;
    if (this.exited === null) {
      const done = new Promise((r) => c.once('exit', r));
      killTree(c.pid);
      await Promise.race([done, sleep(3000)]);
    }
  }
  /** The app is closed cleanly (unmounted). */
  async stop() {
    if (!this.alive) return;
    try {
      await this.send('exit', { graceful: true }, 5000);
    } catch {
      /* exiting */
    }
    await this.kill();
  }
  /** kill (hard) + start again with the SAME data dir. */
  async restart({ graceful = false } = {}) {
    if (graceful) await this.stop();
    else await this.kill();
    await this.start();
    return this;
  }
}

module.exports = { PhoneProc, WaitError, IDENT };
