'use strict';
// A stand-in for `react-native-webrtc` (v155) that runs under Node on top of @roamhq/wrtc (libwebrtc M106).
// It reproduces the parts of react-native-webrtc's behaviour that the app code depends on:
//   * createOffer/createAnswer resolve with PLAIN {type, sdp} objects
//   * RTCIceCandidate / RTCSessionDescription are plain data holders (no validation); addIceCandidate throws on a closed
//     connection and ignores an empty candidate; no end-of-candidates (null) icecandidate event is ever dispatched
//   * track events are delivered right before setRemoteDescription resolves
//   * RTCRtpSender.track is a JS-side field that replaceTrack updates ONLY when the native call succeeded; replaceTrack
//     SWALLOWS errors (exactly like react-native-webrtc, see node_modules/react-native-webrtc/src/RTCRtpSender.ts)
//   * RTCRtpTransceiver.direction is settable; senders/transceivers created from a remote offer have sender.track === null
//   * RTCDataChannel.send() never blocks: messages queue up natively and bufferedAmount reports the queued bytes (wrtc's own
//     send() blocks the JS thread and always reports bufferedAmount 0, which would make a back-pressure loop untestable).
//     A channel created by the OTHER side also gets a (second) 'open' event after 'datachannel', like react-native-webrtc.
//   * send() on a channel that is not open is silently dropped (the native module only logs); counted in `droppedSends`
const wrtc = require('@roamhq/wrtc');

class SimpleEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    const s = this._listeners.get(type);
    if (s) s.delete(fn);
  }
  dispatchEvent(ev) {
    const h = this['on' + ev.type];
    const set = this._listeners.get(ev.type);
    const fns = set ? Array.from(set) : [];
    if (typeof h === 'function') fns.unshift(h);
    for (const fn of fns) {
      try {
        fn.call(this, ev);
      } catch (e) {
        // react-native-webrtc's event-target-shim reports handler exceptions and carries on
        console.error('[shim] event handler threw', ev.type, e);
      }
    }
  }
}

class RTCSessionDescription {
  constructor(init) {
    this.type = init && init.type;
    this.sdp = (init && init.sdp) || '';
  }
  toJSON() {
    return { type: this.type, sdp: this.sdp };
  }
}

class RTCIceCandidate {
  constructor(init) {
    this.candidate = (init && init.candidate) || '';
    this.sdpMLineIndex = init && init.sdpMLineIndex !== undefined ? init.sdpMLineIndex : null;
    this.sdpMid = init && init.sdpMid !== undefined ? init.sdpMid : null;
  }
  toJSON() {
    return { candidate: this.candidate, sdpMLineIndex: this.sdpMLineIndex, sdpMid: this.sdpMid };
  }
}

let senderIds = 0;

class RTCRtpReceiver {
  constructor(inner) {
    this._inner = inner;
    this._id = 'rcv-' + senderIds++;
  }
  get id() {
    return this._id;
  }
  get track() {
    return this._inner.track;
  }
  getParameters() {
    return this._inner.getParameters();
  }
}

class RTCRtpSender {
  constructor(inner, track) {
    this._inner = inner;
    this._track = track || null;
    this._id = 'snd-' + senderIds++;
    this.replaceErrors = []; // harness only: errors react-native-webrtc would swallow
  }
  get id() {
    return this._id;
  }
  get track() {
    return this._track;
  }
  async replaceTrack(track) {
    try {
      await this._inner.replaceTrack(track);
    } catch (e) {
      this.replaceErrors.push(e);
      return; // react-native-webrtc: `catch (e) { return; }`
    }
    this._track = track;
  }
  getParameters() {
    return this._inner.getParameters();
  }
}

class RTCRtpTransceiver {
  constructor(inner, track) {
    this._inner = inner;
    this._sender = new RTCRtpSender(inner.sender, track);
    this._receiver = new RTCRtpReceiver(inner.receiver);
  }
  get mid() {
    return this._inner.mid;
  }
  get stopped() {
    return this._inner.stopped;
  }
  get direction() {
    return this._inner.direction;
  }
  set direction(val) {
    if (!['sendonly', 'recvonly', 'sendrecv', 'inactive'].includes(val)) throw new TypeError('Invalid direction provided');
    if (this._inner.stopped) throw new Error('Transceiver Stopped');
    if (this._inner.direction === val) return;
    this._inner.direction = val;
  }
  get currentDirection() {
    return this._inner.currentDirection;
  }
  get sender() {
    return this._sender;
  }
  get receiver() {
    return this._receiver;
  }
  stop() {
    this._inner.stop();
  }
}

const MAX_DRAIN_BYTES_PER_TICK = 512 * 1024;

class RTCDataChannel extends SimpleEventTarget {
  constructor(inner, remoteCreated) {
    super();
    this._ch = inner;
    this.binaryType = 'arraybuffer';
    this.bufferedAmountLowThreshold = 0;
    this._queue = [];
    this._buffered = 0;
    this._pumping = false;
    this.droppedSends = 0;
    this.sentBytes = 0;
    try {
      inner.binaryType = 'arraybuffer';
    } catch {
      /* ignore */
    }
    inner.onopen = () => this.dispatchEvent({ type: 'open', channel: this });
    inner.onclosing = () => this.dispatchEvent({ type: 'closing', channel: this });
    inner.onclose = () => {
      this._queue.length = 0;
      this._buffered = 0;
      this.dispatchEvent({ type: 'close', channel: this });
    };
    inner.onerror = (e) => this.dispatchEvent({ type: 'error', error: e && e.error, message: e && e.message });
    inner.onmessage = (ev) => {
      let data = ev.data;
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      this.dispatchEvent({ type: 'message', data });
    };
  }
  get label() {
    return this._ch.label;
  }
  get ordered() {
    return this._ch.ordered;
  }
  get readyState() {
    return this._ch.readyState;
  }
  get bufferedAmount() {
    return this._buffered;
  }
  send(data) {
    let item;
    let size;
    if (typeof data === 'string') {
      item = data;
      size = Buffer.byteLength(data, 'utf8');
    } else if (ArrayBuffer.isView(data)) {
      item = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(); // native copies (base64) at call time
      size = item.byteLength;
    } else if (data instanceof ArrayBuffer) {
      item = new Uint8Array(data).slice();
      size = item.byteLength;
    } else {
      throw new TypeError('Data must be either string, ArrayBuffer, or ArrayBufferView');
    }
    if (this._ch.readyState !== 'open') {
      this.droppedSends++;
      return;
    }
    this._queue.push({ item, size });
    this._buffered += size;
    this._pump();
  }
  _pump() {
    if (this._pumping) return;
    this._pumping = true;
    setImmediate(() => {
      this._pumping = false;
      let budget = MAX_DRAIN_BYTES_PER_TICK;
      while (this._queue.length && budget > 0) {
        const { item, size } = this._queue.shift();
        this._buffered -= size;
        budget -= size;
        if (this._ch.readyState !== 'open') {
          this.droppedSends++;
          continue;
        }
        try {
          this._ch.send(item);
          this.sentBytes += size;
        } catch (e) {
          this.droppedSends++;
        }
      }
      if (this._queue.length) this._pump();
      if (this._buffered < this.bufferedAmountLowThreshold) this.dispatchEvent({ type: 'bufferedamountlow', channel: this });
    });
  }
  close() {
    if (this._ch.readyState === 'closing' || this._ch.readyState === 'closed') return;
    this._queue.length = 0;
    this._buffered = 0;
    this._ch.close();
  }
}

function sanitizeConfig(configuration) {
  if (!configuration) return undefined;
  const cfg = { ...configuration };
  const servers = (cfg.iceServers || []).map((s) => ({ ...s }));
  for (const server of servers) {
    let urls = server.url || server.urls;
    delete server.url;
    delete server.urls;
    if (!urls) continue;
    if (!Array.isArray(urls)) urls = [urls];
    server.urls = urls.map((u) => u.toLowerCase());
  }
  cfg.iceServers = servers.filter((s) => s.urls);
  if (cfg.iceCandidatePoolSize === undefined) delete cfg.iceCandidatePoolSize;
  return cfg;
}

class RTCPeerConnection extends SimpleEventTarget {
  constructor(configuration) {
    super();
    this._cfg = sanitizeConfig(configuration);
    this._pc = new wrtc.RTCPeerConnection(this._cfg || {});
    this._wrappers = new Map();
    this._pendingTrack = [];
    this._inSRD = 0;
    this._closedByApp = false;
    const pc = this._pc;
    pc.onicecandidate = (ev) => {
      if (!ev || !ev.candidate) return; // react-native-webrtc never reports end-of-candidates
      const c = ev.candidate;
      this.dispatchEvent({ type: 'icecandidate', candidate: new RTCIceCandidate({ candidate: c.candidate, sdpMLineIndex: c.sdpMLineIndex, sdpMid: c.sdpMid }) });
    };
    pc.oniceconnectionstatechange = () => this.dispatchEvent({ type: 'iceconnectionstatechange' });
    pc.onconnectionstatechange = () => this.dispatchEvent({ type: 'connectionstatechange' });
    pc.onsignalingstatechange = () => this.dispatchEvent({ type: 'signalingstatechange' });
    pc.onicegatheringstatechange = () => this.dispatchEvent({ type: 'icegatheringstatechange' });
    pc.onnegotiationneeded = () => this.dispatchEvent({ type: 'negotiationneeded' });
    pc.ondatachannel = (ev) => {
      const ch = new RTCDataChannel(ev.channel, true);
      this.dispatchEvent({ type: 'datachannel', channel: ch });
      // react-native-webrtc: the channel's state event arrives after the datachannel event, so the app's onopen handler fires
      if (ev.channel.readyState === 'open') setImmediate(() => ch.dispatchEvent({ type: 'open', channel: ch }));
    };
    pc.ontrack = (ev) => {
      if (this._inSRD > 0) this._pendingTrack.push(ev);
      else this._fireTrack(ev);
    };
  }

  _fireTrack(ev) {
    const t = this._wrap(ev.transceiver);
    this.dispatchEvent({ type: 'track', track: ev.track, streams: ev.streams || [], transceiver: t, receiver: t.receiver });
  }

  _wrap(innerT, trackIfKnown) {
    let w = this._wrappers.get(innerT);
    if (!w) {
      w = new RTCRtpTransceiver(innerT, trackIfKnown || null);
      this._wrappers.set(innerT, w);
    }
    return w;
  }

  get localDescription() {
    const d = this._pc.localDescription;
    return d ? new RTCSessionDescription(d) : null;
  }
  get remoteDescription() {
    const d = this._pc.remoteDescription;
    return d ? new RTCSessionDescription(d) : null;
  }
  get signalingState() {
    return this._pc.signalingState;
  }
  get iceGatheringState() {
    return this._pc.iceGatheringState;
  }
  get iceConnectionState() {
    return this._pc.iceConnectionState;
  }
  get connectionState() {
    return this._pc.connectionState;
  }

  async createOffer(options) {
    const o = await this._pc.createOffer(options || {});
    this._sync();
    return { type: o.type, sdp: o.sdp };
  }
  async createAnswer() {
    const o = await this._pc.createAnswer();
    this._sync();
    return { type: o.type, sdp: o.sdp };
  }
  async setLocalDescription(desc) {
    await this._pc.setLocalDescription(desc ? { type: desc.type, sdp: desc.sdp || '' } : undefined);
    this._sync();
  }
  async setRemoteDescription(desc) {
    if (!desc) throw new Error('No session description provided');
    this._inSRD++;
    try {
      await this._pc.setRemoteDescription({ type: desc.type, sdp: desc.sdp || '' });
    } finally {
      this._inSRD--;
    }
    this._sync();
    const pending = this._pendingTrack;
    this._pendingTrack = [];
    for (const ev of pending) this._fireTrack(ev);
  }
  _sync() {
    for (const t of this._pc.getTransceivers()) this._wrap(t);
  }

  async addIceCandidate(candidate) {
    if (this.connectionState === 'closed') throw new Error('Peer Connection is closed');
    if (!candidate || !candidate.candidate) return;
    if ((candidate.sdpMLineIndex === null || candidate.sdpMLineIndex === undefined) && (candidate.sdpMid === null || candidate.sdpMid === undefined)) {
      throw new TypeError('`sdpMLineIndex` and `sdpMid` must not be both null or undefined');
    }
    await this._pc.addIceCandidate({ candidate: candidate.candidate, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex });
  }

  addTrack(track, ...streams) {
    if (this.connectionState === 'closed') throw new Error('Peer Connection is closed');
    if (this.getSenders().some((s) => s.track === track)) throw new Error('Track already exists in a sender');
    const innerSender = this._pc.addTrack(track, ...streams);
    const innerT = this._pc.getTransceivers().find((t) => t.sender === innerSender);
    if (!innerT) throw new Error('Could not add sender');
    const w = this._wrap(innerT);
    w.sender._track = track;
    return w.sender;
  }

  addTransceiver(source, init) {
    const innerT = this._pc.addTransceiver(source, init);
    const w = this._wrap(innerT, typeof source === 'string' ? null : source);
    return w;
  }

  createDataChannel(label, init) {
    return new RTCDataChannel(this._pc.createDataChannel(label, init), false);
  }

  getTransceivers() {
    this._sync();
    return this._pc.getTransceivers().map((t) => this._wrap(t));
  }
  getSenders() {
    return this.getTransceivers().filter((t) => !t.stopped).map((t) => t.sender);
  }
  getReceivers() {
    return this.getTransceivers().filter((t) => !t.stopped).map((t) => t.receiver);
  }
  getStats() {
    return this._pc.getStats();
  }
  restartIce() {
    this._pc.restartIce();
  }
  close() {
    if (this.connectionState === 'closed') return;
    this._closedByApp = true;
    this._pc.close();
  }
}

const mediaDevices = {
  async getUserMedia(constraints) {
    if (typeof globalThis.__rtcTestGetUserMedia !== 'function') throw new Error('mediaDevices.getUserMedia is not wired in this harness');
    return globalThis.__rtcTestGetUserMedia(constraints);
  },
};

module.exports = {
  RTCPeerConnection,
  RTCSessionDescription,
  RTCIceCandidate,
  RTCDataChannel,
  MediaStream: wrtc.MediaStream,
  MediaStreamTrack: wrtc.MediaStreamTrack,
  mediaDevices,
  registerGlobals() {},
};
