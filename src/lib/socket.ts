// Realtime client for a serverless backend (Vercel).
//
// There is no long-lived server any more, so this object imitates the small part of the socket.io client API the app
// uses (on / off / emit / timeout().emit / connect / disconnect / connected):
//   - emit()  -> one HTTP request to /api/rt (the answer carries the events the old server would have sent back)
//   - events from the OTHER person arrive through Pusher Channels (a private channel only this device may join)
//   - a heartbeat keeps the user "online" and lets a device catch up on anything it missed (calls, messages, partner status)
// If the Pusher keys are not configured it still works, only slower: the heartbeat then runs every few seconds.
import Pusher from 'pusher-js';

type Handler = (...args: any[]) => void;
type Reply = { ack?: any; events?: Array<[string, any]>; more?: boolean } | null;

const PUSHER_KEY = process.env.NEXT_PUBLIC_PUSHER_KEY || '';
const PUSHER_CLUSTER = process.env.NEXT_PUBLIC_PUSHER_CLUSTER || '';
const HEARTBEAT_MS = PUSHER_KEY ? 20_000 : 5_000;
const CALL_HEARTBEAT_MS = 4_000; // ringing / in a call: notice a missed or ended call quickly
const NO_RETRY = new Set(['start-call', 'pair-with-partner', 'heartbeat']); // not safe to repeat blindly
// Actions that must never be lost: if the request fails (network gone for a moment) they wait and are sent again as soon as the
// server answers. The server treats every one of them as repeatable (same message id = stored once).
const RETRY_EVENTS = new Set(['chat-message', 'messages-seen', 'delete-message', 'reaction', 'media-toggle', 'media-saved', 'screenshot-attempt', 'photo-opened', 'ack-events', 'clear-chat']);
// These keep the order the person did them in (one after the other), so message 2 can never overtake message 1.
const ORDERED_EVENTS = new Set(['chat-message', 'delete-message', 'reaction', 'clear-chat']);
const CALL_START = ['incoming-call', 'call-accepted'];
const CALL_END = ['call-ended', 'call-missed', 'call-declined'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const trim = (s: Set<string>, max = 600) => {
  if (s.size > max) Array.from(s).slice(0, s.size - max).forEach((x) => s.delete(x));
};

class RtSocket {
  connected = false;
  private listeners = new Map<string, Set<Handler>>();
  private creds: { userId: string; secret: string } | null = null;
  private sessionId = `s-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  private pusher: Pusher | null = null;
  private channelName: string | null = null;
  private registered = false;
  private hbTimer: ReturnType<typeof setTimeout> | null = null;
  private hbFailures = 0;
  private callMode = false;
  private beating = false; // a heartbeat request is in flight
  private stamp = ''; // fingerprint of the server state this device last saw (long polling)
  private lastBeatOk = true;
  private wantOn = false; // the app asked to be connected (connect() called, disconnect() not)
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private callGuard = 0; // until then, "no call on the server" may just mean the start-call request is still in flight
  private partnerId: string | null = null;
  private partnerOnline: boolean | null = null;
  private lastCallId: string | null = null;
  private delivered = new Set<string>(); // chat message ids already handed to the app
  private seenCall = new Set<string>(); // call events already handed to the app (Pusher and the heartbeat can both report one)
  private failed: Array<[string, any]> = []; // RETRY_EVENTS whose request did not get through
  private flushing = false;
  private chain: Promise<unknown> = Promise.resolve(); // keeps ORDERED_EVENTS in order
  private ackIds: string[] = []; // queued partner events (see dispatch) waiting to be confirmed to the server
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private evSeen = new Set<string>(); // queued partner events already handed to the app
  private pollAbort: AbortController | null = null; // the long poll in flight, so waking the app can cut it short
  private pollKicked = false;
  private registerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    if (typeof window === 'undefined') return;
    // The page is going away: tell the server right now so the partner sees "offline" at once (best effort).
    window.addEventListener('pagehide', () => {
      if (!this.registered || !this.creds) return;
      try {
        navigator.sendBeacon('/api/rt', this.body('bye', {}));
      } catch {
        /* ignore */
      }
    });
    // Back in front (or network back): catch up immediately instead of waiting for the next heartbeat.
    const wake = () => {
      if (document.visibilityState === 'visible') this.kick();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('online', wake);
  }

  // ---- socket.io style API ----
  on(event: string, fn: Handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
    return this;
  }

  off(event: string, fn?: Handler) {
    if (!fn) this.listeners.delete(event);
    else this.listeners.get(event)?.delete(fn);
    return this;
  }

  emit(event: string, ...args: any[]) {
    const ack = typeof args[args.length - 1] === 'function' ? (args.pop() as Handler) : undefined;
    if (event === 'start-call') {
      this.callGuard = Date.now() + 8000;
      this.setCallMode(true); // watch the call closely: a missed call must show up within seconds
    }
    const go = () => this.run(event, args[0]).then((res) => ack && ack(res ? res.ack : undefined));
    if (ORDERED_EVENTS.has(event)) this.chain = this.chain.then(go, go);
    else go();
    return this;
  }

  timeout(ms: number) {
    return {
      emit: (event: string, payload: any, cb: (err: Error | null, res?: any) => void) => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) {
            done = true;
            cb(new Error('timeout'));
          }
        }, ms);
        this.run(event, payload).then((res) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          if (res) cb(null, res.ack);
          else cb(new Error('network'));
        });
      },
    };
  }

  connect() {
    this.wantOn = true;
    if (!PUSHER_KEY) {
      // No Pusher: "connected" simply means the page can reach the server.
      setTimeout(() => this.setConnected(true), 0);
      return this;
    }
    if (!this.pusher) {
      this.pusher = new Pusher(PUSHER_KEY, {
        cluster: PUSHER_CLUSTER,
        channelAuthorization: {
          endpoint: '/api/rt/auth',
          transport: 'ajax',
          headersProvider: () => ({ 'x-uid': this.creds?.userId || '', 'x-secret': this.creds?.secret || '' }),
        },
      });
      this.pusher.connection.bind('state_change', ({ current }: { current: string }) => {
        if (current === 'connected') this.setConnected(true);
        else if (this.connected) this.setConnected(false);
      });
    } else {
      this.pusher.connect();
    }
    if (this.pusher.connection.state === 'connected') setTimeout(() => this.setConnected(true), 0);
    return this;
  }

  disconnect() {
    this.wantOn = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.stopHeartbeat();
    this.registered = false;
    this.pusher?.disconnect();
    this.setConnected(false);
    return this;
  }

  // ---- internals ----
  private setConnected(v: boolean) {
    if (this.connected === v) return;
    this.connected = v;
    if (!v) {
      this.registered = false;
      this.stopHeartbeat();
    }
    this.dispatch(v ? 'connect' : 'disconnect');
    // Without Pusher nothing reconnects by itself: after a network blip the app used to stay "connecting" until it was
    // reopened. Keep trying until the server answers again (Pusher's own client does this when Pusher is configured).
    if (!v && this.wantOn && !PUSHER_KEY) this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wantOn && !this.connected) this.connect();
    }, 3000);
  }

  private body(event: string, payload: any) {
    const c = this.creds!;
    return JSON.stringify({ userId: c.userId, secret: c.secret, sessionId: this.sessionId, event, payload });
  }

  private async request(event: string, payload: any): Promise<Reply> {
    if (event === 'register-user' && payload) this.creds = { userId: payload.userId, secret: payload.secret };
    if (!this.creds) return null;
    const body = this.body(event, payload);
    const tries = NO_RETRY.has(event) ? 1 : 3;
    const long = event === 'heartbeat' && Boolean(payload && payload.wait);
    for (let i = 0; i < tries; i++) {
      // A request frozen by the phone (or a dead connection that never answers) must not block the loop or the send queue.
      const ctl = new AbortController();
      const limit = setTimeout(() => ctl.abort(), long ? 20_000 : body.length > 200_000 ? 60_000 : 20_000);
      if (long) this.pollAbort = ctl;
      try {
        const r = await fetch('/api/rt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: !long && body.length < 60_000,
          cache: 'no-store',
          signal: ctl.signal,
        });
        if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as Reply;
      } catch {
        if (long && this.pollKicked) return null; // cut short on purpose: no retry, no sleep
        if (i < tries - 1) await sleep(700 * (i + 1));
      } finally {
        clearTimeout(limit);
        if (long && this.pollAbort === ctl) this.pollAbort = null;
      }
    }
    return null;
  }

  // Wait (at most `ms`) until the server has accepted this device's sign-in.
  private async untilRegistered(ms: number) {
    const end = Date.now() + ms;
    while (!this.registered && Date.now() < end) await sleep(100);
    return this.registered;
  }

  // Sign-in failed (server error / no network): try again shortly, whichever realtime mode is used.
  private retryRegister() {
    if (this.registerTimer || !this.wantOn || !this.creds) return;
    this.registerTimer = setTimeout(() => {
      this.registerTimer = null;
      if (this.wantOn && this.connected && !this.registered && this.creds) this.run('register-user', { userId: this.creds.userId, secret: this.creds.secret });
    }, 3000);
  }

  // Send again, in order, everything that did not get through earlier.
  private async flushFailed() {
    if (this.flushing || !this.failed.length) return;
    this.flushing = true;
    try {
      const list = this.failed.splice(0);
      for (let i = 0; i < list.length; i++) {
        const res = await this.run(list[i][0], list[i][1]);
        if (!res) {
          // Still no luck: keep the rest (this one was put back by run()) and wait for the next successful contact.
          this.failed.push(...list.slice(i + 1));
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  // Send one action, hand back the events the server answered with, and keep going while it has more to deliver.
  private async run(event: string, payload: any): Promise<Reply> {
    // Nothing but the sign-in itself may reach the server before the sign-in has finished: a brand-new device does not exist
    // there yet, and the server would answer "unknown ID". Right after opening the app that race is real.
    if (event !== 'register-user' && event !== 'bye' && !this.registered && !(await this.untilRegistered(10_000))) {
      if (event === 'pair-with-partner') this.dispatch('pair-error', { message: 'Still connecting to the server. Please try again in a moment.' });
      else if (RETRY_EVENTS.has(event)) this.failed.push([event, payload]);
      return null;
    }
    const res = await this.request(event, payload);
    if (!res) {
      if (event === 'register-user') this.retryRegister();
      else if (event === 'pair-with-partner') this.dispatch('pair-error', { message: 'Could not reach the server. Please try again.' });
      else if (RETRY_EVENTS.has(event)) {
        this.failed.push([event, payload]);
        if (this.failed.length > 300) this.failed.shift();
      }
      return null;
    }
    if (event !== 'register-user' && (res.events || []).some(([n, d]) => n === 'register-error' && d && d.code === 'unknown')) {
      // The server does not know this device (yet). Sign in again; the action is kept and goes out once that has worked.
      this.registered = false;
      if (RETRY_EVENTS.has(event)) this.failed.push([event, payload]);
      else if (event === 'pair-with-partner') this.dispatch('pair-error', { message: 'Still connecting to the server. Please try again in a moment.' });
      if (this.creds && this.wantOn) this.run('register-user', { userId: this.creds.userId, secret: this.creds.secret });
      return null;
    }
    const ids: string[] = [];
    for (const [name, data] of res.events || []) {
      if (name === 'chat-message' && data && typeof data.id === 'string') ids.push(data.id);
      if (event === 'register-user' && name === 'register-error' && data && (data.code === 'server' || data.code === 'bad-request')) this.retryRegister();
      this.dispatch(name, data);
    }
    if (res.more) {
      const skip = [...(payload && Array.isArray(payload.skip) ? payload.skip : []), ...ids];
      this.run('sync-pending', { skip });
    }
    return res;
  }

  private dispatch(event: string, data?: any) {
    if (event === 'replaced' && data && data.sessionId && data.sessionId !== this.sessionId) return; // meant for an older tab

    // Without Pusher the partner's small events ("seen", reactions, deletes ...) arrive as queued rows (see server rt.js send()).
    // Unwrap each one, hand it to the app once, and confirm it so the server can drop it.
    if (event === 'chat-message' && data && data.rtEvent && typeof data.id === 'string') {
      this.delivered.add(data.id);
      trim(this.delivered);
      if (!this.evSeen.has(data.id)) {
        this.evSeen.add(data.id);
        trim(this.evSeen);
        this.dispatch(data.rtEvent.name, data.rtEvent.data);
      }
      this.ackIds.push(data.id);
      if (!this.ackTimer) {
        this.ackTimer = setTimeout(() => {
          this.ackTimer = null;
          const ids = this.ackIds.splice(0);
          if (ids.length) this.run('ack-events', { ids });
        }, 150);
      }
      return;
    }

    if (event === 'chat-message' && data && typeof data.id === 'string') {
      this.delivered.add(data.id);
      trim(this.delivered);
    }
    if (CALL_START.includes(event) || CALL_END.includes(event)) {
      const id = data && data.id;
      if (id) {
        // Every call event is handed over once, whichever path (Pusher / reply / heartbeat) reported it first.
        const key = CALL_END.includes(event) ? `end:${id}` : `${event}:${id}`;
        if (this.seenCall.has(key)) return;
        this.seenCall.add(key);
        trim(this.seenCall);
        if (CALL_END.includes(event)) this.lastCallId = null;
        else this.lastCallId = id;
      }
      this.setCallMode(CALL_START.includes(event));
    }
    if (event === 'registered' && data) {
      this.partnerId = data.partnerId || null;
      this.partnerOnline = Boolean(data.isPartnerOnline);
      this.registered = true;
      this.hbFailures = 0;
      this.lastBeatOk = true; // signing in just proved the server is reachable: the first poll must not wait
      this.subscribe();
      this.scheduleHeartbeat();
      this.flushFailed(); // anything that could not be sent while the connection was down goes out now
    }
    if (event === 'partner-status' && data) this.partnerOnline = Boolean(data.online);
    if (event === 'pair-success' && data) {
      this.partnerId = data.partnerId || null;
      this.partnerOnline = Boolean(data.isPartnerOnline);
    }
    if (event === 'unpaired') {
      this.partnerId = null;
      this.partnerOnline = null;
    }
    if (event === 'replaced') {
      this.stopHeartbeat();
      this.registered = false;
    }

    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of Array.from(set)) {
      try {
        fn(data);
      } catch (e) {
        console.error(`handler for "${event}" failed`, e);
      }
    }
  }

  // Listen for events sent by the partner (new message, incoming call, ...).
  private subscribe() {
    if (!this.pusher || !this.creds) return;
    const name = `private-u-${this.creds.userId}`;
    if (this.channelName === name) return;
    this.channelName = name;
    const channel = this.pusher.subscribe(name);
    channel.bind_global((event: string, data: any) => {
      if (event.startsWith('pusher')) return;
      if (event === 'poke') this.run('sync-pending', {}); // the message was too big for Pusher: fetch it over HTTP
      else this.dispatch(event, data);
    });
  }

  private setCallMode(v: boolean) {
    if (this.callMode === v) return;
    this.callMode = v;
    this.scheduleHeartbeat();
  }

  private stopHeartbeat() {
    if (this.hbTimer) clearTimeout(this.hbTimer);
    this.hbTimer = null;
  }

  private scheduleHeartbeat() {
    this.stopHeartbeat();
    if (!this.registered) return;
    // With Pusher: a heartbeat every 20 s (4 s during a call). Without it: long polling, the next request starts right away.
    const delay = PUSHER_KEY ? (this.callMode ? CALL_HEARTBEAT_MS : HEARTBEAT_MS) : this.lastBeatOk ? 0 : 2500;
    this.hbTimer = setTimeout(() => this.runBeat(), delay);
  }

  private async runBeat() {
    if (this.beating || !this.registered) return;
    this.beating = true;
    try {
      await this.beat();
    } finally {
      this.beating = false;
    }
    this.scheduleHeartbeat();
  }

  private kick() {
    if (!this.registered) return;
    this.stopHeartbeat();
    if (this.beating) {
      // A long poll may be stuck on a connection the phone froze or lost while the app was away. Cut it and start a fresh one.
      if (this.pollAbort) {
        this.pollKicked = true;
        this.pollAbort.abort();
      }
      return; // runBeat() restarts as soon as the cut poll returns
    }
    this.runBeat();
  }

  private async beat() {
    // Long poll: also tell the server which messages we already have, so a NEW message comes back inside this same answer
    // instead of costing a second round trip.
    const have = PUSHER_KEY ? undefined : Array.from(this.delivered).slice(-100);
    const res = await this.request('heartbeat', PUSHER_KEY ? {} : { wait: true, stamp: this.stamp, have });
    if (!res && this.pollKicked) {
      // Cut on purpose (app came back to the front): not a failure, ask again right away.
      this.pollKicked = false;
      this.lastBeatOk = true;
      return;
    }
    this.pollKicked = false;
    this.lastBeatOk = Boolean(res);
    if (!res) {
      // Without Pusher this is also how a lost connection is noticed.
      if (!PUSHER_KEY && ++this.hbFailures >= 3) this.setConnected(false);
      return;
    }
    this.hbFailures = 0;
    if (!PUSHER_KEY && !this.connected) {
      this.setConnected(true);
      return;
    }
    this.flushFailed();
    for (const [name, data] of res.events || []) this.dispatch(name, data);
    if (res.ack) {
      if (typeof res.ack.stamp === 'string') this.stamp = res.ack.stamp;
      this.applyState(res.ack);
    }
    if (res.more) this.run('sync-pending', { skip: Array.from(this.delivered).slice(-300) });
  }

  // Compare the server's truth with what this device knows, and raise whatever was missed.
  private applyState(st: any) {
    const me = this.creds?.userId;
    if (!me) return;

    if (this.partnerId && !st.partnerId) {
      this.dispatch('unpaired', { message: 'Your partner has unpaired.' });
    } else if (!this.partnerId && st.partnerId) {
      this.dispatch('pair-success', { partnerId: st.partnerId, isPartnerOnline: Boolean(st.partner && st.partner.online) });
    } else if (st.partner && this.partnerOnline !== null && st.partner.online !== this.partnerOnline) {
      this.dispatch('partner-status', { partnerId: st.partnerId, online: st.partner.online, lastSeen: st.partner.lastSeen });
    }

    const call = st.call;
    if (call) {
      if (call.status === 'ringing' && call.callee === me) this.dispatch('incoming-call', { callerId: call.caller, video: call.video, id: call.id });
      if (call.status === 'answered' && call.caller === me) this.dispatch('call-accepted', { id: call.id });
      this.lastCallId = call.id;
      this.setCallMode(true);
    } else if (this.lastCallId) {
      this.dispatch('call-ended', { id: this.lastCallId });
    } else if (Date.now() > this.callGuard) {
      this.setCallMode(false);
    }

    // Messages waiting on the server that never reached this device (a realtime event was lost)
    const missing: string[] = (st.pending || []).filter((id: string) => !this.delivered.has(id));
    if (missing.length) {
      this.run('sync-pending', {}).then((r) => {
        if (r) missing.forEach((id) => this.delivered.add(id));
      });
    }
  }
}

let socket: RtSocket | null = null;

export const getSocket = (): RtSocket => {
  if (!socket) socket = new RtSocket();
  return socket;
};
