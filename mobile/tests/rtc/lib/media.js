'use strict';
// Synthetic media built on wrtc's nonstandard RTCAudioSource / RTCVideoSource (senders) and RTCAudioSink / RTCVideoSink (receivers).
const wrtc = require('@roamhq/wrtc');
const { MediaStream, nonstandard } = wrtc;
const { RTCAudioSource, RTCVideoSource, RTCAudioSink, RTCVideoSink } = nonstandard;

const SAMPLE_RATE = 48000;
const AUDIO_FRAME = 480; // 10 ms
const AUDIO_AMPLITUDE = 8000;
const LOUD = 2000;

/** A fake microphone (10 ms sine frames) and/or camera (I420 640x480 @ 15 fps, flat luma level identifies the sender). */
class SyntheticSource {
  constructor(name, { audio = true, video = true, luma = 128, freq = 440, fps = 15, width = 640, height = 480 } = {}) {
    this.name = name;
    this.luma = luma;
    this.freq = freq;
    this.fps = fps;
    this.width = width;
    this.height = height;
    this.audioTrack = null;
    this.videoTrack = null;
    this.framesSent = { audio: 0, video: 0 };
    this._timers = [];
    this.stream = new MediaStream();
    if (audio) this.addAudio();
    if (video) this.addVideo();
  }

  addAudio() {
    this._audio = new RTCAudioSource();
    this.audioTrack = this._audio.createTrack();
    this.stream.addTrack(this.audioTrack);
    const t0 = Date.now();
    let sent = 0;
    let phase = 0;
    const tick = () => {
      let due = Math.floor((Date.now() - t0) / 10) - sent;
      if (due > 5) {
        sent += due - 5; // never burst more than 50 ms of audio
        due = 5;
      }
      for (let i = 0; i < due; i++) {
        const samples = new Int16Array(AUDIO_FRAME);
        for (let n = 0; n < AUDIO_FRAME; n++) {
          samples[n] = Math.round(AUDIO_AMPLITUDE * Math.sin(phase));
          phase += (2 * Math.PI * this.freq) / SAMPLE_RATE;
        }
        try {
          this._audio.onData({ samples, sampleRate: SAMPLE_RATE, bitsPerSample: 16, channelCount: 1, numberOfFrames: AUDIO_FRAME });
        } catch {
          return;
        }
        this.framesSent.audio++;
        sent++;
      }
    };
    this._timers.push(setInterval(tick, 5));
    return this.audioTrack;
  }

  addVideo() {
    this._video = new RTCVideoSource();
    this.videoTrack = this._video.createTrack();
    this.stream.addTrack(this.videoTrack);
    const w = this.width;
    const h = this.height;
    const data = new Uint8ClampedArray((w * h * 3) / 2);
    let n = 0;
    const draw = () => {
      // flat luma = identity of the sender, +/- a small moving band so the encoder always has something new to send
      data.fill(this.luma, 0, w * h);
      const band = (n * 8) % h;
      for (let y = band; y < Math.min(h, band + 16); y++) data.fill(Math.min(255, this.luma + 12), y * w, (y + 1) * w);
      data.fill(128, w * h); // neutral chroma
      n++;
    };
    const tick = () => {
      draw();
      try {
        this._video.onFrame({ width: w, height: h, data });
      } catch {
        return;
      }
      this.framesSent.video++;
    };
    this._timers.push(setInterval(tick, Math.round(1000 / this.fps)));
    return this.videoTrack;
  }

  stop() {
    this._timers.forEach(clearInterval);
    this._timers = [];
    for (const t of [this.audioTrack, this.videoTrack]) {
      try {
        t && t.stop();
      } catch {
        /* ignore */
      }
    }
  }
}

/** Counts frames that arrive on a REMOTE track. */
class FrameCounter {
  constructor(track, label) {
    this.label = label;
    this.kind = track.kind;
    this.count = 0; // audio: frames that carry the signal (non-silent); video: decoded frames
    this.rawCount = 0;
    this.zc = 0; // zero crossings of the loud audio, for a frequency estimate
    this.nSamples = 0;
    this.firstAt = 0;
    this.lastAt = 0;
    this.maxSample = 0; // audio: peak amplitude seen
    this.lumaSum = 0; // video: mean Y over frames
    this.width = 0;
    this.height = 0;
    this.createdAt = Date.now();
    if (track.kind === 'audio') {
      this._sink = new RTCAudioSink(track);
      // libwebrtc's receive side delivers 10 ms frames of SILENCE as soon as the transport is up, even when the remote
      // side sends nothing. So a frame only counts when it carries the remote sine (peak amplitude > LOUD).
      this._sink.ondata = (d) => {
        this.rawCount++;
        const s = d.samples;
        let m = 0;
        for (let i = 0; i < s.length; i++) m = Math.max(m, Math.abs(s[i]));
        if (m > this.maxSample) this.maxSample = m;
        if (m > LOUD) {
          this._hit();
          for (let i = 1; i < s.length; i++) if (s[i - 1] < 0 !== s[i] < 0) this.zc++;
          this.nSamples += s.length;
        }
      };
    } else {
      this._sink = new RTCVideoSink(track);
      this._sink.onframe = ({ frame }) => {
        this._hit();
        this.width = frame.width;
        this.height = frame.height;
        const y = frame.data;
        let sum = 0;
        let c = 0;
        const w = frame.width;
        // sample the first 8 rows (the moving band starts at row 0, so use a column strip at the right edge instead)
        for (let row = 0; row < frame.height; row += 24) {
          sum += y[row * w + w - 5];
          c++;
        }
        this.lumaSum += sum / c;
      };
    }
  }
  _hit() {
    const now = Date.now();
    if (!this.count) this.firstAt = now;
    this.count++;
    this.lastAt = now;
  }
  get estFreqHz() {
    return this.nSamples ? (this.zc / 2) / (this.nSamples / SAMPLE_RATE) : 0;
  }
  get meanLuma() {
    return this.count ? this.lumaSum / this.count : 0;
  }
  get timeToFirstMs() {
    return this.firstAt ? this.firstAt - this.createdAt : -1;
  }
  stop() {
    try {
      this._sink.stop();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { SyntheticSource, FrameCounter };
