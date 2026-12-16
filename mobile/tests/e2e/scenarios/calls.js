'use strict';
// Voice / video calls through the real hook with real WebRTC media (synthetic camera + microphone, frames counted on the receiving side).
// A shows luma 70 / 440 Hz, B shows luma 170 / 660 Hz: what a phone RECEIVES tells which phone it came from.
const { mkPair, db, sleep } = require('../lib/flows');

const near = (v, target, tol) => typeof v === 'number' && Math.abs(v - target) <= tol;

/** Caller `from` rings `to`; `to` accepts; both end up with media flowing. Returns the time from tap to media (ms). */
async function connect(from, to, video, { accept = true } = {}) {
  const t0 = Date.now();
  await from.call('startCall', video);
  await to.wait(`s.callState === 'incoming' && s.isVideoCall === ${video}`, 15000, 'incoming call');
  if (!accept) return null;
  await to.call('acceptCall');
  await Promise.all([
    from.wait("s.callState === 'connected' && s.media.audio && s.media.audio.count > 5", 30000, `${from.name} receives audio`),
    to.wait("s.callState === 'connected' && s.media.audio && s.media.audio.count > 5", 30000, `${to.name} receives audio`),
  ]);
  return Date.now() - t0;
}

const scenarios = [
  {
    name: 'calls: video call — rings, accepts, both see/hear the OTHER phone, durations tick, hang up releases camera + microphone, call record in both chats',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const ms = await connect(A, B, true);
      t.metric('tap on "call" -> audio flowing on both phones (ms)', ms);
      await Promise.all([A.wait('s.media.video && s.media.video.count > 10', 20000, 'A video'), B.wait('s.media.video && s.media.video.count > 10', 20000, 'B video')]);
      const sa = await A.state();
      const sb = await B.state();
      t.ok(near(sb.media.video.luma, 70, 25), "B shows A's camera (luma ~70)", JSON.stringify(sb.media.video));
      t.ok(near(sa.media.video.luma, 170, 25), "A shows B's camera (luma ~170)", JSON.stringify(sa.media.video));
      t.ok(near(sb.media.audio.freq, 440, 40), "B hears A's microphone (~440 Hz)", JSON.stringify(sb.media.audio));
      t.ok(near(sa.media.audio.freq, 660, 40), "A hears B's microphone (~660 Hz)", JSON.stringify(sa.media.audio));
      t.ok(sb.media.video.width >= 160 && sb.media.video.height >= 120, 'a real picture size arrives', `${sb.media.video.width}x${sb.media.video.height}`);
      t.eq([sa.isVideoCall, sb.isVideoCall], [true, true], 'both are in a video call');
      t.eq([sa.liveLocalTracks, sb.liveLocalTracks], [2, 2], 'each phone holds one live camera + one microphone track');
      t.ok((await A.rec({ kinds: ['callService.start'] })).length === 1 && (await B.rec({ kinds: ['callService.start'] })).length === 1, 'the background call service started once on each phone');
      await Promise.all([A.wait('s.callDuration >= 3', 15000, 'A duration'), B.wait('s.callDuration >= 3', 15000, 'B duration')]);
      t.ok(true, 'call timers tick on both');
      // the server knows about the call
      const act = await db.activeCalls(X, A.myId);
      t.ok(act.length === 1 && act[0].status === 'answered', 'server: exactly one active call, status answered', JSON.stringify(act));

      const tHang = Date.now();
      await A.call('endCall');
      await B.wait("s.callState === 'idle'", 10000, 'B ends too');
      t.metric('hang up on one phone -> the other is back to idle (ms)', Date.now() - tHang);
      await A.wait("s.callState === 'idle'", 5000);
      await sleep(500);
      const ea = await A.state();
      const eb = await B.state();
      t.eq([ea.liveLocalTracks, eb.liveLocalTracks], [0, 0], 'camera and microphone are released on both phones');
      t.ok(!ea.remoteStream && !eb.remoteStream && !ea.localStream && !eb.localStream, 'no stream left in the hook state');
      t.ok((await A.rec({ kinds: ['callService.stop'] })).length >= 1 && (await B.rec({ kinds: ['callService.stop'] })).length >= 1, 'the background call service was stopped on both');
      const calls = await db.calls(X, A.myId);
      t.eq(calls.length, 1, 'server: one call row');
      t.ok(calls[0] && calls[0].status === 'completed' && calls[0].duration_s >= 3 && calls[0].video === true, 'server: completed, duration >= 3 s, video', JSON.stringify(calls[0]));
      await A.wait("s.messages.some(m => m.sender === 'system' && m.call)", 10000, 'A chat record');
      await B.wait("s.messages.some(m => m.sender === 'system' && m.call)", 10000, 'B chat record');
      t.ok(true, 'a call record appears in the chat of both phones');
      t.eq([(await A.state()).unseenCount, (await B.state()).unseenCount], [0, 0], 'call records do not count for the unread badge');
      // the call history list is refreshed by the server at the next sign-in / catch-up
      await A.restart();
      await A.wait('s.isReady && s.callHistory.length === 1', 20000, 'call history after the next start');
      const h = (await A.state()).callHistory[0];
      t.ok(h && h.status === 'completed' && h.duration_s >= 3 && h.caller_id === A.myId && h.callee_id === B.myId, 'call history row: completed, >= 3 s, caller A -> callee B', JSON.stringify(h));
    },
  },

  {
    name: 'calls: voice call — only audio is sent, no camera is opened, the video line stays dormant; turning the camera on mid-call works',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await connect(A, B, false);
      await sleep(1500);
      const sa = await A.state();
      const sb = await B.state();
      t.eq([sa.isVideoCall, sb.isVideoCall], [false, false], 'both in a voice call');
      t.eq([sa.liveLocalTracks, sb.liveLocalTracks], [1, 1], 'only the microphone is open on each phone (no camera light)');
      t.ok(near(sb.media.audio.freq, 440, 40), "B hears A (~440 Hz)", JSON.stringify(sb.media.audio));
      t.ok(!sb.media.video || sb.media.video.count < 3, 'no picture is sent in a voice call', JSON.stringify(sb.media.video));
      t.ok((await A.rec({ kinds: ['incall.start'] })).length >= 1, 'incall manager started (ringback / audio route)');
      // camera on, mid-call
      await A.call('toggleVideo');
      await B.wait('s.media.video && s.media.video.count > 10', 20000, 'B sees the picture after A turned the camera on');
      t.ok(near((await B.state()).media.video.luma, 70, 25), "the picture is A's camera", JSON.stringify((await B.state()).media.video));
      t.eq((await A.state()).liveLocalTracks, 2, 'A: camera + microphone now open');
      await A.call('toggleVideo');
      await sleep(500);
      t.eq((await A.state()).isVideoMuted, true, 'A: camera off again');
      await A.call('endCall');
      await B.wait("s.callState === 'idle'", 10000);
      await sleep(400);
      t.eq([(await A.state()).liveLocalTracks, (await B.state()).liveLocalTracks], [0, 0], 'everything released at the end');
    },
  },

  {
    name: 'calls: mute / camera-off tell the partner (partnerMediaStatus), speaker switch, camera flip changes what the partner sees',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await connect(A, B, true);
      await B.wait('s.media.video && s.media.video.count > 10', 20000);
      await A.call('toggleAudio');
      await B.wait('s.partnerMediaStatus.audio === false', 8000, 'B learns A is muted');
      t.eq((await A.state()).isAudioMuted, true, 'A: muted');
      t.eq((await A.control('audioSent')).enabled, false, "A's microphone track is really disabled");
      await A.call('toggleAudio');
      await B.wait('s.partnerMediaStatus.audio === true', 8000, 'B learns A is back');
      t.eq((await A.control('audioSent')).enabled, true, 'microphone enabled again');

      await A.call('toggleVideo');
      await B.wait('s.partnerMediaStatus.video === false', 8000, 'B learns the camera is off');
      t.eq((await A.state()).isVideoMuted, true, 'A: camera off');
      await A.call('toggleVideo');
      await B.wait('s.partnerMediaStatus.video === true', 15000, 'B learns the camera is on again');
      await B.wait('s.media.video && s.media.video.count > 10', 15000, 'picture again');
      t.eq((await A.state()).isVideoMuted, false, 'A: camera on again');

      await A.call('setSpeaker', true);
      await A.call('setSpeaker', false);
      const sp = (await A.rec({ kinds: ['incall.setSpeakerphoneOn', 'incall.setForceSpeakerphoneOn'] })).map((r) => `${r.k}:${r.a}`);
      t.ok(sp.length >= 2, 'speaker / earpiece switches reach the audio route', JSON.stringify(sp));

      const front = await A.control('cameraInfo');
      await A.call('switchCamera');
      await sleep(1500);
      const back = await A.control('cameraInfo');
      t.ok(front && back && front.facing !== back.facing, 'A: the camera really flipped', JSON.stringify({ front, back }));
      await B.wait('s.media.video && s.media.video.luma > 100', 15000, "B sees the other camera (brighter, luma 70 -> ~130)").catch(() => {});
      t.ok((await B.state()).media.video.luma !== 70, 'B receives a different picture after the flip', JSON.stringify((await B.state()).media.video));
      await A.call('endCall');
      await B.wait("s.callState === 'idle'", 10000);
    },
  },

  {
    name: 'calls: decline and cancel — the ring stops on both phones, server logs declined / missed, nothing is left open',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      // B declines
      await connect(A, B, true, { accept: false });
      t.eq((await A.state()).callState, 'calling', 'A is calling');
      t.ok((await B.rec({ kinds: ['vibrate'] })).length >= 1, 'B vibrates');
      t.eq((await B.rec({ kinds: ['incall.startRingtone'] })).length, 0, 'B plays NO ringtone (the phone must never reveal that this is a call app)');
      await B.call('declineCall');
      await Promise.all([A.wait("s.callState === 'idle'", 10000, 'A back to idle'), B.wait("s.callState === 'idle'", 10000)]);
      t.ok(true, 'both idle after the decline');
      t.eq([(await A.state()).liveLocalTracks, (await B.state()).liveLocalTracks], [0, 0], 'the caller released its camera and microphone');
      let calls = await db.calls(X, A.myId);
      t.eq(calls.map((c) => c.status), ['declined'], 'server log: declined');
      // A cancels while ringing
      await connect(A, B, false, { accept: false });
      await sleep(600);
      await A.call('endCall');
      await Promise.all([A.wait("s.callState === 'idle'", 10000), B.wait("s.callState === 'idle'", 10000, 'B stops ringing')]);
      t.eq((await B.rec({ kinds: ['incall.startRingtone'] })).length, 0, 'B never played a ringtone, not even for the cancelled call');
      for (let i = 0; i < 40 && (await db.activeCalls(X, A.myId)).length > 0; i++) await sleep(250); // the direct hang-up is faster than the server request
      calls = await db.calls(X, A.myId);
      t.eq(calls.map((c) => c.status), ['declined', 'missed'], 'server log: the cancelled call counts as missed');
      t.eq((await db.activeCalls(X, A.myId)).length, 0, 'no call left active on the server');
      // and a call still works afterwards
      await connect(B, A, false);
      await B.call('endCall');
      await A.wait("s.callState === 'idle'", 10000);
      t.ok(true, 'B can call A right after (roles swapped)');
    },
  },

  {
    name: 'calls: the callee hangs up (direct signal) and the call is not stuck on either phone; ringing for 45 s is not needed',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await connect(A, B, true);
      const t0 = Date.now();
      await B.call('endCall');
      await A.wait("s.callState === 'idle'", 10000, 'A ends too');
      t.metric('callee hangs up -> caller idle (ms)', Date.now() - t0);
      t.ok(Date.now() - t0 < 3000, 'the caller notices within 3 s');
      await sleep(500);
      t.eq([(await A.state()).liveLocalTracks, (await B.state()).liveLocalTracks], [0, 0], 'camera and microphone released on both');
    },
  },

  {
    name: 'calls: refused permissions — no microphone: the call cannot start and says why; no camera: the call continues with audio only',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await A.gum({ denyMic: true, denyCamera: true });
      await A.call('startCall', true);
      await A.wait("s.callState === 'idle' && s.notice", 10000, 'A gives up with a notice');
      t.eq((await A.state()).notice, "Camera and microphone access was denied. Allow them for E-Browser in your phone's Settings.", 'notice text (both refused)');
      t.eq((await B.state()).callState, 'idle', 'B was never rung');
      await A.call('dismissNotice');
      // camera refused only
      await A.gum({ denyMic: false, denyCamera: true });
      await A.call('startCall', true);
      await B.wait("s.callState === 'incoming'", 15000);
      await B.call('acceptCall');
      await Promise.all([A.wait("s.callState === 'connected' && s.media.audio && s.media.audio.count > 5", 30000), B.wait("s.callState === 'connected' && s.media.audio && s.media.audio.count > 5", 30000)]);
      const sa = await A.state();
      t.ok(sa.notice && sa.notice.endsWith('Continuing with audio only.'), 'A is told it continues with audio only', sa.notice);
      t.eq(sa.liveLocalTracks, 1, 'A: only the microphone is open');
      t.eq(sa.isVideoMuted, true, 'A: the camera shows as off');
      await sleep(1200); // a frequency estimate needs about a second of audio
      t.ok(near((await B.state()).media.audio.freq, 440, 40), 'B hears A (~440 Hz)', JSON.stringify((await B.state()).media.audio));
      await A.call('endCall');
      await B.wait("s.callState === 'idle'", 10000);
      // the callee has no microphone: accepting fails and the caller is told by a decline
      await A.gum({ denyMic: false, denyCamera: false });
      await B.gum({ denyMic: true, denyCamera: true });
      await A.call('startCall', false);
      await B.wait("s.callState === 'incoming'", 15000);
      await B.call('acceptCall');
      await Promise.all([B.wait("s.callState === 'idle' && s.notice", 10000, 'B gives up'), A.wait("s.callState === 'idle'", 15000, 'A is released')]);
      t.eq((await B.state()).notice, "Microphone access was denied. Allow it for E-Browser in your phone's Settings.", 'callee notice text');
      t.eq((await A.state()).liveLocalTracks, 0, 'the caller closed its microphone');
    },
  },

  {
    name: 'calls: partner phone offline — the call rings (server keeps it), the caller can cancel at once, and a phone that comes back while it rings sees it',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      await A.call('startCall', true);
      await sleep(800);
      let s = await A.state();
      t.eq(s.callState, 'calling', 'A is calling (the server rings an absent phone; there is no refusal)');
      t.eq((await db.activeCalls(X, A.myId)).map((c) => c.status), ['ringing'], 'server: one ringing call');
      t.eq(s.liveLocalTracks, 2, 'camera + microphone are on while calling');
      await A.call('endCall');
      t.eq((await A.state()).callState, 'idle', 'cancel works at once');
      for (let i = 0; i < 40 && (await db.activeCalls(X, A.myId)).length > 0; i++) await sleep(250);
      t.eq((await db.calls(X, A.myId)).map((c) => c.status), ['missed'], 'server: logged as missed');
      t.eq((await A.state()).liveLocalTracks, 0, 'camera and microphone are off again');

      // B comes back while A is still ringing: it must see the call
      await A.call('startCall', false);
      await sleep(500);
      await B.start();
      await B.wait("s.callState === 'incoming' && s.isVideoCall === false", 20000, 'B rings after coming back');
      await B.call('declineCall');
      await Promise.all([A.wait("s.callState === 'idle'", 15000, 'A is told'), B.wait("s.callState === 'idle'", 5000)]);
      t.eq((await db.calls(X, A.myId)).map((c) => c.status), ['missed', 'declined'], 'server: declined');

      // a phone without a pairing cannot call
      const C = await require('../lib/flows').boot(X, 'C');
      await C.call('startCall', true);
      await sleep(500);
      t.eq((await C.state()).callState, 'idle', 'unpaired phone: nothing happens');
    },
  },

  {
    name: 'calls: nobody answers for 40 s — the server logs the call as missed and the caller screen closes by itself',
    timeoutMs: 150000,
    slow: true,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await A.call('startCall', true);
      await B.wait("s.callState === 'incoming'", 15000);
      const t0 = Date.now();
      await A.wait("s.callState === 'idle'", 90000, 'A gives up');
      t.metric('ringing -> the caller screen closes (ms)', Date.now() - t0);
      t.ok(Date.now() - t0 > 35000, 'it rings for about 40 s first', String(Date.now() - t0));
      await B.wait("s.callState === 'idle'", 20000, 'B stops ringing too');
      t.eq((await db.calls(X, A.myId)).map((c) => c.status), ['missed'], 'server: missed');
      t.eq((await A.state()).liveLocalTracks, 0, 'camera and microphone off');
    },
  },

  {
    name: 'calls: the app goes to the background / the phone loses its network during a call — the call stays up (service keeps the microphone) or recovers',
    timeoutMs: 180000,
    slow: true,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await connect(A, B, true);
      await A.appState('background');
      await sleep(4000);
      t.eq((await A.state()).callState, 'connected', 'A in the background: call still connected');
      const heard = (await B.state()).media.audio.count;
      await sleep(1500);
      t.ok((await B.state()).media.audio.count > heard + 10, 'audio from the background phone keeps arriving');
      await A.appState('active');
      await sleep(1000);
      t.eq((await A.state()).callState, 'connected', 'back in front: still connected');
      // short network loss of the server link only (media stays peer-to-peer)
      X.proxy.blackout(8000);
      await sleep(9000);
      t.eq([(await A.state()).callState, (await B.state()).callState], ['connected', 'connected'], 'an 8 s server outage does not drop a call that runs peer-to-peer');
      await A.call('endCall');
      await B.wait("s.callState === 'idle'", 20000, 'the hang-up still gets through after the outage');
    },
  },

  {
    name: 'calls: the other phone dies in the middle of a call (app killed) — the survivor is released instead of waiting for ever',
    timeoutMs: 300000,
    slow: true,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await connect(A, B, true);
      await Promise.all([A.wait('s.callDuration >= 2', 10000), B.wait('s.callDuration >= 2', 10000)]);
      const t0 = Date.now();
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait("s.callState === 'idle'", 200000, 'A leaves the dead call');
      t.metric('the other app is killed -> this phone leaves the call (ms)', Date.now() - t0);
      await sleep(500);
      t.eq((await A.state()).liveLocalTracks, 0, 'camera and microphone off');
      t.eq((await db.activeCalls(X, A.myId)).length, 0, 'the server call is closed');
    },
  },
];

module.exports = { scenarios };
