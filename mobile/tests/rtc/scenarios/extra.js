'use strict';
const { sleep, record, randomPeerId } = require('../lib/harness');
const { mkPeer, dialCall, trackCounters } = require('../lib/helpers');
const { SyntheticSource } = require('../lib/media');

module.exports = [
  {
    id: 'h5-server-down-then-up',
    title: 'signalling server unreachable: Peer reports disconnected; reconnect() succeeds once it is back',
    timeoutMs: 40000,
    async run(ctx, env) {
      env.proxy.setRefuse(true);
      ctx.onCleanup(() => env.proxy.setRefuse(false));
      const id = randomPeerId();
      const P = await mkPeer(ctx, env, id, { waitOpen: false });
      await ctx.tryWait("Peer created while the server is down emits 'disconnected'", () => P.rec.count('disconnected') >= 1, 5000);
      ctx.check('not open, disconnected=true, no throw from the constructor', !P.peer.open && P.peer.disconnected && !P.peer.destroyed);
      const d1 = P.rec.count('disconnected');
      P.peer.reconnect();
      await ctx.tryWait("a failed reconnect() emits 'disconnected' again (so the app's retry timer runs)", () => P.rec.count('disconnected') > d1, 5000);
      ctx.check('reconnect() did not leak extra sockets: exactly one WebSocket per attempt', env.wsLog.filter((l) => l.id === id && l.dir === 'new').length === 2, `sockets=${env.wsLog.filter((l) => l.id === id && l.dir === 'new').length}`);
      env.proxy.setRefuse(false);
      P.peer.reconnect();
      await ctx.tryWait("reconnect() succeeds once the server is back: 'open'", () => P.peer.open, 5000);
      ctx.check('registered on the server', env.srv.ids().includes(id));
      ctx.check('no peer error events', P.errors.length === 0, P.errors.map((e) => e.type));
    },
  },

  {
    id: 'p-cancelled-call-leak',
    title: 'caller cancels (close()) right after dialing: late ANSWER/CANDIDATEs for the dead connection must not pile up',
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const src = new SyntheticSource('A', { luma: 200 });
      ctx.onCleanup(() => src.stop());
      const srcB = new SyntheticSource('B', { luma: 60 });
      ctx.onCleanup(() => srcB.stop());
      // B answers 400 ms late, so its ANSWER and ICE candidates reach A after A already cancelled the call
      B.peer.on('call', (inc) => setTimeout(() => inc.answer(srcB.stream), 400));
      const errsOnCancelled = [];
      for (let i = 0; i < 6; i++) {
        const mc = A.peer.call(B.id, src.stream);
        mc.on('error', (e) => errsOnCancelled.push(e));
        await sleep(80); // the OFFER is out by now
        mc.close();
        await sleep(100);
      }
      await sleep(3000);
      const lostA = A.peer.lost.size;
      const msgs = Array.from(A.peer.lost.values()).reduce((n, l) => n + l.length, 0);
      ctx.metric('A.lost_entries_after_6_cancelled_calls', lostA, `(${msgs} queued signalling messages kept for connections that no longer exist)`);
      ctx.check('A keeps no queued signalling for connections it already closed (Peer.lost empty)  [DEFECT D3 if not]', lostA === 0, `lost.size=${lostA}, messages=${msgs}`);
      ctx.check('A has no live connections left', A.peer.connections.size === 0, A.peer.connections.size);
    },
  },

  {
    id: 'p2-cancel-immediately',
    title: 'caller close()s a call in the same tick it dialed: no spurious error event, nothing sent, no leak',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env, undefined);
      const src = new SyntheticSource('A', { luma: 200 });
      ctx.onCleanup(() => src.stop());
      const rec = [];
      const outBefore = env.wsLog.filter((l) => l.id === A.id && l.dir === 'out' && l.type === 'OFFER').length;
      const mcs = [];
      for (let i = 0; i < 3; i++) {
        const mc = A.peer.call(B.id, src.stream);
        mc.on('error', (e) => rec.push(e));
        mc.close();
        mcs.push(mc);
      }
      await sleep(1500);
      ctx.check("self-closed calls emit no 'error' event afterwards  [NIT D4 if they do]", rec.length === 0, rec.length + ' error events: ' + rec.slice(0, 1).map((e) => e.message.slice(0, 120)));
      const outAfter = env.wsLog.filter((l) => l.id === A.id && l.dir === 'out' && l.type === 'OFFER').length;
      ctx.check('no OFFER leaves for calls that were cancelled before the offer was ready', outAfter === outBefore, `offers sent=${outAfter - outBefore}`);
      ctx.check('connection map and lost map empty', A.peer.connections.size === 0 && A.peer.lost.size === 0);
      ctx.check('B never saw a call event', B.rec.count('call') === 0);
    },
  },

  {
    id: 'c2-media-open-flag',
    title: 'PeerJS surface: MediaConnection.open is true while a call is established, false after close (unused by the app)',
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const srcA = new SyntheticSource('A', { luma: 200 });
      const srcB = new SyntheticSource('B', { luma: 60 });
      ctx.onCleanup(() => {
        srcA.stop();
        srcB.stop();
      });
      const call = await dialCall(ctx, A, B, srcA, srcB);
      await ctx.waitFor(() => call.cA.count('audio') >= 20, 8000, 'audio');
      ctx.check('established call: both MediaConnections report open===true  [NIT D5 if not]', call.mcA.open === true && call.mcB.open === true, `A.open=${call.mcA.open} B.open=${call.mcB.open}`);
      ctx.check("'stream' was emitted, so remoteStream is set on both", !!call.mcA.remoteStream && !!call.mcB.remoteStream);
      call.mcA.close();
      ctx.check('after close(): open===false', call.mcA.open === false);
    },
  },

  {
    id: 'q-simultaneous-calls',
    title: 'glare: A and B dial each other at the same instant; both MediaConnections stream',
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const srcA = new SyntheticSource('A', { luma: 200, freq: 440 });
      const srcB = new SyntheticSource('B', { luma: 60, freq: 880 });
      ctx.onCleanup(() => {
        srcA.stop();
        srcB.stop();
      });
      const incA = [];
      const incB = [];
      A.peer.on('call', (c) => {
        incA.push(c);
        c.answer(srcA.stream);
      });
      B.peer.on('call', (c) => {
        incB.push(c);
        c.answer(srcB.stream);
      });
      const mcA = A.peer.call(B.id, srcA.stream);
      const mcB = B.peer.call(A.id, srcB.stream);
      const cs = [trackCounters(mcA, 'A->B out'), trackCounters(mcB, 'B->A out')];
      await ctx.waitFor(() => incA.length === 1 && incB.length === 1, 5000, 'both calls arrive');
      cs.push(trackCounters(incA[0], 'A in'), trackCounters(incB[0], 'B in'));
      const timer = setInterval(() => cs.forEach((c) => c.refresh()), 4);
      ctx.onCleanup(() => {
        clearInterval(timer);
        cs.forEach((c) => c.stop());
      });
      await ctx.tryWait('all four directions carry audio and video', () => cs.every((c) => c.count('audio') >= 20 && c.count('video') >= 3), 10000);
      ctx.check('two independent connections per peer', A.peer.connections.size === 2 && B.peer.connections.size === 2, `A=${A.peer.connections.size} B=${B.peer.connections.size}`);
      ctx.check('distinct connection ids', mcA.connectionId !== mcB.connectionId);
    },
  },
];
