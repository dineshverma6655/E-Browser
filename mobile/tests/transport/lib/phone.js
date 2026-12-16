'use strict';
// One simulated phone = one RtSocket (not the getSocket() singleton) + the same sign-in handshake / outbox that
// mobile/src/hooks/usePermanentP2P.ts performs.
const { loadSocketModule } = require('./bundle');
const { genIdentity, nowMs, until, sleep } = require('./util');

const EVENTS = [
  'connect', 'disconnect', 'registered', 'register-error', 'partner-status', 'pair-success', 'pair-error', 'unpaired',
  'incoming-call', 'call-accepted', 'call-declined', 'call-missed', 'call-ended', 'call-error', 'chat-message', 'chat-error',
  'messages-seen', 'reaction', 'message-deleted', 'chat-cleared', 'media-saved', 'screenshot-attempt', 'media-toggle',
  'call-history', 'replaced', 'photo-opened',
];

class Phone {
  /**
   * opts.mode  'hook' (default): emitReliable() like the app: sends only while signed in, otherwise keeps an outbox that is flushed on 'registered'
   *            'raw': every send goes straight to RtSocket.emit (tests RtSocket's own retry queue)
   * opts.autoSeen: emit messages-seen for every delivered chat-message like the visible chat screen does
   */
  static async create(name, apiUrl, opts = {}) {
    const mod = await loadSocketModule(apiUrl);
    return new Phone(name, mod, opts);
  }

  constructor(name, mod, opts = {}) {
    this.name = name;
    this.mod = mod;
    this.mode = opts.mode || 'hook';
    this.autoSeen = opts.autoSeen !== false;
    const ident = opts.identity || genIdentity();
    this.id = ident.id;
    this.secret = ident.secret;
    this.sock = new mod.RtSocket();
    this.events = []; // { i, t, name, data }
    this.registered = false;
    this.outbox = [];
    this.registerCount = 0;
    this.pendingSeen = [];
    this.hold = false; // true: do not sign in on 'connect' (phone deliberately offline)
    for (const ev of EVENTS) this.sock.on(ev, (data) => this._on(ev, data));
  }

  _on(name, data) {
    this.events.push({ i: this.events.length, t: nowMs(), name, data });
    if (name === 'connect') {
      if (this.hold) return;
      this.registerCount++;
      this.sock.emit('register-user', { userId: this.id, secret: this.secret });
    } else if (name === 'disconnect') {
      this.registered = false;
    } else if (name === 'registered') {
      this.registered = true;
      const pending = this.outbox.splice(0);
      pending.forEach(([e, p]) => this.sock.emit(e, p));
    } else if (name === 'chat-message' && this.autoSeen && data && typeof data.id === 'string') {
      this.pendingSeen.push(data.id);
      if (this.pendingSeen.length === 1)
        queueMicrotask(() => {
          const ids = this.pendingSeen.splice(0);
          if (ids.length) this.send('messages-seen', { ids });
        });
    } else if (name === 'replaced') {
      this.sock.disconnect();
    }
  }

  /** emitReliable() of the hook (mode 'hook') or a plain emit (mode 'raw'). */
  send(event, payload) {
    if (this.mode === 'raw') return this.sock.emit(event, payload);
    if (this.registered && this.sock.connected) return this.sock.emit(event, payload);
    this.outbox.push([event, payload]);
    if (this.outbox.length > 300) this.outbox.shift();
  }

  emit(event, payload, ack) {
    return ack ? this.sock.emit(event, payload, ack) : this.sock.emit(event, payload);
  }

  async start(timeout = 20000) {
    this.sock.connect();
    return this.waitFor('registered', { timeout });
  }

  stop() {
    // RtSocket.disconnect() does not stop a long poll that is already in flight: when it returns the socket raises a spurious 'connect'
    // (defect, see scenario 'disconnect() is final'). A stopped test phone must NOT sign in again because of that.
    this.hold = true;
    this.stopped = true;
    try {
      this.sock.disconnect();
    } catch {
      /* ignore */
    }
  }

  mark() {
    return this.events.length;
  }

  find(name, { since = 0, pred } = {}) {
    for (let i = since; i < this.events.length; i++) {
      const e = this.events[i];
      if (e.name === name && (!pred || pred(e.data, e))) return e;
    }
    return null;
  }

  all(name, { since = 0, pred } = {}) {
    return this.events.slice(since).filter((e) => e.name === name && (!pred || pred(e.data, e)));
  }

  async waitFor(name, { since = 0, pred, timeout = 15000 } = {}) {
    return until(() => this.find(name, { since, pred }), timeout, `${this.name} event '${name}'`);
  }

  /** Server-side view of what this phone believes (RtSocket internals, read only). */
  get internals() {
    const s = this.sock;
    return { partnerId: s.partnerId, partnerOnline: s.partnerOnline, registered: s.registered, connected: s.connected, failed: s.failed.length, wantOn: s.wantOn };
  }
}

module.exports = { Phone, EVENTS };
