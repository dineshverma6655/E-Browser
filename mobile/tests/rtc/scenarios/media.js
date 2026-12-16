'use strict';
const { sleep, record } = require('../lib/harness');
const { mkPeer, dialCall, pushVideoTrack, trackCounters, wrtc } = require('../lib/helpers');
const { SyntheticSource } = require('../lib/media');

const mkSources = (ctx, a = {}, b = {}) => {
  const srcA = new SyntheticSource('A', { luma: 200, freq: 440, ...a });
  const srcB = new SyntheticSource('B', { luma: 60, freq: 880, ...b });
  ctx.onCleanup(() => {
    srcA.stop();
    srcB.stop();
  });
  return { srcA, srcB };
};

const hasKinds = (stream) => (stream ? stream.getTracks().map((t) => t.kind).sort().join('+') : 'none');

/** Wait for frames; returns ms since `t0` of the first frame (or -1). */
async function waitFrames(ctx, name, counters, kind, t0, timeoutMs = 5000, min = 1) {
  try {
    await ctx.waitFor(() => counters.count(kind) >= min, timeoutMs, name);
  } catch (e) {
    ctx.check(name, false, `${e.message} (count=${counters.count(kind)})`);
    return -1;
  }
  const c = counters.of(kind);
  const ms = c.firstAt - t0;
  ctx.check(name, true, `first frame ${ms} ms after call(), ${counters.count(kind)} frames so far`);
  return ms;
}

module.exports = [
  {
    id: 'c-video-call',
    title: 'video call: A.call(B, audio+video), B answers audio+video; both get stream; frames both ways',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx);
      const call = await dialCall(ctx, A, B, srcA, srcB);
      const { mcA, mcB, recA, recB, cA, cB, t0 } = call;
      ctx.metric('B_call_event_after_call()', call.callEventMs, 'ms');
      ctx.check("B's call event carries a MediaConnection (type=media, peer=A)", mcB.type === 'media' && mcB.peer === A.id);
      ctx.check('call() returns MediaConnection(type=media, peer=B, id mc_*)', mcA.type === 'media' && mcA.peer === B.id && /^mc_/.test(mcA.connectionId));
      const tA = await waitFrames(ctx, "A receives B's audio frames (<=5 s)", cA, 'audio', t0);
      const tA2 = await waitFrames(ctx, "A receives B's video frames (<=5 s)", cA, 'video', t0);
      const tB = await waitFrames(ctx, "B receives A's audio frames (<=5 s)", cB, 'audio', t0);
      const tB2 = await waitFrames(ctx, "B receives A's video frames (<=5 s)", cB, 'video', t0);
      ctx.metric('time_to_first_audio_frame_A', tA, 'ms');
      ctx.metric('time_to_first_video_frame_A', tA2, 'ms');
      ctx.metric('time_to_first_audio_frame_B', tB, 'ms');
      ctx.metric('time_to_first_video_frame_B', tB2, 'ms');
      ctx.check("'stream' event fired on both MediaConnections", recA.count('stream') >= 1 && recB.count('stream') >= 1, `A=${recA.count('stream')} B=${recB.count('stream')}`);
      ctx.metric('stream_events', `A=${recA.count('stream')} B=${recB.count('stream')}`);
      ctx.check('remoteStream (what the UI renders) contains audio+video on both sides', hasKinds(mcA.remoteStream) === 'audio+video' && hasKinds(mcB.remoteStream) === 'audio+video', `A=${hasKinds(mcA.remoteStream)} B=${hasKinds(mcB.remoteStream)}`);
      // steady-state rates over 3 s
      const a0 = { aA: cA.count('audio'), vA: cA.count('video'), aB: cB.count('audio'), vB: cB.count('video') };
      await sleep(3000);
      const rate = (n, base) => (n - base) / 3;
      ctx.metric('audio_frames_per_s_A<-B', rate(cA.count('audio'), a0.aA), '(10 ms frames, ideal 100)');
      ctx.metric('video_frames_per_s_A<-B', rate(cA.count('video'), a0.vA), '(ideal 15)');
      ctx.metric('audio_frames_per_s_B<-A', rate(cB.count('audio'), a0.aB), '(ideal 100)');
      ctx.metric('video_frames_per_s_B<-A', rate(cB.count('video'), a0.vB), '(ideal 15)');
      ctx.check('audio keeps flowing (>=60 frames/s) both ways', rate(cA.count('audio'), a0.aA) >= 60 && rate(cB.count('audio'), a0.aB) >= 60);
      ctx.check('video keeps flowing (>=8 fps) both ways', rate(cA.count('video'), a0.vA) >= 8 && rate(cB.count('video'), a0.vB) >= 8);
      const vA = cA.of('video');
      const vB = cB.of('video');
      ctx.metric('video_size_A<-B', `${vA.width}x${vA.height}`);
      ctx.check("video content identifies the sender: A sees B's luma (~60), B sees A's luma (~200), not echoed", Math.abs(vA.meanLuma - 60) < 25 && Math.abs(vB.meanLuma - 200) < 25, `A sees ${vA.meanLuma.toFixed(1)}, B sees ${vB.meanLuma.toFixed(1)}`);
      ctx.metric('audio_tone_A<-B', cA.of('audio').estFreqHz, 'Hz (B sends 880)');
      ctx.metric('audio_tone_B<-A', cB.of('audio').estFreqHz, 'Hz (A sends 440)');
      ctx.check("audio is the other side's tone, not an echo: A hears ~880 Hz (B), B hears ~440 Hz (A)", Math.abs(cA.of('audio').estFreqHz - 880) < 60 && Math.abs(cB.of('audio').estFreqHz - 440) < 40, `A=${cA.of('audio').estFreqHz.toFixed(0)} B=${cB.of('audio').estFreqHz.toFixed(0)}`);
      ctx.check("audio is real signal, not silence (peak amplitude > 1000)", cA.of('audio').maxSample > 1000 && cB.of('audio').maxSample > 1000, `peaks ${cA.of('audio').maxSample}/${cB.of('audio').maxSample}`);
      const okStates = (rec) => rec.events.filter((e) => e.n === 'iceStateChanged').map((e) => e.a[0]);
      ctx.metric('ice_states_A', okStates(recA).join('>'));
      ctx.metric('ice_states_B', okStates(recB).join('>'));
      ctx.check('ICE reached connected/completed on both sides', ['connected', 'completed'].some((s) => okStates(recA).includes(s)) && ['connected', 'completed'].some((s) => okStates(recB).includes(s)));
      ctx.check('no unexpected close/error on the media connections', recA.count('close') + recB.count('close') + recA.count('error') + recB.count('error') === 0);
    },
  },

  {
    id: 'd1-voice-answer-then-camera',
    title: 'caller sends video; callee answers AUDIO-ONLY then switches camera on via replaceTrack (no new call)',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx, {}, { video: false });
      const call = await dialCall(ctx, A, B, srcA, srcB);
      const { mcA, mcB, recA, recB, cA, cB, t0 } = call;
      await waitFrames(ctx, "A receives B's audio (audio-only answer)", cA, 'audio', t0);
      await waitFrames(ctx, "B receives A's audio", cB, 'audio', t0);
      await waitFrames(ctx, "B receives A's video", cB, 'video', t0);
      // B's answer SDP must have kept the video line sendrecv even without a track
      const dirs = mcB.peerConnection.getTransceivers().map((t) => `${t.receiver.track.kind}:${t.direction}`).join(',');
      ctx.metric('B_transceivers_after_answer', dirs);
      ctx.check('B answered with a sendrecv video transceiver (answer() ordering logic)', /video:sendrecv/.test(dirs), dirs);
      await sleep(1500);
      const before = cA.count('video');
      ctx.check("before the camera is on, A receives NO video frames from B", before === 0, `frames=${before}`);
      const calls0 = A.rec.count('call') + B.rec.count('call');
      // B switches the camera on
      srcB.addVideo();
      const tCam = Date.now();
      const r = await pushVideoTrack(mcB.peerConnection, srcB.videoTrack);
      ctx.check('pushVideoTrack: sender found and sender.track === new track', r.ok, r.why);
      await ctx.tryWait("A starts receiving B's video frames without a new call (<=5 s)", () => cA.count('video') >= 3, 5000);
      const vf = cA.of('video');
      ctx.metric('camera_on_to_first_video_frame_at_A', vf.firstAt ? vf.firstAt - tCam : -1, 'ms');
      ctx.check("the video A receives is B's camera (luma ~60)", vf.count > 0 && Math.abs(vf.meanLuma - 60) < 25, `meanLuma=${vf.meanLuma.toFixed(1)}`);
      ctx.check('no new call happened (no extra call events, same MediaConnections still open)', A.rec.count('call') + B.rec.count('call') === calls0 && mcA.open !== undefined && recA.count('close') + recB.count('close') === 0);
      const inStream = mcA.remoteStream && mcA.remoteStream.getVideoTracks().some((t) => cA.byId.has(t.id));
      ctx.check("A's remoteStream (the UI's stream) contains the video track that now carries frames", !!inStream, hasKinds(mcA.remoteStream));
      ctx.metric('stream_events_A', recA.count('stream'));
    },
  },

  {
    id: 'd2-voice-both-cameras-on',
    title: 'voice call (both audio-only), then BOTH sides switch camera on with replaceTrack',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx, { video: false }, { video: false });
      const call = await dialCall(ctx, A, B, srcA, srcB);
      const { mcA, mcB, recA, recB, cA, cB, t0 } = call;
      await waitFrames(ctx, 'A receives audio', cA, 'audio', t0);
      await waitFrames(ctx, 'B receives audio', cB, 'audio', t0);
      const dA = mcA.peerConnection.getTransceivers().map((t) => `${t.receiver.track.kind}:${t.direction}`).join(',');
      const dB = mcB.peerConnection.getTransceivers().map((t) => `${t.receiver.track.kind}:${t.direction}`).join(',');
      ctx.metric('transceivers_A', dA);
      ctx.metric('transceivers_B', dB);
      ctx.check('both sides negotiated audio AND a sendrecv video line', /video:sendrecv/.test(dA) && /video:sendrecv/.test(dB), `A=${dA} B=${dB}`);
      ctx.check('no video flows yet', cA.count('video') === 0 && cB.count('video') === 0);
      srcA.addVideo();
      srcB.addVideo();
      const tCam = Date.now();
      const rA = await pushVideoTrack(mcA.peerConnection, srcA.videoTrack);
      const rB = await pushVideoTrack(mcB.peerConnection, srcB.videoTrack);
      ctx.check('A: pushVideoTrack ok (caller side, transceiver created with addTransceiver)', rA.ok, rA.why);
      ctx.check('B: pushVideoTrack ok (callee side)', rB.ok, rB.why);
      await ctx.tryWait("B starts receiving A's video (<=5 s)", () => cB.count('video') >= 3, 5000);
      await ctx.tryWait("A starts receiving B's video (<=5 s)", () => cA.count('video') >= 3, 5000);
      ctx.metric('A<-B first video after camera-on', cA.of('video') && cA.of('video').firstAt ? cA.of('video').firstAt - tCam : -1, 'ms');
      ctx.metric('B<-A first video after camera-on', cB.of('video') && cB.of('video').firstAt ? cB.of('video').firstAt - tCam : -1, 'ms');
      ctx.check('identities right: A sees luma ~60 (B), B sees luma ~200 (A)', cA.of('video').count > 0 && Math.abs(cA.of('video').meanLuma - 60) < 25 && Math.abs(cB.of('video').meanLuma - 200) < 25, `A sees ${cA.of('video').meanLuma.toFixed(1)}, B sees ${cB.of('video').meanLuma.toFixed(1)}`);
            const a1 = cA.count('audio');
      await sleep(500);
      ctx.check('audio count still increasing', cA.count('audio') > a1);
      ctx.check('no close/error events', recA.count('close') + recB.count('close') + recA.count('error') + recB.count('error') === 0);
    },
  },

  {
    id: 'd3-caller-voice-callee-video',
    title: 'caller audio-only, callee answers with audio+video: callee video reaches the caller',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx, { video: false }, {});
      const call = await dialCall(ctx, A, B, srcA, srcB);
      const { cA, cB, t0 } = call;
      await waitFrames(ctx, "A receives B's audio", cA, 'audio', t0);
      await waitFrames(ctx, "A receives B's video", cA, 'video', t0);
      await waitFrames(ctx, "B receives A's audio", cB, 'audio', t0);
      await sleep(1200);
      ctx.check('B (callee) gets no video from the audio-only caller', cB.count('video') === 0, 'frames=' + cB.count('video'));
    },
  },

  {
    id: 'o-answer-without-stream',
    title: 'answer() with NO stream (mic denied): call still connects; tracks attached later with replaceTrack flow',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx, {}, { audio: false, video: false });
      const call = await dialCall(ctx, A, B, srcA, srcB, { answerStream: undefined });
      const { mcA, mcB, recA, cA, cB, t0 } = call;
      await waitFrames(ctx, "B receives A's audio", cB, 'audio', t0);
      await waitFrames(ctx, "B receives A's video", cB, 'video', t0);
      ctx.check("A got a 'stream' event even though B sent nothing", recA.count('stream') >= 1, `stream events=${recA.count('stream')}`);
      ctx.check('A receives nothing from B yet', cA.count('audio') === 0 && cA.count('video') === 0);
      const dirs = mcB.peerConnection.getTransceivers().map((t) => `${t.receiver.track.kind}:${t.direction}`).join(',');
      ctx.metric('B_transceivers', dirs);
      ctx.check('B answered both lines sendrecv (so tracks can be added later)', /audio:sendrecv/.test(dirs) && /video:sendrecv/.test(dirs), dirs);
      srcB.addAudio();
      srcB.addVideo();
      const aSender = mcB.peerConnection.getTransceivers().find((t) => t.receiver.track.kind === 'audio').sender;
      await aSender.replaceTrack(srcB.audioTrack);
      const r = await pushVideoTrack(mcB.peerConnection, srcB.videoTrack);
      ctx.check('replaceTrack(audio) and replaceTrack(video) succeeded', aSender.track === srcB.audioTrack && r.ok, r.why);
      await ctx.tryWait("A starts receiving B's audio", () => cA.count('audio') >= 5, 5000);
      await ctx.tryWait("A starts receiving B's video", () => cA.count('video') >= 3, 5000);
    },
  },

  {
    id: 'e-delayed-answer',
    title: 'B answers 2 s after the OFFER: ICE candidates arriving before answer() are buffered; call connects',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx);
      const call = await dialCall(ctx, A, B, srcA, srcB, { answerDelay: 2000 });
      const { mcA, mcB, cA, cB, recA, recB } = call;
      await sleep(1500);
      const pend = mcB.pending.length;
      ctx.metric('B_buffered_candidates_before_answer', pend);
      ctx.check('B buffered the early ICE candidates (pending > 0) and has no RTCPeerConnection yet', pend > 0 && mcB.peerConnection === null, `pending=${pend} pc=${mcB.peerConnection}`);
      await call.answerPromise;
      const tAns = call.answeredAt;
      await ctx.tryWait("A receives B's audio after the delayed answer", () => cA.count('audio') > 0, 8000);
      await ctx.tryWait("B receives A's video after the delayed answer", () => cB.count('video') > 0, 8000);
      await ctx.tryWait("A receives B's video", () => cA.count('video') > 0, 8000);
      ctx.metric('answer_to_first_audio_A', cA.of('audio').firstAt - tAns, 'ms');
      ctx.metric('answer_to_first_video_B', cB.of('video').firstAt - tAns, 'ms');
      ctx.check("'stream' event on both sides", recA.count('stream') >= 1 && recB.count('stream') >= 1);
      ctx.check('buffer drained after answer', mcB.pending.length === 0, `pending=${mcB.pending.length}`);
      ctx.check('no close/error', recA.count('close') + recB.count('close') + recA.count('error') + recB.count('error') === 0);
    },
  },

  {
    id: 'e2-very-late-answer',
    title: 'B answers 12 s after the OFFER (longer than the 5 s EXPIRE window and the 5 s heartbeat)',
    timeoutMs: 60000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx);
      const call = await dialCall(ctx, A, B, srcA, srcB, { answerDelay: 12000 });
      await call.answerPromise;
      const { cA, cB } = call;
      await ctx.tryWait("A receives B's audio", () => cA.count('audio') > 0, 8000);
      await ctx.tryWait("B receives A's video", () => cB.count('video') > 0, 8000);
      ctx.check('A saw no peer error while waiting', A.errors.length === 0, A.errors.map((e) => e.type));
    },
  },

  {
    id: 'i1-redial-close-old-immediately',
    title: 'redial: A dials a 2nd MediaConnection while the 1st is active; both sides replace it (app logic: close old at once)',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx);
      const first = await dialCall(ctx, A, B, srcA, srcB);
      await ctx.waitFor(() => first.cA.count('video') > 3 && first.cB.count('video') > 3, 8000, 'first call media');
      const old = first.mcA;
      const oldB = first.mcB;
      // --- callee side (hooks: peer.on('call')): answer new, then close previous
      let previousB = oldB;
      let newB = null;
      const got2 = new Promise((res) =>
        B.peer.on('call', (inc) => {
          if (inc === oldB) return;
          newB = inc;
          inc.answer(srcB.stream);
          if (previousB && previousB !== inc) previousB.close();
          res(inc);
        })
      );
      // --- caller side (hooks: redial): next = peer.call(); old.close()
      const t0 = Date.now();
      const next = A.peer.call(B.id, srcA.stream);
      const recNextA = record(next, ['stream', 'close', 'error']);
      old.close();
      const incoming2 = await got2;
      const recNextB = record(incoming2, ['stream', 'close', 'error']);
      const cA2 = trackCounters(next, 'A2<-B');
      const cB2 = trackCounters(incoming2, 'B2<-A');
      ctx.onCleanup(() => {
        cA2.stop();
        cB2.stop();
      });
      ctx.check('second MediaConnection has a different connectionId', next.connectionId !== old.connectionId && incoming2.connectionId === next.connectionId);
      ctx.check("old connection closed on A (its 'close' event fired) and on B", first.recA.count('close') === 1 && first.recB.count('close') === 1, `A=${first.recA.count('close')} B=${first.recB.count('close')}`);
      await ctx.tryWait("new stream event on A", () => recNextA.count('stream') >= 1, 8000);
      await ctx.tryWait("new stream event on B", () => recNextB.count('stream') >= 1, 8000);
      await ctx.tryWait("A receives video of the NEW connection", () => cA2.count('video') >= 3, 8000);
      await ctx.tryWait("B receives video of the NEW connection", () => cB2.count('video') >= 3, 8000);
      await ctx.tryWait("A receives audio of the NEW connection", () => cA2.count('audio') >= 20, 8000);
      await ctx.tryWait("B receives audio of the NEW connection", () => cB2.count('audio') >= 20, 8000);
      ctx.metric('switch_time_to_first_video_A', cA2.of('video').firstAt - t0, 'ms');
      ctx.metric('switch_time_to_first_video_B', cB2.of('video').firstAt - t0, 'ms');
      ctx.check("A's remoteStream and B's remoteStream now belong to the new connection", next.remoteStream && incoming2.remoteStream && next.remoteStream !== old.remoteStream);
      await sleep(3000);
      ctx.check('the new connection survived the old one being torn down (still flowing after 3 s)', cA2.count('video') > 10 && cB2.count('video') > 10 && recNextA.count('close') + recNextB.count('close') === 0, `A2 video=${cA2.count('video')} B2 video=${cB2.count('video')}`);
      const internalsA = A.peer.connections.size;
      const internalsB = B.peer.connections.size;
      ctx.check('each Peer tracks exactly one live connection (old one removed from the map)', internalsA === 1 && internalsB === 1, `A=${internalsA} B=${internalsB}`);
    },
  },

  {
    id: 'i2-redial-close-old-after-stream',
    title: 'redial variant (hook pushVideoTrack fallback): old call closed only after the new one streams',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = mkSources(ctx);
      const first = await dialCall(ctx, A, B, srcA, srcB);
      await ctx.waitFor(() => first.cA.count('audio') > 20 && first.cB.count('audio') > 20, 8000, 'first call media');
      let newB = null;
      const got2 = new Promise((res) =>
        B.peer.on('call', (inc) => {
          if (inc === first.mcB) return;
          newB = inc;
          inc.answer(srcB.stream);
          res(inc);
        })
      );
      const next = A.peer.call(B.id, srcA.stream);
      const recNextA = record(next, ['stream', 'close', 'error']);
      next.on('stream', () => first.mcA.close());
      const incoming2 = await got2;
      incoming2.on('stream', () => first.mcB.close());
      const recNextB = record(incoming2, ['stream', 'close']);
      const cA2 = trackCounters(next, 'A2');
      const cB2 = trackCounters(incoming2, 'B2');
      ctx.onCleanup(() => {
        cA2.stop();
        cB2.stop();
      });
      await ctx.tryWait("A gets the new stream", () => recNextA.count('stream') >= 1, 8000);
      await ctx.tryWait("both old connections end up closed", () => first.recA.count('close') >= 1 && first.recB.count('close') >= 1, 8000);
      await ctx.tryWait("A receives audio+video on the new connection", () => cA2.count('audio') >= 20 && cA2.count('video') >= 3, 8000);
      await ctx.tryWait("B receives audio+video on the new connection", () => cB2.count('audio') >= 20 && cB2.count('video') >= 3, 8000);
      ctx.check('new connection still alive', recNextA.count('close') === 0 && recNextB.count('close') === 0);
    },
  },
];
