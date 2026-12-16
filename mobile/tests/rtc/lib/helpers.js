'use strict';
const wrtc = require('@roamhq/wrtc');
const { randomPeerId, record, sleep } = require('./harness');
const { FrameCounter } = require('./media');

/** Creates a Peer exactly the way the app does (hooks/usePermanentP2P.ts initPeer). */
async function mkPeer(ctx, env, id = randomPeerId(), { waitOpen = true } = {}) {
  const peer = new env.App.Peer(id, { config: { iceServers: [], iceCandidatePoolSize: 4 } });
  const rec = record(peer, ['open', 'disconnected', 'error', 'close', 'call', 'connection']);
  const errors = [];
  peer.on('error', (e) => errors.push(e));
  ctx.onCleanup(() => peer.destroy());
  const o = { peer, id, rec, errors, openMs: -1 };
  if (waitOpen) {
    const t = Date.now();
    await ctx.waitFor(() => peer.open, 5000, `peer ${id} open`);
    o.openMs = Date.now() - t;
  }
  return o;
}

/** Counts frames on every remote track of a MediaConnection (receivers of its RTCPeerConnection + its remoteStream). */
function trackCounters(mc, label) {
  const byId = new Map();
  const api = {
    label,
    byId,
    refresh() {
      const tracks = [];
      const pc = mc.peerConnection;
      if (pc) for (const r of pc.getReceivers()) if (r.track) tracks.push(r.track);
      if (mc.remoteStream) for (const t of mc.remoteStream.getTracks()) tracks.push(t);
      for (const t of tracks) if (!byId.has(t.id)) byId.set(t.id, new FrameCounter(t, label));
    },
    of(kind) {
      this.refresh();
      return Array.from(byId.values()).filter((c) => c.kind === kind).sort((a, b) => b.count - a.count)[0] || null;
    },
    count(kind) {
      const c = this.of(kind);
      return c ? c.count : 0;
    },
    stop() {
      byId.forEach((c) => c.stop());
    },
  };
  return api;
}

/**
 * Dials A -> B like the app: B answers on its 'call' event. Resolves when both MediaConnections exist.
 *   opts.answerDelay  ms to wait before answer()
 *   opts.answerStream stream B answers with (undefined => answer() with no argument)
 */
async function dialCall(ctx, A, B, srcA, srcB, opts = {}) {
  const gotCall = ctx.armed(B.peer, 'call', 8000, '(B call event)');
  const t0 = Date.now();
  const localA = srcA ? srcA.stream : new wrtc.MediaStream();
  const mcA = A.peer.call(B.id, localA);
  const recA = record(mcA, ['stream', 'close', 'error', 'iceStateChanged']);
  const {
    args: [incoming],
    ms: callMs,
  } = await gotCall;
  const recB = record(incoming, ['stream', 'close', 'error', 'iceStateChanged']);
  const out = { mcA, mcB: incoming, recA, recB, t0, callEventMs: callMs };
  const answerNow = () => {
    out.answeredAt = Date.now();
    if (opts.answerStream === undefined && srcB) incoming.answer(srcB.stream);
    else incoming.answer(opts.answerStream);
  };
  if (opts.answerDelay) {
    out.answerPromise = sleep(opts.answerDelay).then(answerNow);
    if (opts.awaitAnswerDelay) await out.answerPromise;
  } else answerNow();
  out.cA = trackCounters(mcA, 'A<-B');
  out.cB = trackCounters(incoming, 'B<-A');
  // attach the sinks as soon as the remote tracks exist, so time-to-first-frame is not skewed by when the test polls
  const eager = setInterval(() => {
    out.cA.refresh();
    out.cB.refresh();
  }, 4);
  ctx.onCleanup(() => {
    clearInterval(eager);
    out.cA.stop();
    out.cB.stop();
  });
  return out;
}

/** The app's pushVideoTrack(): put a camera track into a live call with replaceTrack, no new call. */
async function pushVideoTrack(pc, track) {
  const sender =
    pc.getSenders().find((s) => s.track && s.track.kind === 'video') ||
    pc.getTransceivers().find((t) => (t.receiver && t.receiver.track && t.receiver.track.kind === 'video') || t.kind === 'video')?.sender;
  if (!sender) return { ok: false, why: 'no video sender' };
  await sender.replaceTrack(track);
  return { ok: sender.track === track, sender, why: sender.track === track ? '' : 'sender.track !== track after replaceTrack (errors: ' + (sender.replaceErrors || []).map((e) => e.message) + ')' };
}

module.exports = { mkPeer, trackCounters, dialCall, pushVideoTrack, wrtc };
