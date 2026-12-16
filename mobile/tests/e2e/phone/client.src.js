// ONE simulated phone. Bundled by build.js (esbuild, platform node) together with the REAL, unmodified
//   mobile/src/hooks/usePermanentP2P.ts and mobile/src/lib/{socket,chatStore,files,kv,audio,callService,backend,config,systemDialog}.ts,
//   mobile/src/rtc/*.ts
// and the stubs in ../stubs. The hook is rendered with react-test-renderer inside a tiny component; the orchestrator (run.js) drives it
// over process IPC: it calls the hook's returned functions exactly like the UI does and asserts on the hook's returned state.
import './prelude';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { __control as rtcControl } from 'react-native-webrtc';
import E from '../stubs/e2e-state';
import { usePermanentP2P } from '../../../src/hooks/usePermanentP2P';
import { getSocket } from '../../../src/lib/socket';
import { downloadToMedia, uploadFile, mediaDir } from '../../../src/lib/files';
import { askStartupPermissions } from '../../../src/lib/permissions';

const DATA = process.env.EB_DATA_DIR;
const NAME = process.env.EB_NAME || 'phone';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const now = () => Date.now();

// ---------------------------------------------------------------------------------------------------------------- observation
let latest = null; // the newest return value of the hook
const msgFirst = new Map(); // id -> epoch ms of the first commit that contained it
const msgSeenAt = new Map(); // id -> epoch ms of the first commit in which status === 'seen'
const msgLogged = new Set(); // ids already written to the timeline
const msgProgress = new Map(); // id -> progress values (0..1) seen in commits
const dataShaCache = new Map(); // id -> { len, sha }
const prev = { callState: null, notice: undefined, partnerId: undefined, partnerOnline: undefined, socketConnected: undefined, remote: null, local: null, myId: undefined };
const tl = (k, v) => {
  E.timeline.push({ t: now(), k, v });
  if (E.timeline.length > 6000) E.timeline.shift();
};

function streamInfo(s) {
  if (!s) return null;
  const tracks = s.getTracks();
  return {
    id: s.id,
    audio: tracks.filter((t) => t.kind === 'audio').length,
    video: tracks.filter((t) => t.kind === 'video').length,
    live: tracks.filter((t) => t.readyState === 'live').length,
    enabled: tracks.map((t) => `${t.kind}:${t.enabled ? 'on' : 'off'}:${t.readyState}`),
  };
}

function sumMsg(m) {
  const o = { id: m.id, sender: m.sender, ts: m.timestamp, at: msgFirst.get(m.id) || 0 };
  if (m.text !== undefined) o.text = m.text;
  if (m.status) o.status = m.status;
  if (m.status === 'seen') o.seenAt = msgSeenAt.get(m.id) || 0;
  if (m.deleted) o.deleted = true;
  if (m.replyTo) o.replyTo = m.replyTo;
  if (m.reactions && (m.reactions.me || m.reactions.peer)) o.reactions = m.reactions;
  if (m.call) o.call = m.call;
  if (m.transfer) o.transfer = m.transfer;
  if (m.progress !== undefined) o.progress = m.progress;
  if (m.mediaKind) o.mediaKind = m.mediaKind;
  if (m.imageUrl) {
    if (m.imageUrl.startsWith('data:')) {
      let c = dataShaCache.get(m.id);
      if (!c || c.len !== m.imageUrl.length) {
        c = { len: m.imageUrl.length, sha: sha256(m.imageUrl) };
        dataShaCache.set(m.id, c);
      }
      o.image = { kind: 'data', len: c.len, sha: c.sha };
    } else o.image = { kind: 'file', uri: m.imageUrl, exists: fileExists(m.imageUrl) };
  }
  if (m.videoUrl) o.video = { uri: m.videoUrl, exists: fileExists(m.videoUrl) };
  return o;
}
function fileExists(uri) {
  try {
    return fs.statSync(new URL(uri)).isFile();
  } catch {
    return false;
  }
}

// -------- remote media: frame counters on the remote stream's tracks (real wrtc sinks)
const counters = new Map(); // track id -> { kind, fc }
let lastMedia = null;
function mediaSummary() {
  const out = { audio: null, video: null };
  for (const { kind, fc } of counters.values()) {
    const cur = out[kind];
    if (cur && cur.count >= fc.count) continue;
    out[kind] = {
      count: fc.count,
      raw: fc.rawCount,
      firstAt: fc.firstAt,
      lastAt: fc.lastAt,
      maxSample: fc.maxSample,
      freq: Math.round(fc.estFreqHz),
      width: fc.width,
      height: fc.height,
      luma: Math.round(fc.meanLuma),
    };
  }
  return out;
}
// The frame counters (native sinks) must be detached BEFORE a media peer connection is closed (see stubs/rnwebrtc.js).
let holdCountersUntil = 0;
E.beforeMediaClose = () => {
  if (counters.size) {
    lastMedia = mediaSummary();
    for (const c of counters.values()) c.fc.stop();
    counters.clear();
  }
  holdCountersUntil = now() + 1500; // the hook drops the remote stream in the same tick; do not re-attach to the closed connection
};
function attachCounters() {
  const rs = latest && latest.remoteStream;
  if (now() < holdCountersUntil) return;
  if (!rs) {
    if (counters.size) {
      lastMedia = mediaSummary();
      for (const c of counters.values()) c.fc.stop();
      counters.clear();
    }
    return;
  }
  for (const t of rs.getTracks()) {
    if (!counters.has(t.id)) counters.set(t.id, { kind: t.kind, fc: new rtcControl.FrameCounter(t, NAME) });
  }
}
setInterval(attachCounters, 5).unref();

function stampMessages(p) {
  if (!p || !p.messages) return;
  const t = now();
  for (const m of p.messages) {
    if (!msgFirst.has(m.id)) msgFirst.set(m.id, t);
    if (m.status === 'seen' && !msgSeenAt.has(m.id)) msgSeenAt.set(m.id, t);
  }
}

function observe() {
  const p = latest;
  if (!p) return;
  if (p.callState !== prev.callState) {
    tl('callState', p.callState);
    prev.callState = p.callState;
  }
  if (p.notice !== prev.notice) {
    tl('notice', p.notice);
    prev.notice = p.notice;
  }
  if (p.partnerId !== prev.partnerId) {
    tl('partnerId', p.partnerId);
    prev.partnerId = p.partnerId;
  }
  if (p.isPartnerOnline !== prev.partnerOnline) {
    tl('partnerOnline', p.isPartnerOnline);
    prev.partnerOnline = p.isPartnerOnline;
  }
  if (p.socketConnected !== prev.socketConnected) {
    tl('socketConnected', p.socketConnected);
    prev.socketConnected = p.socketConnected;
  }
  if (p.myId !== prev.myId) {
    tl('myId', p.myId);
    prev.myId = p.myId;
  }
  const rs = p.remoteStream ? p.remoteStream.id : null;
  if (rs !== prev.remote) {
    tl('remoteStream', rs && streamInfo(p.remoteStream));
    prev.remote = rs;
  }
  const ls = p.localStream ? p.localStream.id : null;
  if (ls !== prev.local) {
    tl('localStream', ls && streamInfo(p.localStream));
    prev.local = ls;
  }
  const t = now();
  for (const m of p.messages) {
    if (!msgFirst.has(m.id)) msgFirst.set(m.id, t);
    if (!msgLogged.has(m.id)) {
      msgLogged.add(m.id);
      tl('msg', { id: m.id, sender: m.sender, at: msgFirst.get(m.id) });
    }
    if (m.status === 'seen' && !msgSeenAt.has(m.id)) msgSeenAt.set(m.id, t);
    if (m.progress !== undefined) {
      const arr = msgProgress.get(m.id) || [];
      if (arr[arr.length - 1] !== m.progress) arr.push(m.progress);
      msgProgress.set(m.id, arr);
    }
  }
}

function snapshot() {
  const p = latest;
  if (!p) return { mounted: false };
  const s = getSocket();
  return {
    mounted: true,
    name: NAME,
    isReady: p.isReady,
    myId: p.myId,
    partnerId: p.partnerId,
    isPartnerOnline: p.isPartnerOnline,
    partnerLastSeen: p.partnerLastSeen,
    socketConnected: p.socketConnected,
    notice: p.notice,
    callState: p.callState,
    callDuration: p.callDuration,
    isVideoCall: p.isVideoCall,
    isAudioMuted: p.isAudioMuted,
    isVideoMuted: p.isVideoMuted,
    isFrontCamera: p.isFrontCamera,
    partnerMediaStatus: p.partnerMediaStatus,
    unseenCount: p.unseenCount,
    replyTarget: p.replyTarget ? p.replyTarget.id : null,
    callHistory: p.callHistory,
    localStream: streamInfo(p.localStream),
    remoteStream: streamInfo(p.remoteStream),
    messages: p.messages.map(sumMsg),
    appState: AppState.currentState,
    p2pChannels: rtcControl.openDataChannels(),
    liveLocalTracks: rtcControl.liveLocalTracks().length,
    media: mediaSummary(),
    lastMedia,
    socket: { connected: s.connected, registered: s.registered, wantOn: s.wantOn, hbFailures: s.hbFailures, failed: s.failed.length, kicks: E.kicks.length },
    errors: E.errors.length,
  };
}

const helpers = {
  msg: (s, id) => s.messages.find((m) => m.id === id),
  byText: (s, text) => s.messages.find((m) => m.text === text),
  texts: (s) => s.messages.filter((m) => m.text !== undefined && m.sender !== 'system').map((m) => m.text),
  peerTexts: (s) => s.messages.filter((m) => m.sender === 'peer' && m.text !== undefined).map((m) => m.text),
};

// ---------------------------------------------------------------------------------------------------------------- waiters
const waiters = new Set();
function checkWaiters() {
  if (!waiters.size) return;
  let s = null;
  for (const w of Array.from(waiters)) {
    if (!s) s = snapshot();
    let v = false;
    try {
      v = w.fn(s, wrapHelpers(s), E);
    } catch (e) {
      w.lastError = String(e && e.message);
    }
    if (v) {
      waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve({ ok: true, ms: now() - w.t0, value: v === true ? undefined : v, at: now() });
    }
  }
}
function wrapHelpers(s) {
  const h = {};
  for (const [k, f] of Object.entries(helpers)) h[k] = (...a) => f(s, ...a);
  return h;
}
function waitFor(expr, timeout) {
  const fn = new Function('s', 'h', 'e', `return (${expr});`);
  return new Promise((resolve) => {
    const w = { fn, t0: now(), resolve, lastError: null };
    w.timer = setTimeout(() => {
      waiters.delete(w);
      const s = snapshot();
      resolve({ ok: false, error: `timeout after ${timeout} ms waiting for: ${expr}${w.lastError ? ' (expr error: ' + w.lastError + ')' : ''}`, state: brief(s) });
    }, timeout);
    waiters.add(w);
    checkWaiters();
  });
}
const brief = (s) => ({
  myId: s.myId,
  partnerId: s.partnerId,
  online: s.isPartnerOnline,
  call: s.callState,
  notice: s.notice,
  socket: s.socketConnected,
  p2p: s.p2pChannels,
  msgs: (s.messages || []).slice(-8).map((m) => `${m.sender}:${m.text || m.id}${m.status ? ':' + m.status : ''}${m.deleted ? ':del' : ''}`),
  nMsgs: (s.messages || []).length,
});
setInterval(checkWaiters, 20).unref();

// ---------------------------------------------------------------------------------------------------------------- render
let renderer = null;
function Probe() {
  latest = usePermanentP2P();
  // Stamp "first on screen" at RENDER time. observe() runs in a passive effect, a little later: a poll that reads `latest` in between
  // would otherwise find a message that has no timestamp yet (-> at = 0 -> latencies of -1.8e12 ms).
  stampMessages(latest);
  React.useEffect(() => {
    observe();
    checkWaiters();
  });
  return null;
}
const withAct = (fn) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    act(() => {
      fn();
    });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  }
};

// spy on kick(): the socket's "catch up right now" (AppState / NetInfo)
E.kicks = [];
{
  const proto = Object.getPrototypeOf(getSocket());
  const kick = proto.kick;
  proto.kick = function patchedKick(...a) {
    E.kicks.push({ t: now(), appState: AppState.currentState });
    return kick.apply(this, a);
  };
}

// ---------------------------------------------------------------------------------------------------------------- commands
const detached = new Map(); // key -> { done, ok, value, error }
let detachedSeq = 0;

function pseudoRandomBytes(size, seed) {
  // deterministic, incompressible-looking, fast
  const out = Buffer.allocUnsafe(size);
  let x = (Number(seed) || 1) >>> 0 || 1;
  for (let i = 0; i < size; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    if (i + 4 <= size) out.writeUInt32LE(x, i);
    else for (let j = 0; j < size - i; j++) out[i + j] = (x >>> (8 * j)) & 255;
  }
  return out;
}

const ops = {
  async call({ fn, args = [], detach = false }) {
    const f = latest && latest[fn];
    if (typeof f !== 'function') throw new Error(`the hook returns no function "${fn}"`);
    let ret;
    withAct(() => {
      ret = f(...args);
    });
    if (detach) {
      const key = `d${++detachedSeq}`;
      const rec = { done: false };
      detached.set(key, rec);
      Promise.resolve(ret).then(
        (v) => Object.assign(rec, { done: true, ok: true, value: v === undefined ? null : v, at: now() }),
        (e) => Object.assign(rec, { done: true, ok: false, error: String(e && e.message), at: now() })
      );
      return { detached: key };
    }
    const v = await ret;
    return { value: v === undefined ? null : v };
  },
  async result({ key }) {
    return detached.get(key) || null;
  },
  async state() {
    return snapshot();
  },
  async wait({ expr, timeout = 15000 }) {
    return waitFor(expr, timeout);
  },
  async appState({ value }) {
    AppState.__set(value);
    return { appState: value };
  },
  async net({ state }) {
    NetInfo.__emit(state);
    return state;
  },
  /** Fake Firebase: `fail` = no Play services; `token` = Firebase rotated this phone's token (the app's token listener fires). */
  async push({ fail, token }) {
    const P = E.push;
    if (fail !== undefined) P.fail = Boolean(fail);
    if (token) {
      P.token = token;
      for (const fn of Array.from(P.listeners)) fn({ type: 'android', data: token });
    }
    return { token: P.token, fail: P.fail };
  },
  async gum({ patch }) {
    Object.assign(E.gum, patch);
    return E.gum;
  },
  async perms({ perms, grantOnRequest, mediaLibrary }) {
    if (perms) Object.assign(E.perms, perms);
    if (grantOnRequest !== undefined) E.grantOnRequest = grantOnRequest;
    if (mediaLibrary !== undefined) E.mediaLibrary.granted = mediaLibrary;
    return { perms: E.perms, grantOnRequest: E.grantOnRequest };
  },
  async fsFail({ afterBytes }) {
    E.fsFail.afterBytes = afterBytes;
    E.fsFail.written = 0;
    return E.fsFail;
  },
  async rec({ since = 0, kinds, clear = false }) {
    const out = E.rec.slice(since).filter((r) => !kinds || kinds.some((k) => r.k.startsWith(k)));
    const total = E.rec.length;
    if (clear) E.rec.length = 0;
    return { total, rec: out };
  },
  async timeline({ since = 0, kinds }) {
    const out = E.timeline.filter((r) => r.t >= since && (!kinds || kinds.includes(r.k)));
    return out;
  },
  async progress({ msgId }) {
    return msgProgress.get(msgId) || [];
  },
  async control({ fn, args = [] }) {
    const f = rtcControl[fn];
    if (typeof f !== 'function') throw new Error('no such control: ' + fn);
    return f(...args) ?? null;
  },
  async socketInfo() {
    const s = getSocket();
    return { connected: s.connected, registered: s.registered, wantOn: s.wantOn, hbFailures: s.hbFailures, failed: s.failed.length, kicks: E.kicks, delivered: s.delivered.size };
  },
  /** What App.tsx does shortly after the app opens. */
  async startupPerms({ api }) {
    if (api) E.androidApi = api;
    return askStartupPermissions();
  },
  async bye() {
    getSocket().bye();
    return true;
  },
  async makeFile({ name, size, seed = 7, type = 'video/mp4' }) {
    const dir = path.join(DATA, 'files', 'picker');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const buf = pseudoRandomBytes(size, seed);
    fs.writeFileSync(file, buf);
    return { uri: new URL(`file:///${file.replace(/\\/g, '/')}`).href, name, type, size, sha256: sha256(buf), path: file };
  },
  async fileInfo({ uris }) {
    return uris.map((u) => {
      try {
        const p = new URL(u);
        const buf = fs.readFileSync(p);
        return { uri: u, exists: true, size: buf.length, sha256: sha256(buf) };
      } catch {
        return { uri: u, exists: false };
      }
    });
  },
  async mediaDirList() {
    const d = mediaDir();
    try {
      return fs.readdirSync(new URL(d.uri)).map((n) => ({ name: n, size: fs.statSync(new URL(d.uri + n)).size }));
    } catch {
      return [];
    }
  },
  async sql({ sql, params = [] }) {
    const file = path.join(DATA, 'SQLite', 'eb-chat.db');
    if (!fs.existsSync(file)) return { rows: [], missing: true };
    const db = new DatabaseSync(file);
    try {
      return { rows: db.prepare(sql).all(...params).map((r) => ({ ...r })) };
    } finally {
      db.close();
    }
  },
  async console({ since = 0 }) {
    return E.console.filter((c) => c.t >= since);
  },
  async errors() {
    return E.errors;
  },
  async lib({ fn, args = [] }) {
    // the real lib/files.ts helpers (cloud path of the app: presigned PUT / GET), driven directly
    if (fn === 'downloadToMedia') {
      const [id, url, mime, ext] = args;
      const uri = await downloadToMedia(id, url, mime, ext, () => {});
      return { uri };
    }
    if (fn === 'uploadFile') {
      const [url, uri, mime] = args;
      const prog = [];
      await uploadFile(url, uri, mime, (p) => prog.push(p));
      return { progress: prog };
    }
    throw new Error('no such lib fn ' + fn);
  },
  async exit({ graceful = true }) {
    if (graceful) {
      try {
        withAct(() => renderer && renderer.unmount());
      } catch {
        /* ignore */
      }
    }
    setTimeout(() => process.exit(0), 50);
    return true;
  },
};

process.on('message', async (msg) => {
  if (!msg || typeof msg.id !== 'number') return;
  try {
    const fn = ops[msg.op];
    if (!fn) throw new Error('unknown op ' + msg.op);
    const result = await fn(msg);
    process.send({ id: msg.id, ok: true, result });
  } catch (e) {
    process.send({ id: msg.id, ok: false, error: String((e && e.stack) || e).split('\n').slice(0, 5).join(' | ') });
  }
});

// ---------------------------------------------------------------------------------------------------------------- start
globalThis.IS_REACT_ACT_ENVIRONMENT = false;
withAct(() => {
  renderer = TestRenderer.create(React.createElement(Probe));
});
process.send({ event: 'ready', pid: process.pid, name: NAME, t: now() });
