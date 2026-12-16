'use strict';
const crypto = require('crypto');
const { sleep, sha256, record } = require('../lib/harness');
const { mkPeer } = require('../lib/helpers');

const MAX = 256 * 1024;
const MiB = 1024 * 1024;

/** A <-> B with an open reliable DataConnection pair. */
async function dataPair(ctx, env, opts = {}) {
  const A = await mkPeer(ctx, env);
  const B = await mkPeer(ctx, env);
  const incoming = ctx.armed(B.peer, 'connection', 5000, '(B connection event)');
  const t0 = Date.now();
  const cA = A.peer.connect(B.id, { reliable: opts.reliable !== false });
  const rA = record(cA, ['open', 'close', 'error', 'data']);
  const {
    args: [cB],
  } = await incoming;
  const rB = record(cB, ['open', 'close', 'error', 'data']);
  await ctx.waitFor(() => cA.open && cB.open, 10000, 'both DataConnections open');
  const openMs = Date.now() - t0;
  return { A, B, cA, cB, rA, rB, openMs, t0 };
}

const bytesOf = (n) => crypto.randomBytes(n);
const toAB = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

module.exports = [
  {
    id: 'b0-frame-codec',
    title: 'frame.ts encode/decode (pure unit test, incl. the no-TextEncoder fallback)',
    async run(ctx, env) {
      const { encodeFrame, decodeFrame } = env.App;
      const data = bytesOf(1000);
      const headers = [
        { type: 'vid-chunk', id: 'v1', i: 3 },
        { type: 'x', text: 'héllo wörld ✓ 日本語 😀 \u0000 "quotes" \\ back' },
        { type: 'empty' },
        { type: 'nested', a: { b: [1, 2, { c: null }] }, big: 'z'.repeat(5000) },
      ];
      for (const h of headers) {
        const enc = encodeFrame(h, toAB(data));
        const dec = decodeFrame(enc);
        const { data: d, ...rest } = dec;
        ctx.check(`roundtrip ${JSON.stringify(h).slice(0, 40)}...`, JSON.stringify(rest) === JSON.stringify(h) && d instanceof ArrayBuffer && sha256(d) === sha256(data), `hdr ok=${JSON.stringify(rest) === JSON.stringify(h)} len=${d.byteLength}`);
      }
      // zero-length payload
      const z = decodeFrame(encodeFrame({ type: 'z' }, new ArrayBuffer(0)));
      ctx.check('zero-length payload', z.data instanceof ArrayBuffer && z.data.byteLength === 0 && z.type === 'z');
      // decodeFrame must accept an ArrayBufferView with a byteOffset (what some natives deliver)
      const enc = encodeFrame({ type: 'v', n: 1 }, toAB(data));
      const padded = new Uint8Array(enc.byteLength + 17);
      padded.set(new Uint8Array(enc), 9);
      const dv = decodeFrame(new Uint8Array(padded.buffer, 9, enc.byteLength));
      ctx.check('decodeFrame(view with byteOffset)', dv.type === 'v' && dv.n === 1 && sha256(dv.data) === sha256(data));
      // little-endian header length
      const e2 = new Uint8Array(encodeFrame({ type: 'q' }, new ArrayBuffer(3)));
      const hlen = new DataView(e2.buffer).getUint32(0, true);
      ctx.check('header length prefix is uint32 little-endian', hlen === Buffer.byteLength('{"type":"q"}') && e2.byteLength === 4 + hlen + 3, `hlen=${hlen}`);
      // Fallback utf8 (Hermes without TextEncoder): must produce the same bytes as the native codec
      const savedE = globalThis.TextEncoder;
      const savedD = globalThis.TextDecoder;
      const h = { type: 'fb', s: 'héllo ✓ 日本語 😀 𝒳 end' };
      const nativeEnc = new Uint8Array(encodeFrame(h, toAB(data)));
      let fbEnc;
      let fbDecFromNative;
      let fbDecFromFb;
      try {
        globalThis.TextEncoder = undefined;
        globalThis.TextDecoder = undefined;
        fbEnc = new Uint8Array(encodeFrame(h, toAB(data)));
        fbDecFromNative = decodeFrame(nativeEnc.buffer.slice(0));
        fbDecFromFb = decodeFrame(fbEnc.buffer.slice(0));
      } finally {
        globalThis.TextEncoder = savedE;
        globalThis.TextDecoder = savedD;
      }
      ctx.check('fallback utf8Encode == native TextEncoder bytes (BMP, 3-byte, surrogate pairs)', Buffer.compare(Buffer.from(fbEnc), Buffer.from(nativeEnc)) === 0, `fallback=${fbEnc.length}B native=${nativeEnc.length}B`);
      ctx.check('fallback utf8Decode of native-encoded frame', fbDecFromNative && fbDecFromNative.s === h.s && sha256(fbDecFromNative.data) === sha256(data), fbDecFromNative && fbDecFromNative.s);
      ctx.check('fallback decode of fallback-encoded frame', fbDecFromFb && fbDecFromFb.s === h.s);
    },
  },

  {
    id: 'b1-data-open-json-order',
    title: 'A.connect(B,{reliable:true}): open, JSON both ways, ordering of 200 msgs each way',
    async run(ctx, env) {
      const { A, B, cA, cB, rA, rB, openMs } = await dataPair(ctx, env);
      ctx.metric('time_to_open_both', openMs, 'ms');
      ctx.check('connect() returns DataConnection(type=data, peer=B, reliable)', cA.type === 'data' && cA.peer === B.id && cA.reliable === true && /^dc_/.test(cA.label), `label=${cA.label}`);
      ctx.check("B got a 'connection' event with peer=A", cB.type === 'data' && cB.peer === A.id);
      ctx.check('both sides report open', cA.open && cB.open);
      ctx.check("'open' emitted exactly once on each side", rA.count('open') === 1 && rB.count('open') === 1, `A=${rA.count('open')} B=${rB.count('open')}`);
      ctx.check('B.peer ids look like P2P-XXXXXX', /^P2P-[A-Z0-9]{6}$/.test(A.id) && /^P2P-[A-Z0-9]{6}$/.test(B.id));

      const msg = { type: 'chat', id: 'm-1', text: 'héllo ✓ 😀 "quoted" \\ \n newline', ts: 1234567890123, replyTo: null, nested: { a: [1, 2, 3] } };
      cA.send(msg);
      await ctx.waitFor(() => rB.count('data') >= 1, 3000, 'B receives JSON');
      ctx.check('JSON A->B deep-equal', JSON.stringify(rB.events[rB.events.findIndex((e) => e.n === 'data')].a[0]) === JSON.stringify(msg));
      cB.send({ ...msg, id: 'm-2' });
      await ctx.waitFor(() => rA.count('data') >= 1, 3000, 'A receives JSON');
      ctx.check('JSON B->A deep-equal', rA.events.find((e) => e.n === 'data').a[0].id === 'm-2' && rA.events.find((e) => e.n === 'data').a[0].text === msg.text);

      const N = 200;
      const baseA = rA.count('data');
      const baseB = rB.count('data');
      const t = Date.now();
      for (let i = 0; i < N; i++) {
        cA.send({ type: 'seq', from: 'A', n: i });
        cB.send({ type: 'seq', from: 'B', n: i });
      }
      await ctx.waitFor(() => rA.count('data') - baseA >= N && rB.count('data') - baseB >= N, 10000, '200 msgs each way');
      ctx.metric('200_msgs_each_way', Date.now() - t, 'ms');
      const seqB = rB.events.filter((e) => e.n === 'data' && e.a[0].type === 'seq').map((e) => e.a[0].n);
      const seqA = rA.events.filter((e) => e.n === 'data' && e.a[0].type === 'seq').map((e) => e.a[0].n);
      const inOrder = (s) => s.length === N && s.every((v, i) => v === i);
      ctx.check('200 messages A->B arrive complete and in order', inOrder(seqB), `got ${seqB.length}`);
      ctx.check('200 messages B->A arrive complete and in order', inOrder(seqA), `got ${seqA.length}`);
      ctx.check('no error / close events', rA.count('error') + rB.count('error') + rA.count('close') + rB.count('close') === 0);
      ctx.check('bufferedAmount returns to 0', (await ctx.waitFor(() => cA.bufferedAmount === 0 && cB.bufferedAmount === 0, 3000, 'drain').then(() => true, () => false)));
    },
  },

  {
    id: 'b1b-data-unreliable-open',
    title: 'connect({reliable:false}) also opens and carries data',
    async run(ctx, env) {
      const { cA, cB, rB } = await dataPair(ctx, env, { reliable: false });
      ctx.check('unordered connection open on both sides', cA.open && cB.open && cA.reliable === false && cB.reliable === false);
      cA.send({ type: 'ping', n: 1 });
      await ctx.waitFor(() => rB.count('data') === 1, 3000, 'message');
      ctx.check('message delivered', rB.events.find((e) => e.n === 'data').a[0].n === 1);
    },
  },

  {
    id: 'b2-binary-roundtrip',
    title: 'binary vid-chunk frame (64 KiB) round-trips byte-exact; mixed text/binary ordering',
    async run(ctx, env) {
      const { cA, cB, rA, rB } = await dataPair(ctx, env);
      const payload = bytesOf(64 * 1024);
      const sum = sha256(payload);
      cA.send({ type: 'vid-chunk', id: 'vid-9', i: 41, data: toAB(payload) });
      await ctx.waitFor(() => rB.count('data') >= 1, 5000, 'binary at B');
      const got = rB.events.find((e) => e.n === 'data').a[0];
      ctx.check("decoded object has the web-shape { type:'vid-chunk', id, i, data }", got.type === 'vid-chunk' && got.id === 'vid-9' && got.i === 41, JSON.stringify({ ...got, data: undefined }));
      ctx.check('data is an ArrayBuffer of 65536 bytes', got.data instanceof ArrayBuffer && got.data.byteLength === 65536, got.data && got.data.constructor.name + ' ' + (got.data && got.data.byteLength));
      ctx.check('A->B checksum identical', sha256(got.data) === sum, sha256(got.data).slice(0, 12) + ' vs ' + sum.slice(0, 12));
      // echo back B -> A with different bytes
      const p2 = bytesOf(64 * 1024);
      cB.send({ type: 'vid-chunk', id: 'vid-9', i: 42, data: toAB(p2) });
      await ctx.waitFor(() => rA.count('data') >= 1, 5000, 'binary at A');
      const got2 = rA.events.find((e) => e.n === 'data').a[0];
      ctx.check('B->A checksum identical', got2.i === 42 && sha256(got2.data) === sha256(p2));
      // ArrayBufferView with a byteOffset inside a bigger buffer
      const big = bytesOf(10000);
      const view = new Uint8Array(big.buffer, big.byteOffset + 1234, 4321);
      cA.send({ type: 'vid-chunk', id: 'view', i: 0, data: view });
      await ctx.waitFor(() => rB.count('data') >= 2, 5000, 'view at B');
      const gv = rB.events.filter((e) => e.n === 'data')[1].a[0];
      ctx.check('Uint8Array view (byteOffset 1234, len 4321) sent as exactly its bytes', gv.data.byteLength === 4321 && sha256(gv.data) === sha256(Buffer.from(view)));
      // zero-length data + no data
      cA.send({ type: 'vid-chunk', id: 'empty', i: 0, data: new ArrayBuffer(0) });
      cA.send({ type: 'plain', k: 1 });
      await ctx.waitFor(() => rB.count('data') >= 4, 5000, 'empty+plain at B');
      const ev = rB.events.filter((e) => e.n === 'data').map((e) => e.a[0]);
      ctx.check('zero-length binary arrives (byteLength 0)', ev[2].id === 'empty' && ev[2].data.byteLength === 0);
      // ordering across string and binary messages
      const base = rB.count('data');
      for (let i = 0; i < 30; i++) {
        if (i % 2) cA.send({ type: 'vid-chunk', id: 'mix', i, data: toAB(bytesOf(2000 + i)) });
        else cA.send({ type: 'txt', i });
      }
      await ctx.waitFor(() => rB.count('data') - base >= 30, 5000, '30 mixed');
      const mix = rB.events.filter((e) => e.n === 'data').slice(base).map((e) => e.a[0].i);
      ctx.check('30 interleaved string/binary messages keep their order', mix.every((v, i) => v === i), mix.join(','));
      // sending a non-ArrayBuffer `data` is rejected
      let te = null;
      try {
        cA.send({ type: 'x', data: 'a string' });
      } catch (e) {
        te = e;
      }
      ctx.check('data: string is rejected with TypeError', te instanceof TypeError, te && te.message);
      ctx.check('connection still open after all of this', cA.open && cB.open);
    },
  },

  {
    id: 'b3-size-limit',
    title: 'frames > 256 KiB throw RangeError; channel stays usable; boundary at exactly 256 KiB',
    async run(ctx, env) {
      const { cA, cB, rA, rB } = await dataPair(ctx, env);
      const hdr = { type: 'vid-chunk', id: 'big', i: 0 };
      const hlen = Buffer.byteLength(JSON.stringify(hdr));
      // exactly MAX
      const exact = bytesOf(MAX - 4 - hlen);
      let err = null;
      try {
        cA.send({ ...hdr, data: toAB(exact) });
      } catch (e) {
        err = e;
      }
      ctx.check('frame of exactly 262144 bytes total is accepted', err === null, err && err.message);
      await ctx.tryWait('exact-limit frame arrives at B', () => rB.count('data') >= 1, 5000);
      const g = rB.events.find((e) => e.n === 'data');
      ctx.check('exact-limit frame arrives byte-exact', !!g && sha256(g.a[0].data) === sha256(exact));
      ctx.check('channel still open after exact-limit frame (libwebrtc really accepts 256 KiB)', cA.open && cB.open && rB.count('close') === 0);

      for (const [label, size] of [['+1 byte', MAX - 4 - hlen + 1], ['300 KiB', 300 * 1024], ['1 MiB', MiB], ['16 MiB', 16 * MiB]]) {
        let e2 = null;
        try {
          cA.send({ ...hdr, data: toAB(bytesOf(size)) });
        } catch (e) {
          e2 = e;
        }
        ctx.check(`frame ${label} over the limit throws RangeError`, e2 instanceof RangeError, e2 ? `${e2.name}: ${e2.message}` : 'did not throw');
      }
      await sleep(800);
      ctx.check('channel is still open on both sides after the refused frames', cA.open && cB.open && rA.count('close') === 0 && rB.count('close') === 0);
      const base = rB.count('data');
      cA.send({ type: 'after', ok: true });
      cA.send({ type: 'vid-chunk', id: 'after', i: 1, data: toAB(bytesOf(64 * 1024)) });
      cB.send({ type: 'after-b', ok: true });
      await ctx.tryWait('channel usable afterwards (both directions)', () => rB.count('data') - base >= 2 && rA.count('data') >= 1, 5000);

      // string messages: estimator is payload.length*3
      const mk = (chars) => ({ type: 'chat', id: 'p', imageUrl: 'data:image/jpeg;base64,' + 'A'.repeat(chars) });
      const before = rB.count('data');
      let e3 = null;
      try {
        cA.send(mk(80000));
      } catch (e) {
        e3 = e;
      }
      ctx.check('80,000-char JSON string is sent', e3 === null, e3 && e3.message);
      // A photo the app deems P2P-eligible (hooks: base64Image.length <= P2P_PHOTO_MAX_CHARS = 150_000). Real wire size = 100 KB.
      let e4 = null;
      const photo = mk(100000);
      try {
        cA.send(photo);
      } catch (e) {
        e4 = e;
      }
      const wire = Buffer.byteLength(JSON.stringify(photo));
      ctx.check(`100,000-char ASCII JSON string (${wire} bytes on the wire, 38% of the 256 KiB limit) is sent  [DEFECT D1 if it fails]`, e4 === null, e4 ? `${e4.name}: ${e4.message} (peer.ts: size = payload.length * 3 = ${JSON.stringify(photo).length * 3} > ${MAX})` : '');
      // prove the stack itself would have carried it: bypass the guard through the raw channel
      cA.channel.send(JSON.stringify(photo));
      await ctx.tryWait('raw channel carries the same 100 KB string fine (guard is over-conservative)', () => rB.count('data') - before >= (e3 ? 1 : 2), 5000);
      ctx.check('channel still open', cA.open && cB.open);
    },
  },

  {
    id: 'b3b-oversize-without-guard',
    title: 'evidence: a raw >256 KiB message kills the whole channel (why the RangeError guard exists)',
    async run(ctx, env) {
      const { cA, cB, rA, rB } = await dataPair(ctx, env);
      cA.channel.send(new Uint8Array(MAX + 1)); // bypasses peer.ts's guard
      const t = Date.now();
      await ctx.tryWait('channel closes on both ends after one oversize raw message', () => rA.count('close') >= 1 && rB.count('close') >= 1, 8000);
      ctx.metric('time_until_both_closed', Date.now() - t, 'ms');
    },
  },

  {
    id: 'b4-file-20MiB',
    title: '20 MiB file as 64 KiB chunks with the app back-pressure loop (4 MiB / 40 ms)',
    timeoutMs: 120000,
    async run(ctx, env) {
      const { cA, cB, rB } = await dataPair(ctx, env);
      const TOTAL = 20 * MiB;
      const CH = 64 * 1024;
      const src = crypto.randomBytes(TOTAL);
      const want = sha256(src);
      const total = TOTAL / CH;
      // receiver exactly like the web app: vid-start / vid-chunk / vid-end
      const parts = [];
      const rx = { start: 0, end: 0, order: true, got: 0, outOfOrder: 0 };
      cB.on('data', (m) => {
        if (m.type === 'vid-start') {
          rx.start = Date.now();
          rx.total = m.total;
        } else if (m.type === 'vid-chunk') {
          if (m.i !== parts.length) {
            rx.order = false;
            rx.outOfOrder++;
          }
          parts.push(Buffer.from(m.data));
          rx.got += m.data.byteLength;
        } else if (m.type === 'vid-end') rx.end = Date.now();
      });
      const t0 = Date.now();
      let waits = 0;
      let maxBuffered = 0;
      cA.send({ type: 'vid-start', id: 'f1', mime: 'video/mp4', total });
      for (let i = 0; i < total; i++) {
        if (!cA.open) throw new Error('closed during transfer');
        while (cA.open && cA.bufferedAmount > 4 * MiB) {
          waits++;
          await sleep(40);
        }
        maxBuffered = Math.max(maxBuffered, cA.bufferedAmount);
        const buf = src.buffer.slice(src.byteOffset + i * CH, src.byteOffset + (i + 1) * CH);
        cA.send({ type: 'vid-chunk', id: 'f1', i, data: buf });
        await Promise.resolve(); // the producer (disk read) is faster than the channel drains: only microtask yields, so the queue builds up
      }
      cA.send({ type: 'vid-end', id: 'f1' });
      const sendMs = Date.now() - t0;
      await ctx.waitFor(() => rx.end > 0, 90000, 'vid-end at B');
      const ms = rx.end - t0;
      const joined = Buffer.concat(parts);
      ctx.metric('bytes', rx.got / MiB, 'MiB');
      ctx.metric('send_loop_duration', sendMs, 'ms');
      ctx.metric('end_to_end_duration', ms, 'ms');
      ctx.metric('throughput', TOTAL / MiB / (ms / 1000), 'MiB/s (loopback, wrtc)');
      ctx.metric('backpressure_waits', waits, '(40 ms sleeps)');
      ctx.metric('max_bufferedAmount_at_send', maxBuffered / MiB, 'MiB');
      ctx.check('all 320 chunks arrived, in order', parts.length === total && rx.order, `chunks=${parts.length} outOfOrder=${rx.outOfOrder}`);
      ctx.check('received length == 20 MiB', joined.length === TOTAL, joined.length);
      ctx.check('received SHA-256 equals sent SHA-256', sha256(joined) === want, sha256(joined).slice(0, 16) + ' vs ' + want.slice(0, 16));
      ctx.check('back-pressure loop actually engaged (bufferedAmount exceeded 4 MiB at least once)', waits > 0, `waits=${waits}`);
      ctx.check('bufferedAmount stayed bounded (<= 4 MiB + one 64 KiB frame + header)', maxBuffered <= 4 * MiB + CH + 200, `max=${maxBuffered}`);
      ctx.check('connection survived the transfer', cA.open && cB.open);
    },
  },
];
