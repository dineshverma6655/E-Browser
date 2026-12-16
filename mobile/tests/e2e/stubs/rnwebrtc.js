'use strict';
// `react-native-webrtc` for the phone process: tests/rtc/lib/rn-webrtc-shim.js (a react-native-webrtc look-alike over @roamhq/wrtc)
// plus
//   * mediaDevices.getUserMedia -> REAL synthetic wrtc audio (sine) / video (flat luma) sources (tests/rtc/lib/media.js), honouring
//     facingMode and with failure injection: E.gum = { delayMs, denyCamera, denyMic }  (a denied kind is DROPPED from a combined
//     request, like react-native-webrtc does; a request for ONLY the denied kind rejects with NotAllowedError)
//   * RN-only members of tracks / streams: release(), applyConstraints({facingMode}) (changes what the camera "sees")
//   * a registry of every local track (leak counting), peer connection and data channel (so the harness can cut / blackhole them)
//   * ICE servers that point to the Internet are removed (the app's list is kept in E.iceAsked): the test never leaves the machine.
// This file is NOT bundled: it is required at run time, so shim, media sources and the wrtc native module are single instances.
const path = require('path');
const E = require('./e2e-state');

const RTC = path.resolve(__dirname, '..', '..', 'rtc', 'lib');
const shim = require(path.join(RTC, 'rn-webrtc-shim.js'));
const { SyntheticSource, FrameCounter } = require(path.join(RTC, 'media.js'));

const LUMA = Number(process.env.EB_LUMA) || 100; // identifies the phone in video frames
const FREQ = Number(process.env.EB_FREQ) || 440; // identifies the phone in audio frames
const BACK_CAMERA_LUMA_SHIFT = 60;

const domErr = (name, message) => Object.assign(new Error(message || name), { name });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isLocalUrl = (u) => /^(stun|turn|turns):(\/\/)?(127\.0\.0\.1|localhost|\[::1\])(:|$)/i.test(String(u));
function localOnly(config) {
  if (!config) return config;
  const asked = (config.iceServers || []).map((s) => ({ ...s }));
  E.iceAsked.push(asked);
  const iceServers = asked.map((s) => ({ ...s, urls: [].concat(s.urls || s.url || []).filter(isLocalUrl) })).filter((s) => s.urls.length);
  return { ...config, iceServers };
}

// A dropped send: the channel still says 'open' but nothing leaves this phone (a dead link the app cannot see).
let blackhole = false;
const origSend = shim.RTCDataChannel.prototype.send;
shim.RTCDataChannel.prototype.send = function send(data) {
  if (blackhole) {
    this.blackholed = (this.blackholed || 0) + 1;
    return;
  }
  return origSend.call(this, data);
};

class E2EPeerConnection extends shim.RTCPeerConnection {
  constructor(configuration) {
    super(localOnly(configuration));
    E.pcs.add(this);
    this.__dc = false;
    this.addEventListener('datachannel', (ev) => {
      this.__dc = true;
      E.channels.add(ev.channel);
    });
  }
  createDataChannel(label, init) {
    this.__dc = true;
    const ch = super.createDataChannel(label, init);
    E.channels.add(ch);
    return ch;
  }
  close() {
    // wrtc blocks (native deadlock) when a peer connection that still has an RTCVideoSink attached is closed: the test client detaches its
    // frame counters first, exactly like the rtc suite does. (A real phone has no such sinks.)
    if (!this.__dc && E.beforeMediaClose) {
      try {
        E.beforeMediaClose();
      } catch {
        /* ignore */
      }
    }
    super.close();
    E.pcs.delete(this);
  }
}

// wrtc declares some members of MediaStreamTrack read-only on the prototype: a plain assignment throws, defineProperty on the instance does not
const def = (obj, name, value) => Object.defineProperty(obj, name, { value, writable: true, configurable: true, enumerable: false });

function track(trackObj, src, kind) {
  const rec = { track: trackObj, src, kind, createdAt: Date.now(), released: false };
  E.tracks.push(rec);
  const stop = trackObj.stop.bind(trackObj);
  def(trackObj, 'stop', () => {
    stop();
    // the synthetic source (timers feeding frames) stops when ALL its tracks are stopped, like a camera/mic that is released
    // (src.stop() stops its tracks again, i.e. calls this wrapper again: guard against the recursion)
    if (!src.__stopping && [src.audioTrack, src.videoTrack].filter(Boolean).every((t) => t.readyState === 'ended')) {
      src.__stopping = true;
      src.stop();
    }
  });
  def(trackObj, 'release', () => {
    rec.released = true;
    trackObj.stop();
  });
  if (kind === 'video') {
    def(trackObj, 'applyConstraints', async (c) => {
      if (c && c.facingMode) {
        src.facing = c.facingMode;
        src.luma = LUMA + (c.facingMode === 'environment' ? BACK_CAMERA_LUMA_SHIFT : 0);
        E.log('camera.facing', c.facingMode);
      }
    });
    def(trackObj, 'getSettings', () => ({ facingMode: src.facing, width: src.width, height: src.height, frameRate: src.fps }));
  }
  return rec;
}

const mediaDevices = {
  async getUserMedia(constraints) {
    const g = E.gum;
    const c = constraints || {};
    g.calls.push({ t: Date.now(), constraints: JSON.parse(JSON.stringify(c)) });
    E.log('gum.request', { audio: Boolean(c.audio), video: Boolean(c.video) });
    if (g.delayMs) await sleep(g.delayMs);
    let audio = Boolean(c.audio);
    let video = Boolean(c.video);
    if (g.denyMic) {
      if (audio && !video) throw domErr('NotAllowedError', 'Permission denied (microphone)');
      audio = false;
    }
    if (g.denyCamera) {
      if (video && !audio) throw domErr('NotAllowedError', 'Permission denied (camera)');
      video = false;
    }
    if (!audio && !video) throw domErr('NotAllowedError', 'Permission denied');
    const facing = (c.video && typeof c.video === 'object' && c.video.facingMode) || 'user';
    const src = new SyntheticSource(process.env.EB_NAME || 'phone', {
      audio,
      video,
      luma: LUMA + (facing === 'environment' ? BACK_CAMERA_LUMA_SHIFT : 0),
      freq: FREQ,
      fps: 15,
    });
    src.facing = facing;
    if (src.audioTrack) track(src.audioTrack, src, 'audio');
    if (src.videoTrack) track(src.videoTrack, src, 'video');
    const stream = src.stream;
    stream.release = () => stream.getTracks().forEach((t) => (t.release ? t.release() : t.stop()));
    E.log('gum.ok', { audio, video });
    return stream;
  },
};

// ---- harness controls (used by the client entry) ----
const control = {
  FrameCounter,
  /** Local tracks that are still live (not stopped) = camera / microphone that would still be ON on a real phone. */
  liveLocalTracks() {
    return E.tracks.filter((r) => r.track.readyState === 'live').map((r) => ({ kind: r.kind, id: r.track.id, enabled: r.track.enabled }));
  },
  allLocalTracks: () => E.tracks.length,
  dataChannels() {
    return Array.from(E.channels).map((ch) => ({ label: ch.label, state: ch.readyState, blackholed: ch.blackholed || 0 }));
  },
  openDataChannels: () => Array.from(E.channels).filter((ch) => ch.readyState === 'open').length,
  /** Close every data channel on this phone (the app sees 'close'). */
  closeDataChannels() {
    let n = 0;
    for (const ch of Array.from(E.channels)) {
      if (ch.readyState === 'open') {
        ch.close();
        n++;
      }
    }
    return n;
  },
  /** Close the media peer connections (not the data ones) without telling the app: the OTHER side finds out by itself. */
  closeMediaPcs() {
    let n = 0;
    for (const pc of Array.from(E.pcs)) {
      if (!pc.__dc && pc.connectionState !== 'closed') {
        pc.close();
        n++;
      }
    }
    return n;
  },
  setBlackhole(v) {
    blackhole = Boolean(v);
    return blackhole;
  },
  pcCount: () => E.pcs.size,
  iceAsked: () => E.iceAsked,
  /** SyntheticSource of the newest live local video track (for assertions about the camera). */
  cameraInfo() {
    const r = E.tracks.filter((x) => x.kind === 'video' && x.track.readyState === 'live').pop();
    return r ? { facing: r.src.facing, luma: r.src.luma, enabled: r.track.enabled, framesSent: r.src.framesSent.video } : null;
  },
  audioSent() {
    const r = E.tracks.filter((x) => x.kind === 'audio' && x.track.readyState === 'live').pop();
    return r ? { framesSent: r.src.framesSent.audio, enabled: r.track.enabled } : null;
  },
};

module.exports = {
  RTCPeerConnection: E2EPeerConnection,
  RTCSessionDescription: shim.RTCSessionDescription,
  RTCIceCandidate: shim.RTCIceCandidate,
  RTCDataChannel: shim.RTCDataChannel,
  MediaStream: shim.MediaStream,
  MediaStreamTrack: shim.MediaStreamTrack,
  mediaDevices,
  registerGlobals() {},
  __control: control,
};
