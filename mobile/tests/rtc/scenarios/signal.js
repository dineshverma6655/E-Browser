'use strict';
const wrtc = require('@roamhq/wrtc');
const { sleep, record, randomPeerId } = require('../lib/harness');
const { mkPeer, dialCall, trackCounters } = require('../lib/helpers');
const { SyntheticSource } = require('../lib/media');

const srcs = (ctx) => {
  const srcA = new SyntheticSource('A', { luma: 200, freq: 440 });
  const srcB = new SyntheticSource('B', { luma: 60, freq: 880 });
  ctx.onCleanup(() => {
    srcA.stop();
    srcB.stop();
  });
  return { srcA, srcB };
};

const wsLogFor = (env, id) => env.wsLog.filter((l) => l.id === id);

module.exports = [
  {
    id: 'a-peers-open',
    title: 'two Peers open against the local PeerServer; ids; URL/handshake; HEARTBEAT',
    timeoutMs: 30000,
    async run(ctx, env) {
      const t = Date.now();
      const [A, B] = await Promise.all([mkPeer(ctx, env), mkPeer(ctx, env)]);
      ctx.metric('time_to_open_A', A.openMs, 'ms');
      ctx.metric('time_to_open_B', B.openMs, 'ms');
      ctx.metric('both_open_wall', Date.now() - t, 'ms');
      ctx.check("both Peers emitted 'open' with their own id", A.rec.count('open') === 1 && A.rec.first('open').a[0] === A.id && B.rec.count('open') === 1 && B.rec.first('open').a[0] === B.id);
      ctx.check('ids look like P2P-XXXXXX', /^P2P-[A-Z0-9]{6}$/.test(A.id) && /^P2P-[A-Z0-9]{6}$/.test(B.id), `${A.id} ${B.id}`);
      ctx.check('open=true, disconnected=false, destroyed=false', A.peer.open && !A.peer.disconnected && !A.peer.destroyed && B.peer.open);
      ctx.check('both ids are registered on the server', env.srv.ids().includes(A.id) && env.srv.ids().includes(B.id), env.srv.ids().join(','));
      const w = wsLogFor(env, A.id).find((l) => l.dir === 'new');
      ctx.check('WebSocket URL = ws://host:port/peerjs?key=peerjs&id=<id>&token=<token>&version=1.5.5', /^ws:\/\/127\.0\.0\.1:\d+\/peerjs\?key=peerjs&id=P2P-[A-Z0-9]{6}&token=[a-z0-9]{10,}&version=1\.5\.5$/.test(w.url), w.url);
      ctx.check('server answered with OPEN as the first message', wsLogFor(env, A.id).find((l) => l.dir === 'in').type === 'OPEN');
      ctx.check('exactly one WebSocket per Peer', wsLogFor(env, A.id).filter((l) => l.dir === 'new').length === 1);
      // HEARTBEAT every 5 s
      const hb0 = wsLogFor(env, A.id).filter((l) => l.dir === 'out' && l.type === 'HEARTBEAT').length;
      await sleep(11200);
      const hbs = wsLogFor(env, A.id).filter((l) => l.dir === 'out' && l.type === 'HEARTBEAT');
      ctx.metric('heartbeats_in_11.2s', hbs.length, '(expect 2)');
      ctx.check('HEARTBEAT is sent every ~5 s', hbs.length === 2 && Math.abs(hbs[1].t - hbs[0].t - 5000) < 400, hbs.map((h) => h.t - hbs[0].t).join(','));
      ctx.check('Peers are still open after 11 s', A.peer.open && B.peer.open && A.errors.length === 0);
    },
  },

  {
    id: 'a2-id-taken',
    title: 'a 2nd Peer with an id that is already registered gets error unavailable-id; the first stays registered',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const dup = await mkPeer(ctx, env, A.id, { waitOpen: false });
      await ctx.tryWait("duplicate emits error type 'unavailable-id'", () => dup.errors.some((e) => e.type === 'unavailable-id'), 4000);
      await ctx.tryWait('duplicate then emits disconnected (server closes its socket)', () => dup.rec.count('disconnected') >= 1, 4000);
      ctx.check('duplicate never opened', !dup.peer.open && dup.rec.count('open') === 0);
      ctx.check('original Peer unaffected (open, no error, still registered)', A.peer.open && A.errors.length === 0 && env.srv.ids().includes(A.id));
    },
  },

  {
    id: 'g-peer-unavailable',
    title: "connect()/call() to a non-existent id -> Peer 'error' type peer-unavailable (server EXPIRE after ~5 s)",
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const { srcA } = srcs(ctx);
      const ghost1 = randomPeerId();
      const ghost2 = randomPeerId();
      const t0 = Date.now();
      const dc = A.peer.connect(ghost1, { reliable: true });
      const mc = A.peer.call(ghost2, srcA.stream);
      const recDc = record(dc, ['open', 'close', 'error']);
      const recMc = record(mc, ['stream', 'close', 'error']);
      await ctx.tryWait('first peer-unavailable error arrives (<=9 s)', () => A.errors.some((e) => e.type === 'peer-unavailable'), 9000);
      await ctx.tryWait('second peer-unavailable error arrives (one per unreachable id)', () => A.errors.filter((e) => e.type === 'peer-unavailable').length >= 2, 9000);
      const errs = A.errors.filter((e) => e.type === 'peer-unavailable');
      ctx.metric('time_to_EXPIRE_error', Date.now() - t0, 'ms (server expire_timeout=5000, prune every 1000)');
      ctx.check('error is an Error with .type === peer-unavailable and the ghost id in the message', errs.length >= 2 && errs.every((e) => e instanceof Error) && [ghost1, ghost2].every((g) => errs.some((e) => e.message.includes(g))), errs.map((e) => e.message).join(' | '));
      const elapsed = Date.now() - t0;
      ctx.check('EXPIRE took >= 4.5 s (not instant) and < 9 s', elapsed >= 4500 && elapsed < 9000, elapsed + ' ms');
      ctx.check('Peer itself stays open after peer-unavailable (no destroy/disconnect)', A.peer.open && !A.peer.destroyed && !A.peer.disconnected);
      ctx.check('the unreachable DataConnection never opened', !dc.open && recDc.count('open') === 0);
      ctx.note(`after EXPIRE the dead connections stay registered in Peer.connections (size=${A.peer.connections.size}) until the app closes them (PeerJS behaves the same: it only emits the error)`);
      dc.close();
      mc.close();
      ctx.check('connections map is empty after the app closes them', A.peer.connections.size === 0, A.peer.connections.size);
    },
  },

  {
    id: 'g2-late-registration',
    title: 'connect() to a peer that registers 2 s LATER: queued OFFER/CANDIDATEs are delivered, no EXPIRE',
    timeoutMs: 30000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const bId = randomPeerId();
      const dc = A.peer.connect(bId, { reliable: true });
      const recDc = record(dc, ['open', 'close', 'error']);
      await sleep(2000);
      const B = await mkPeer(ctx, env, bId);
      await ctx.tryWait('data connection opens once the callee registers', () => dc.open, 8000);
      ctx.check('no peer-unavailable error on A', !A.errors.some((e) => e.type === 'peer-unavailable'));
      ctx.check('B saw a connection event', B.rec.count('connection') === 1);
    },
  },

  {
    id: 'h1-signalling-drop-server-side',
    title: "server kills A's WebSocket: 'disconnected'; media + data survive; reconnect() -> 'open'; NEW call/connection work",
    timeoutMs: 60000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = srcs(ctx);
      // existing data connection + media call
      const connIn = ctx.armed(B.peer, 'connection', 5000);
      const dcA = A.peer.connect(B.id, { reliable: true });
      const {
        args: [dcB],
      } = await connIn;
      const rDcA = record(dcA, ['close', 'data']);
      const rDcB = record(dcB, ['close', 'data']);
      await ctx.waitFor(() => dcA.open && dcB.open, 8000, 'data open');
      const call = await dialCall(ctx, A, B, srcA, srcB);
      await ctx.waitFor(() => call.cA.count('video') > 3 && call.cB.count('video') > 3, 8000, 'media flowing');

      // ---- drop
      const tKill = Date.now();
      ctx.check('server-side kill found the socket', env.srv.killSocket(A.id));
      await ctx.tryWait("A emits 'disconnected'", () => A.rec.count('disconnected') >= 1, 4000);
      ctx.metric('kill_to_disconnected', Date.now() - tKill, 'ms');
      ctx.check('A.open=false, A.disconnected=true after the drop', !A.peer.open && A.peer.disconnected);
      let e1 = null;
      try {
        A.peer.connect(B.id);
      } catch (e) {
        e1 = e;
      }
      ctx.check('connect() while disconnected throws', e1 instanceof Error, e1 && e1.message);
      let e2 = null;
      try {
        A.peer.call(B.id, srcA.stream);
      } catch (e) {
        e2 = e;
      }
      ctx.check('call() while disconnected throws', e2 instanceof Error, e2 && e2.message);
      ctx.check('A is no longer registered on the server', !env.srv.ids().includes(A.id));

      // ---- the EXISTING connections survive a signalling-only drop
      const v0 = call.cB.count('video');
      const a0 = call.cA.count('audio');
      dcA.send({ type: 'during-drop', from: 'A' });
      dcB.send({ type: 'during-drop', from: 'B' });
      await sleep(1500);
      ctx.check('existing DataConnection still open on both sides', dcA.open && dcB.open && rDcA.count('close') === 0 && rDcB.count('close') === 0);
      ctx.check('messages still flow over the existing DataConnection in both directions', rDcA.events.some((e) => e.n === 'data' && e.a[0].type === 'during-drop') && rDcB.events.some((e) => e.n === 'data' && e.a[0].type === 'during-drop'));
      ctx.check('existing media call keeps streaming (video B<-A and audio A<-B increased)', call.cB.count('video') > v0 + 5 && call.cA.count('audio') > a0 + 50, `video +${call.cB.count('video') - v0}, audio +${call.cA.count('audio') - a0}`);
      ctx.check('no close event on the media connections', call.recA.count('close') + call.recB.count('close') === 0);

      // ---- reconnect
      const opens = A.rec.count('open');
      const tRe = Date.now();
      A.peer.reconnect();
      await ctx.tryWait("A emits 'open' again after reconnect()", () => A.rec.count('open') > opens, 5000);
      ctx.metric('reconnect_to_open', Date.now() - tRe, 'ms');
      ctx.check('A.open=true, A.disconnected=false', A.peer.open && !A.peer.disconnected);
      ctx.check('A is registered on the server again', env.srv.ids().includes(A.id));
      const reg = wsLogFor(env, A.id).filter((l) => l.dir === 'in' && l.type === 'OPEN');
      ctx.check('the server sent a REAL OPEN on the new socket (server had dropped A)', reg.length === 2, `OPEN messages seen=${reg.length}`);

      // ---- NEW things work afterwards
      const connIn2 = ctx.armed(B.peer, 'connection', 5000);
      const dcA2 = A.peer.connect(B.id, { reliable: true });
      const {
        args: [dcB2],
      } = await connIn2;
      await ctx.tryWait('a NEW data connection A->B opens after the reconnect', () => dcA2.open && dcB2.open, 8000);
      const call2 = await dialCall(ctx, A, B, srcA, srcB);
      await ctx.tryWait('a NEW media call A->B streams both ways after the reconnect', () => call2.cA.count('video') >= 3 && call2.cB.count('video') >= 3 && call2.cA.count('audio') >= 20, 10000);
      // and B can dial A (A must be reachable through its new socket)
      const gotCallA = ctx.armed(A.peer, 'call', 8000, '(A call event)');
      const mcB3 = B.peer.call(A.id, srcB.stream);
      const {
        args: [inc3],
      } = await gotCallA;
      inc3.answer(srcA.stream);
      const c3 = trackCounters(mcB3, 'B3');
      ctx.onCleanup(() => c3.stop());
      await ctx.tryWait('B -> A call (A reached through the re-registered socket) streams', () => c3.count('audio') >= 20, 10000);
    },
  },

  {
    id: 'h2-synthetic-open-same-token',
    title: 'half-open socket: server still holds A (same token) -> NO server OPEN -> synthetic OPEN after ~1 s; new call works',
    timeoutMs: 60000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = srcs(ctx);
      const connIn = ctx.armed(B.peer, 'connection', 5000);
      const dcA = A.peer.connect(B.id, { reliable: true });
      const {
        args: [dcB],
      } = await connIn;
      const rB = record(dcB, ['data', 'close']);
      await ctx.waitFor(() => dcA.open && dcB.open, 8000, 'data open');

      // The client's TCP link dies, the server is never told (what a network switch looks like from the server).
      const n = env.proxy.dropClientKeepUpstream(A.id);
      ctx.check('proxy dropped the client side only', n >= 1, `sockets=${n}`);
      await ctx.tryWait("A emits 'disconnected'", () => A.rec.count('disconnected') >= 1, 4000);
      ctx.check('server STILL lists A (it was not told)', env.srv.ids().includes(A.id));
      const opens = A.rec.count('open');
      const tRe = Date.now();
      A.peer.reconnect();
      await ctx.tryWait("A emits 'open' after reconnect()", () => A.rec.count('open') > opens, 6000);
      const ms = Date.now() - tRe;
      ctx.metric('reconnect_to_synthetic_open', ms, 'ms');
      const log2 = wsLogFor(env, A.id).filter((l) => l.seq === 2);
      ctx.check('the new socket received NO OPEN from the server (same-token re-attach)', !log2.some((l) => l.dir === 'in' && l.type === 'OPEN'), JSON.stringify(log2.filter((l) => l.dir === 'in').map((l) => l.type)));
      ctx.check("the 'open' came from the 1 s quiet-socket timer (between 0.9 and 2.5 s after reconnect)", ms >= 900 && ms < 2500, ms + ' ms');
      ctx.check('A.open=true, A.disconnected=false', A.peer.open && !A.peer.disconnected);
      // functionality through the re-attached socket
      const call = await dialCall(ctx, B, A, srcB, srcA); // B dials A: must be routed to A's NEW socket
      await ctx.tryWait('B -> A call connects through the re-attached registration', () => call.cA.count('audio') >= 20 && call.cB.count('audio') >= 20, 10000);
      dcA.send({ type: 'after', n: 1 });
      await ctx.tryWait('the original data connection still carries data', () => rB.events.some((e) => e.n === 'data' && e.a[0].type === 'after'), 4000);
      const connIn2 = ctx.armed(B.peer, 'connection', 5000);
      const dcA2 = A.peer.connect(B.id, { reliable: true });
      await connIn2;
      await ctx.tryWait('a new data connection A->B opens (A can send through the re-attached socket)', () => dcA2.open, 8000);
    },
  },

  {
    id: 'h3-callee-signalling-down-then-up',
    title: "callee's signalling is down when the caller dials; callee reconnects within 5 s: queued OFFER is delivered",
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA, srcB } = srcs(ctx);
      env.srv.killSocket(B.id);
      await ctx.tryWait('B notices the drop', () => B.rec.count('disconnected') >= 1, 4000);
      const gotCall = ctx.armed(B.peer, 'call', 12000, '(B call event after reconnect)');
      const mcA = A.peer.call(B.id, srcA.stream);
      const recA = record(mcA, ['stream', 'close', 'error']);
      await sleep(1500);
      const opens = B.rec.count('open');
      const t = Date.now();
      B.peer.reconnect();
      const {
        args: [inc],
      } = await gotCall;
      ctx.metric('B_reconnect_to_call_event', Date.now() - t, 'ms');
      ctx.check('queued OFFER delivered after B re-registered', !!inc && inc.peer === A.id);
      inc.answer(srcB.stream);
      const cA = trackCounters(mcA, 'A');
      const cB = trackCounters(inc, 'B');
      ctx.onCleanup(() => {
        cA.stop();
        cB.stop();
      });
      await ctx.tryWait('call streams both ways', () => cA.count('audio') >= 20 && cB.count('audio') >= 20 && cA.count('video') >= 3 && cB.count('video') >= 3, 10000);
      ctx.check("A saw no peer-unavailable (B was back within the 5 s window)", !A.errors.some((e) => e.type === 'peer-unavailable'));
      ctx.check('B re-opened', B.rec.count('open') > opens);
    },
  },

  {
    id: 'h4-frozen-link-detection',
    title: 'INFO: dead network (nothing is closed, packets vanish) - does signal.ts ever notice? (observation, not an assertion)',
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const { srcA } = srcs(ctx);
      env.proxy.freeze(A.id);
      ctx.onCleanup(() => env.proxy.killAll(A.id));
      const gotCall = ctx.armed(B.peer, 'call', 9000, '(B call)');
      const mcA = A.peer.call(B.id, srcA.stream);
      let delivered = true;
      try {
        await gotCall;
      } catch {
        delivered = false;
      }
      await sleep(6000);
      ctx.check('observation: the OFFER sent on the frozen link never reaches B (expected)', !delivered);
      const noticed = A.rec.count('disconnected') >= 1;
      ctx.metric('A_noticed_dead_link_within_15s', noticed ? 'yes' : 'NO', '(A.open=' + A.peer.open + ', disconnected=' + A.peer.disconnected + ')');
      ctx.note('signal.ts only sends HEARTBEATs; the PeerServer never answers them, so a silently dead WebSocket is only noticed when the OS/ws layer reports it (same as the PeerJS browser client). Not asserted.');
      mcA.close();
    },
  },
];
