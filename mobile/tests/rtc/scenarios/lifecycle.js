'use strict';
const { sleep, record } = require('../lib/harness');
const { mkPeer, dialCall } = require('../lib/helpers');
const { SyntheticSource } = require('../lib/media');

module.exports = [
  {
    id: 'f1-close-media-call',
    title: "A closes the call -> B's MediaConnection emits 'close' (time measured, up to 45 s)",
    timeoutMs: 80000,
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
      const { mcA, mcB, recA, recB, cA, cB } = call;
      await ctx.waitFor(() => cA.count('video') > 3 && cB.count('video') > 3, 8000, 'media flowing');
      let closeEmittedSync = false;
      mcA.on('close', () => (closeEmittedSync = true));
      const t = Date.now();
      mcA.close();
      ctx.check("A's own 'close' event fired synchronously, open=false, peerConnection released", closeEmittedSync && recA.count('close') === 1 && mcA.open === false && mcA.peerConnection === null);
      ctx.check('A removed it from its connection map', A.peer.connections.size === 0, A.peer.connections.size);
      const aFramesAtClose = cB.count('audio');
      const ok = await ctx.waitFor(() => recB.count('close') >= 1, 50000, "B 'close' (measuring)").then(() => true, () => false);
      const closedAfter = ok ? Date.now() - t : -1;
      ctx.metric('A.close()_to_B_close_event', closedAfter, 'ms (-1 = never within 50 s; libwebrtc declares ICE failed ~15 s after the peer vanished)');
      const states = recB.events.filter((e) => e.n === 'iceStateChanged').map((e) => `${e.a[0]}@${e.t - (t - recB.t0)}ms`);
      ctx.metric('B_ice_states_relative_to_A.close()', states.join(' > '));
      ctx.check("B's MediaConnection emits 'close' on its own after A closed (<=50 s)", closedAfter >= 0, `after ${closedAfter} ms`);
      ctx.note(`B only learns that A hung up from ICE failure (${closedAfter} ms): peer.ts sends no in-band hangup for media connections (the app adds its own socket.io 'end-call' / data-channel 'hangup' for that).`);
      ctx.check('B cleaned up (connection map empty, pc released)', closedAfter < 0 || (B.peer.connections.size === 0 && mcB.peerConnection === null));
    },
  },

  {
    id: 'f2-close-data-connection',
    title: "closing a DataConnection -> remote 'close'; send() afterwards throws; new connect() works",
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const incoming = ctx.armed(B.peer, 'connection', 5000);
      const cA = A.peer.connect(B.id, { reliable: true });
      const rA = record(cA, ['close', 'open']);
      const {
        args: [cB],
      } = await incoming;
      const rB = record(cB, ['close', 'open']);
      await ctx.waitFor(() => cA.open && cB.open, 8000, 'open');
      const t = Date.now();
      cA.close();
      ctx.check("A's own 'close' fired once and open=false", rA.count('close') === 1 && !cA.open);
      await ctx.tryWait("B's DataConnection emits 'close'", () => rB.count('close') >= 1, 20000);
      ctx.metric('A.close()_to_B_close_event', rB.count('close') ? Date.now() - t : -1, 'ms');
      ctx.check('B.open === false afterwards', cB.open === false);
      let err = null;
      try {
        cB.send({ type: 'x' });
      } catch (e) {
        err = e;
      }
      ctx.check('send() on the closed side throws "not open"', err instanceof Error && /not open/i.test(err.message), err && err.message);
      cA.close();
      ctx.check("closing twice does not emit 'close' twice", rA.count('close') === 1);
      ctx.check('both connection maps are empty', A.peer.connections.size === 0 && B.peer.connections.size === 0, `A=${A.peer.connections.size} B=${B.peer.connections.size}`);
      // a fresh connection to the same peer works
      const incoming2 = ctx.armed(B.peer, 'connection', 5000);
      const cA2 = A.peer.connect(B.id, { reliable: true });
      await incoming2;
      await ctx.tryWait('re-dial after close opens a fresh connection', () => cA2.open, 8000);
    },
  },

  {
    id: 'f3-peer-destroy',
    title: "peer.destroy(): its connections close (remote sees 'close'), server unregisters, idempotent, no further use",
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const src = new SyntheticSource('A', { luma: 200 });
      ctx.onCleanup(() => src.stop());
      const incoming = ctx.armed(B.peer, 'connection', 5000);
      const cA = A.peer.connect(B.id, { reliable: true });
      const {
        args: [cB],
      } = await incoming;
      const rB = record(cB, ['close']);
      await ctx.waitFor(() => cA.open && cB.open, 8000, 'open');
      const recA = A.rec;
      const t = Date.now();
      A.peer.destroy();
      ctx.check("A: destroyed=true, open=false, 'close' emitted, connection map cleared", A.peer.destroyed && !A.peer.open && recA.count('close') === 1 && A.peer.connections.size === 0);
      ctx.check("A's DataConnection closed", !cA.open);
      await ctx.tryWait('server unregisters A within 3 s', () => !env.srv.ids().includes(A.id), 3000);
      await ctx.tryWait("B's DataConnection to A emits 'close'", () => rB.count('close') >= 1, 20000);
      ctx.metric('A.destroy()_to_B_data_close', rB.count('close') ? Date.now() - t : -1, 'ms');
      let e = null;
      try {
        A.peer.connect(B.id);
      } catch (x) {
        e = x;
      }
      ctx.check('connect() after destroy throws', e instanceof Error, e && e.message);
      let e2 = null;
      try {
        A.peer.reconnect();
      } catch (x) {
        e2 = x;
      }
      ctx.check('reconnect() after destroy throws', e2 instanceof Error, e2 && e2.message);
      let e3 = null;
      try {
        A.peer.destroy();
      } catch (x) {
        e3 = x;
      }
      ctx.check('second destroy() is a no-op', e3 === null);
      // after destroy the peer must not come back by itself (no 'disconnected' retry, no new websocket)
      await sleep(2500);
      const sockets = env.wsLog.filter((l) => l.id === A.id && l.dir === 'new').length;
      ctx.check('no new WebSocket is opened by a destroyed Peer', sockets === 1, `sockets=${sockets}`);
      ctx.check("destroyed Peer re-registers nowhere", !env.srv.ids().includes(A.id));
      // the id can be re-used by a NEW Peer immediately (the app does this on unavailable-id retry)
      const A2 = await mkPeer(ctx, env, A.id);
      ctx.check('a new Peer can take over the same id right after destroy()', A2.peer.open && A2.errors.length === 0);
    },
  },

  {
    id: 'f4-call-cycles-no-leak',
    title: '8 sequential call setups/teardowns: connection maps stay empty, no warnings',
    timeoutMs: 90000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const srcA = new SyntheticSource('A', { luma: 200 });
      const srcB = new SyntheticSource('B', { luma: 60 });
      ctx.onCleanup(() => {
        srcA.stop();
        srcB.stop();
      });
      const times = [];
      for (let i = 0; i < 8; i++) {
        const t = Date.now();
        const call = await dialCall(ctx, A, B, srcA, srcB);
        await ctx.waitFor(() => call.cA.count('audio') > 5 && call.cB.count('audio') > 5, 8000, `call ${i} audio`);
        times.push(Date.now() - t);
        call.cA.stop();
        call.cB.stop();
        call.mcA.close();
        call.mcB.close();
      }
      ctx.metric('time_to_first_audio_each_cycle', times.join(' '), 'ms');
      ctx.check('A and B connection maps empty after 8 cycles', A.peer.connections.size === 0 && B.peer.connections.size === 0, `A=${A.peer.connections.size} B=${B.peer.connections.size}`);
      ctx.check('Peer.lost (queued signalling for unknown connections) is empty', A.peer.lost.size === 0 && B.peer.lost.size === 0, `A=${A.peer.lost.size} B=${B.peer.lost.size}`);
      ctx.check('no peer errors', A.errors.length + B.errors.length === 0);
    },
  },

  {
    id: 'm-unanswered-close',
    title: 'INFO: callee close()s an incoming call without answering - what does the caller see? (observation)',
    timeoutMs: 40000,
    async run(ctx, env) {
      const A = await mkPeer(ctx, env);
      const B = await mkPeer(ctx, env);
      const srcA = new SyntheticSource('A', { luma: 200 });
      ctx.onCleanup(() => srcA.stop());
      const got = ctx.armed(B.peer, 'call', 5000);
      const mcA = A.peer.call(B.id, srcA.stream);
      const recA = record(mcA, ['stream', 'close', 'error']);
      const {
        args: [inc],
      } = await got;
      const rB = record(inc, ['close']);
      inc.close();
      ctx.check("B's own 'close' fired and B's map is empty", rB.count('close') === 1 && B.peer.connections.size === 0);
      await sleep(8000);
      ctx.metric('caller_A_events_8s_after_callee_close', recA.names().join(',') || 'none', `(A.open=${mcA.open})`);
      ctx.note('there is no reject message in the PeerJS protocol: the caller is not told when the callee close()s without answering (the app uses its own socket.io call-declined signal for this).');
      mcA.close();
    },
  },
];
