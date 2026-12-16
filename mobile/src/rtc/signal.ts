// Signalling over the public PeerServer cloud (the same `0.peerjs.com` service the web app's PeerJS client uses).
// This is a small, self-contained implementation of the PeerServer WebSocket protocol:
//   client -> server : HEARTBEAT every 5 s, and OFFER / ANSWER / CANDIDATE messages addressed to `dst`
//   server -> client : OPEN, ERROR, ID-TAKEN, INVALID-KEY, LEAVE, EXPIRE, and OFFER / ANSWER / CANDIDATE from `src`
// Peer ids are the app's permanent ids (P2P-XXXXXX), exactly like the web app.

export type SignalMessage = { type: string; src?: string; dst?: string; payload?: any };

type Listener = (...args: any[]) => void;

export class Emitter {
  private handlers = new Map<string, Set<Listener>>();
  on(event: string, fn: Listener) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn?: Listener) {
    if (!fn) this.handlers.delete(event);
    else this.handlers.get(event)?.delete(fn);
    return this;
  }
  once(event: string, fn: Listener) {
    const wrap = (...a: any[]) => {
      this.off(event, wrap);
      fn(...a);
    };
    return this.on(event, wrap);
  }
  protected emit(event: string, ...args: any[]) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(...args);
      } catch (e) {
        console.warn(`[signal] handler for "${event}" failed`, e);
      }
    }
  }
  removeAllListeners() {
    this.handlers.clear();
  }
}

// The public PeerServer cloud, exactly like the web app. A self-hosted PeerServer can be used instead (and is, in the tests):
//   EXPO_PUBLIC_PEER_HOST / EXPO_PUBLIC_PEER_PORT / EXPO_PUBLIC_PEER_SECURE ('false' = plain ws://)
const HOST = process.env.EXPO_PUBLIC_PEER_HOST || '0.peerjs.com';
const PORT = Number(process.env.EXPO_PUBLIC_PEER_PORT) || 443;
const SECURE = process.env.EXPO_PUBLIC_PEER_SECURE !== 'false';
const KEY = 'peerjs';
const PING_MS = 5000;
const VERSION = '1.5.5';

export class SignalSocket extends Emitter {
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private disconnected = true;
  private queue: SignalMessage[] = [];
  private id = '';
  private token = '';
  private hadOpen = false;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  /** Lets the owner say whether a connection id is still alive (queued messages for dead connections are dropped). */
  alive: (connectionId: string) => boolean = () => true;

  start(id: string, token: string) {
    this.id = id;
    this.token = token;
    if (this.ws || !this.disconnected) return;
    const url = `${SECURE ? 'wss' : 'ws'}://${HOST}:${PORT}/peerjs?key=${KEY}&id=${encodeURIComponent(id)}&token=${token}&version=${VERSION}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.emit('error', e);
      return;
    }
    this.ws = ws;
    this.disconnected = false;

    ws.onmessage = (ev) => {
      let data: SignalMessage;
      try {
        data = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (this.openTimer) {
        clearTimeout(this.openTimer);
        this.openTimer = null;
      }
      if (data.type === 'OPEN') this.hadOpen = true;
      this.emit('message', data);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // an old socket closing after a reconnect
      this.cleanup();
      this.emit('disconnected');
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.flush();
      this.schedulePing();
      // The server sends OPEN only for a NEW registration. After a network switch we come back with the same id and token and
      // are simply re-attached, with no OPEN: treat a quiet, accepted socket as open (ID-TAKEN / ERROR arrive at once if not).
      if (this.hadOpen) {
        if (this.openTimer) clearTimeout(this.openTimer);
        this.openTimer = setTimeout(() => {
          this.openTimer = null;
          if (this.ws === ws && ws.readyState === 1) this.emit('message', { type: 'OPEN' });
        }, 1000);
      }
    };
  }

  private schedulePing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.sendRaw({ type: 'HEARTBEAT' }), PING_MS);
  }

  private cleanup() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.disconnected = true;
    if (ws) {
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.onopen = null;
    }
  }

  private flush() {
    const q = this.queue.splice(0);
    q.forEach((m) => {
      const cid = m.payload && m.payload.connectionId;
      if (cid && !this.alive(cid)) return; // that connection was closed while it was waiting
      this.send(m);
    });
  }

  private sendRaw(m: SignalMessage): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 /* OPEN */) return false;
    try {
      ws.send(JSON.stringify(m));
      return true;
    } catch {
      return false;
    }
  }

  send(m: SignalMessage) {
    if (this.disconnected) return; // nothing to send it on; the peer will reconnect and re-dial
    if (!this.sendRaw(m)) this.queue.push(m);
  }

  get isOpen() {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  close() {
    if (this.disconnected) return;
    const ws = this.ws;
    this.cleanup();
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }
}
