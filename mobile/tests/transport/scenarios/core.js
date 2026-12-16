'use strict';
// Functional scenarios against the backend directly (no proxy): registration, pairing, messages, events, offline delivery,
// calls, presence, unpair. Every scenario uses its own fresh identities.
const crypto = require('crypto');
const { sleep, nowMs, until, genIdentity } = require('../lib/util');
const { Phone } = require('../lib/phone');
const { mkPair, exchange, seenAtSender, rowsFor, drained, goOffline, goOnline } = require('../lib/flows');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ping = (phone) =>
  new Promise((resolve) => phone.sock.timeout(4000).emit('call-ping', {}, (err, res) => resolve(err ? { err: String(err.message) } : res)));

// ------------------------------------------------------------------------------------------------------------------------------
async function register(t, env) {
  const A = await env.phone('A');
  const B = await env.phone('B');
  const t0 = nowMs();
  const [ea, eb] = await Promise.all([A.start(), B.start()]);
  t.metric('register ms (both)', Math.round(nowMs() - t0));
  for (const [p, e] of [[A, ea], [B, eb]]) {
    t.eq(e.data.userId, p.id, `${p.name}: registered.userId`);
    t.ok(e.data.isNew === true, `${p.name}: isNew = true for a brand-new identity`);
    t.ok(e.data.partnerId === null, `${p.name}: no partner yet`);
    t.ok(e.data.inCall === false, `${p.name}: not in a call`);
    const h = await p.waitFor('call-history', { timeout: 5000 }).catch(() => null);
    t.ok(h && Array.isArray(h.data) && h.data.length === 0, `${p.name}: call-history [] after sign-in`);
  }
  t.ok(A.internals.connected && A.internals.registered, 'A: socket connected + registered');
  const { rows } = await env.db.query('SELECT id, secret_hash FROM users WHERE id = ANY($1)', [[A.id, B.id]]);
  t.eq(rows.length, 2, 'both users exist in the local DB');
  const rA = rows.find((r) => r.id === A.id);
  t.ok(rA && rA.secret_hash === sha256(A.secret) && rA.secret_hash !== A.secret, 'secret is stored hashed (sha256), not in clear');

  // same phone opens the app again with the same identity (restart): isNew false
  const A2 = await env.phone('A-restart', { identity: { id: A.id, secret: A.secret } });
  const e2 = await A2.start();
  t.ok(e2.data.isNew === false, 'second sign-in of a known identity: isNew = false');

  // wrong secret for an existing id
  const evil = await env.phone('imposter', { identity: { id: B.id, secret: genIdentity().secret } });
  evil.sock.connect();
  const re = await evil.waitFor('register-error', { timeout: 8000 }).catch(() => null);
  t.ok(re && re.data.code === 'id-taken', "wrong secret for an existing id -> register-error 'id-taken'", re && JSON.stringify(re.data));
  evil.stop();

  // malformed id / short secret never creates an account
  const bad = await env.phone('bad-id', { identity: { id: 'hacker', secret: genIdentity().secret } });
  bad.sock.connect();
  const be = await bad.waitFor('register-error', { timeout: 8000 }).catch(() => null);
  t.ok(be && be.data.code === 'bad-request', "malformed id -> register-error 'bad-request'", be && JSON.stringify(be.data));
  bad.stop();
  const none = await env.db.query("SELECT 1 FROM users WHERE id = 'hacker'");
  t.eq(none.rows.length, 0, 'malformed id created no account');
}

// ------------------------------------------------------------------------------------------------------------------------------
const takeover = (viaAction) => async (t, env) => {
  // The same account opened on a second device: the first one must stop (server answers 'replaced') and must STAY stopped.
  // viaAction=false: the old device finds out through its long poll; true: through the reply to something the user does (a reaction).
  const old = await env.phone('old');
  await old.start();
  await sleep(500); // a long poll is in flight
  const neu = await env.phone('new', { identity: { id: old.id, secret: old.secret } });
  const t0 = nowMs();
  await neu.start();
  const m = old.mark();
  if (viaAction) old.send('reaction', { msgId: 'x', emoji: '\uD83D\uDC4D' });
  const rep = await old.waitFor('replaced', { since: m, timeout: 25000 }).catch(() => null);
  t.ok(rep, "old device receives 'replaced'");
  if (rep) t.metric('replaced after new sign-in (ms)', Math.round(rep.t - t0));
  await sleep(9000);
  const reconnects = old.all('connect', { since: m }).length;
  t.eq(reconnects, 0, "old device does not reconnect/re-register after 'replaced' (no ping-pong takeover)");
  const { rows } = await env.db.query('SELECT session_id FROM users WHERE id = $1', [old.id]);
  t.ok(rows[0].session_id === neu.sock.sessionId, 'server still holds the NEW device session');
  t.ok(!old.sock.connected, 'old socket reports disconnected');
};

// ------------------------------------------------------------------------------------------------------------------------------
async function pair(t, env) {
  const p = await mkPair(env);
  const { A, B } = p;
  t.metric('pair A->B until both got pair-success (ms)', Math.round(p.pairMs));
  const eA = A.find('pair-success');
  const eB = B.find('pair-success');
  t.eq(eA.data.partnerId, B.id, 'A: pair-success.partnerId = B');
  t.eq(eB.data.partnerId, A.id, 'B: pair-success.partnerId = A');
  t.ok(eA.data.isPartnerOnline === true, 'A sees B online at pairing');
  t.ok(eB.data.isPartnerOnline === true, 'B sees A online at pairing');
  t.eq(A.internals.partnerId, B.id, 'A socket remembers partnerId');
  t.eq(B.internals.partnerId, A.id, 'B socket remembers partnerId');
  const { rows } = await env.db.query('SELECT user_id, partner_id FROM pairings WHERE user_id = ANY($1)', [[A.id, B.id]]);
  t.eq(rows.length, 2, 'two pairing rows in the DB (both directions)');

  // errors
  let m = A.mark();
  A.emit('pair-with-partner', { targetPartnerId: A.id });
  let e = await A.waitFor('pair-error', { since: m, timeout: 8000 }).catch(() => null);
  t.ok(e, 'pairing with an own code (while paired) is refused with pair-error', e && e.data.message);
  const C = await env.phone('C');
  await C.start();
  m = C.mark();
  C.emit('pair-with-partner', { targetPartnerId: A.id });
  e = await C.waitFor('pair-error', { since: m, timeout: 8000 }).catch(() => null);
  t.ok(e && /already paired/i.test(e.data.message), "third phone pairing with a busy code -> 'already paired'", e && e.data.message);
  m = C.mark();
  C.emit('pair-with-partner', { targetPartnerId: 'P2P-ZZZZZZ' });
  e = await C.waitFor('pair-error', { since: m, timeout: 8000 }).catch(() => null);
  t.ok(e && /No one has used that code/i.test(e.data.message), "unknown code -> 'No one has used that code yet'", e && e.data.message);
  m = C.mark();
  C.emit('pair-with-partner', { targetPartnerId: 'nope' });
  e = await C.waitFor('pair-error', { since: m, timeout: 8000 }).catch(() => null);
  t.ok(e && /not in the right format/i.test(e.data.message), "malformed code -> 'not in the right format'", e && e.data.message);
}

// ------------------------------------------------------------------------------------------------------------------------------
// Used directly (no proxy) AND by the proxy profiles in network.js
async function messagesBody(t, env, { n = 20 } = {}) {
  const p = await mkPair(env);
  const { A, B } = p;
  t.metric('sign-in both (ms)', Math.round(p.registerMs));
  t.metric('pair attempts', p.pairAttempts);
  const label = env.profileName;
  const run = async (from, to, prefix, extra) => {
    const r = await exchange(env, from, to, n, prefix, extra);
    const seen = await seenAtSender(from, r.ids, r.firstAt, r.mFrom, 20000 * env.scale);
    return { ...r, seen };
  };
  const ab = await run(A, B, 'ab');
  const ba = await run(B, A, 'ba');
  const burst = await run(A, B, 'bu', { burst: true });
  for (const [name, r] of [['A->B paced', ab], ['B->A paced', ba], ['A->B burst', burst]]) {
    t.eq(r.missing, [], `${name}: no message lost`);
    t.ok(r.inOrder, `${name}: arrived in send order`);
    t.ok(r.textOk, `${name}: text/unicode intact`);
    if (r.dups) t.warn(`${name}: ${r.dups} duplicate delivery(ies) at RtSocket level (app dedupes by id in appendMessage)`);
    t.metric(`${name} raw duplicate deliveries`, r.dups);
    t.eq(r.seen.missing, [], `${name}: every message reported 'messages-seen' to the sender`);
    t.lat(`${name} latency`, r.latency);
    t.lat(`${name} seen latency`, r.seen.lat);
  }
  t.lat('paced latency (A->B + B->A)', ab.latency.concat(ba.latency));
  t.metric('burst of 20: all delivered after (ms)', Math.round(burst.totalMs));
  // strict exactly-once at the socket layer
  t.eq(ab.dups + ba.dups + burst.dups, 0, `exactly once at RtSocket level [${label}]`);
  // DB drains: seen -> row deleted, ev- rows acked
  const d = await drained(env.db, [A.id, B.id], 20000 * env.scale);
  t.ok(d.ok, 'pending_messages is empty afterwards (seen rows + ev- rows were deleted)', JSON.stringify(d.rows));
  return { A, B };
}

async function messages(t, env) {
  await messagesBody(t, env);
}

// ------------------------------------------------------------------------------------------------------------------------------
// RtSocket retries a request whose answer got lost (same body, 700 ms / 1400 ms later). The server must treat the repeat as the same
// message even when the partner has already seen the first copy and its row is gone.
async function resendAfterSeen(t, env) {
  const { A, B } = await mkPair(env);
  const id = 'rs-' + Math.random().toString(36).slice(2, 8);
  const msg = { message: { id, text: 'sent twice (answer to the first request was lost)', timestamp: Date.now() } };
  const mB = B.mark();
  A.send('chat-message', msg);
  await B.waitFor('chat-message', { since: mB, pred: (d) => d.id === id, timeout: 10000 });
  const d1 = await drained(env.db, [A.id, B.id], 10000);
  t.ok(d1.ok, 'after B saw it the row is gone (normal flow)', JSON.stringify(d1.rows));
  await sleep(500);
  await A.sock.run('chat-message', msg); // the late retry of the very same request
  await sleep(1500);
  const rows = await rowsFor(env.db, [A.id, B.id], id);
  t.eq(rows.length, 0, 'a late retry of an already delivered + seen message must not re-create its pending row', JSON.stringify(rows));
  const again = B.all('chat-message', { since: mB, pred: (d) => d.id === id }).length;
  t.metric('times B got the message', again);
  // what the zombie row does later: it is delivered again when B signs in next
  if (rows.length) {
    B.hold = true;
    B.sock.disconnect();
    await sleep(500);
    const m2 = B.mark();
    await goOnline(B);
    const e = await B.waitFor('chat-message', { since: m2, pred: (d) => d.id === id, timeout: 5000 }).catch(() => null);
    t.metric('zombie row re-delivered on B\'s next sign-in', e ? 'yes' : 'no');
  }
}

// ------------------------------------------------------------------------------------------------------------------------------
async function events(t, env) {
  // B does NOT auto-confirm 'seen': we need the rows to stay queued to verify delete-message / clear-chat really remove them
  const { A, B } = await mkPair(env, { optsB: { autoSeen: false } });
  const lat = {};
  const relay = async (name, send, expectName, pred) => {
    const m = B.mark();
    const t0 = nowMs();
    send();
    const e = await B.waitFor(expectName, { since: m, pred, timeout: 10000 }).catch(() => null);
    t.ok(e, `${name}: partner receives '${expectName}'`);
    if (e) lat[name] = e.t - t0;
    return e;
  };

  await relay('reaction', () => A.send('reaction', { msgId: 'mx-1', emoji: '❤️' }), 'reaction', (d) => d.msgId === 'mx-1' && d.emoji === '❤️');
  await relay('reaction removed', () => A.send('reaction', { msgId: 'mx-1', emoji: null }), 'reaction', (d) => d.msgId === 'mx-1' && d.emoji === null);
  await relay('media-toggle', () => A.send('media-toggle', { mediaStatus: { video: false, audio: true } }), 'media-toggle', (d) => d.mediaStatus && d.mediaStatus.video === false);
  await relay('photo-opened', () => A.send('photo-opened', { msgId: 'ph-1' }), 'photo-opened', (d) => d.msgId === 'ph-1');
  await relay('screenshot-attempt', () => A.send('screenshot-attempt', { msgId: 'ph-1', kind: 'photo' }), 'screenshot-attempt', (d) => d.msgId === 'ph-1');
  await relay('media-saved', () => A.send('media-saved', { msgId: 'ph-1', kind: 'video' }), 'media-saved', (d) => d.kind === 'video');

  // none of the wrapped events may leak to the app as a chat message
  t.eq(B.all('chat-message', { pred: (d) => String(d.id).startsWith('ev-') || d.rtEvent }).length, 0, "partner events are unwrapped: no 'ev-' chat-message reaches the app");

  // delete-message: B has the message (unseen) -> A deletes it for everyone
  const mid = 'del-' + Math.random().toString(36).slice(2, 8);
  const mB = B.mark();
  A.send('chat-message', { message: { id: mid, text: 'to be deleted', timestamp: Date.now() } });
  await B.waitFor('chat-message', { since: mB, pred: (d) => d.id === mid, timeout: 10000 });
  t.eq((await rowsFor(env.db, [A.id, B.id], mid)).length, 1, 'before delete: message row is queued (partner has not seen it)');
  await relay('delete-message', () => A.send('delete-message', { id: mid }), 'message-deleted', (d) => d.id === mid);
  t.eq((await rowsFor(env.db, [A.id, B.id], mid)).length, 0, 'delete-message really removed the row from the DB');

  // clear-chat: removes everything still queued in both directions, partner is told
  const ids = ['cc-1', 'cc-2', 'cc-3'].map((x) => x + '-' + Math.random().toString(36).slice(2, 6));
  const mB2 = B.mark();
  for (const id of ids) A.send('chat-message', { message: { id, text: 'x ' + id, timestamp: Date.now() } });
  await until(() => ids.every((id) => B.find('chat-message', { since: mB2, pred: (d) => d.id === id })), 10000, 'cc messages at B');
  B.send('chat-message', { message: { id: 'cc-back-' + ids[0], text: 'from B', timestamp: Date.now() } });
  await until(async () => (await rowsFor(env.db, [A.id, B.id], 'cc-%')).length >= 3, 8000, 'cc rows queued');
  await relay('clear-chat', () => A.send('clear-chat', { id: 'clr-1' }), 'chat-cleared', (d) => d.id === 'clr-1');
  const left = await rowsFor(env.db, [A.id, B.id], 'cc-%');
  t.eq(left.map((r) => r.id), [], 'clear-chat removed all queued chat messages in both directions');

  // every ev- row must be acked (ack-events) and removed
  const d = await drained(env.db, [A.id, B.id], 10000, 'ev-%');
  t.ok(d.ok, "all queued 'ev-' event rows are removed after the partner acknowledged them (ack-events)", JSON.stringify(d.rows));
  for (const [k, v] of Object.entries(lat)) t.metric(`relay ${k} (ms)`, Math.round(v));
  t.lat('relay latency (all events)', Object.values(lat));

  // events for an OFFLINE partner wait in the queue and arrive when it returns
  const off = await goOffline(B);
  if (off.ghost) t.warn('B reconnected by itself after disconnect() (see scenario disconnect-is-final)');
  const m3 = B.mark();
  A.send('reaction', { msgId: 'mx-9', emoji: '👍' });
  await sleep(1000);
  t.ok((await rowsFor(env.db, [B.id], 'ev-%')).length >= 1, "event for an offline partner is parked in the queue ('ev-' row)");
  await goOnline(B);
  const e = await B.waitFor('reaction', { since: m3, pred: (d) => d.msgId === 'mx-9', timeout: 10000 }).catch(() => null);
  t.ok(e, 'partner receives the parked reaction after coming back');
  const d2 = await drained(env.db, [A.id, B.id], 10000, 'ev-%');
  t.ok(d2.ok, "parked event row removed after it was handed over + acked", JSON.stringify(d2.rows));
}

// ------------------------------------------------------------------------------------------------------------------------------
async function offlineDelivery(t, env) {
  const { A, B } = await mkPair(env);
  const off = await goOffline(B);
  t.metric('B ghost-reconnected after disconnect()', off.ghost ? 1 : 0);
  const ids = Array.from({ length: 5 }, (_, i) => `off-${i}-${Math.random().toString(36).slice(2, 6)}`);
  const mA = A.mark();
  for (let i = 0; i < ids.length; i++) A.send('chat-message', { message: { id: ids[i], text: `offline msg ${i}`, timestamp: Date.now() + i } });
  await sleep(1500);
  const q = await rowsFor(env.db, [A.id, B.id]);
  t.eq(q.map((r) => r.id).sort(), ids.slice().sort(), 'all 5 messages are parked in pending_messages while B is offline');
  t.eq(B.all('chat-message', { pred: (d) => ids.includes(d.id) }).length, 0, 'B received nothing while disconnected');
  const mB = B.mark();
  const t0 = nowMs();
  await goOnline(B);
  await until(() => ids.every((id) => B.find('chat-message', { since: mB, pred: (d) => d.id === id })), 15000, 'redelivery of 5 messages').catch(() => {});
  const got = B.all('chat-message', { since: mB, pred: (d) => ids.includes(d.id) });
  t.eq(got.map((e) => e.data.id), ids, 'B receives all 5, exactly once, in the order they were sent');
  if (got.length) t.metric('B reconnect -> last of 5 delivered (ms)', Math.round(got[got.length - 1].t - t0));
  const seen = await seenAtSender(A, ids, Object.fromEntries(got.map((e) => [e.data.id, e.t])), mA, 15000);
  t.eq(seen.missing, [], "A gets 'messages-seen' for all 5 after B came back");
  const d = await drained(env.db, [A.id, B.id], 15000);
  t.ok(d.ok, 'rows deleted after seen (DB empty)', JSON.stringify(d.rows));
}

// ------------------------------------------------------------------------------------------------------------------------------
async function receiptForAwaySender(t, env) {
  // The sender went away (bye): when the receiver marks the message seen, a receipt waits for the sender.
  const { A, B } = await mkPair(env);
  const id = 'rcp-' + Math.random().toString(36).slice(2, 8);
  const mB = B.mark();
  const mA = A.mark();
  // keep B from confirming immediately: send, let B receive, then A leaves, then B confirms
  B.autoSeen = false;
  A.send('chat-message', { message: { id, text: 'hello receipt', timestamp: Date.now() } });
  await B.waitFor('chat-message', { since: mB, pred: (d) => d.id === id, timeout: 10000 });
  await goOffline(A, { bye: true });
  const pres = await env.db.query('SELECT offline FROM users WHERE id = $1', [A.id]);
  t.ok(pres.rows[0].offline === true, "bye() marks the sender offline on the server");
  B.send('messages-seen', { ids: [id] });
  await until(async () => (await rowsFor(env.db, [A.id], 'seen-%')).length === 1, 8000, 'receipt row queued for the away sender').catch(() => {});
  t.eq((await rowsFor(env.db, [A.id], 'seen-%')).map((r) => r.id), ['seen-' + id], 'receipt row seen-<id> parked for the away sender');
  await goOnline(A);
  const e = await A.waitFor('chat-message', { since: mA, pred: (d) => d.id === 'seen-' + id, timeout: 10000 }).catch(() => null);
  t.ok(e && e.data.receipt && e.data.receipt.kind === 'text' && e.data.receipt.text === 'hello receipt', 'sender gets the receipt (kind text + preview) when it returns', e && JSON.stringify(e.data));
  const d = await drained(env.db, [A.id, B.id], 10000);
  t.ok(d.ok, 'receipt removed once seen (DB empty)', JSON.stringify(d.rows));
}

// ------------------------------------------------------------------------------------------------------------------------------
async function callsBody(t, env, { attempts = 1, scale = env.scale } = {}) {
  const { A, B } = await mkPair(env);
  const rings = [];
  const accepts = [];
  const ends = [];
  const declines = [];
  let tapsExtra = 0;
  let startTaps = 0;
  // A user whose "call" button seems to do nothing taps it again. start-call is never retried by RtSocket (not safe to repeat), so on a lossy
  // network the first tap can vanish without any message to the user (see report). Returns the first 'incoming-call' and the number of taps.
  const ring = async (video) => {
    for (let tap = 1; tap <= 3; tap++) {
      const mB = B.mark();
      const t0 = nowMs();
      const ackP = new Promise((res) => A.sock.emit('start-call', { video }, (a) => res(a)));
      const inc = await B.waitFor('incoming-call', { since: mB, timeout: (tap === 1 ? 12000 : 15000) * scale }).catch(() => null);
      startTaps += tap - 1;
      if (inc) return { inc, t0, ackP, tap, mB };
    }
    return null;
  };

  for (let i = 0; i < attempts; i++) {
    // ---- call 1: ring -> accept -> ping -> caller hangs up
    let id = null;
    const mA = A.mark();
    let t0 = nowMs();
    const r = await ring(i % 2 === 0);
    t.ok(r, `call ${i + 1}: callee gets 'incoming-call' (within 3 taps of the call button)`);
    if (!r) return;
    const { inc, ackP } = r;
    const mB = r.mB;
    if (r.tap === 1) rings.push(inc.t - r.t0);
    t.eq(inc.data.callerId, A.id, 'incoming-call.callerId = caller');
    t.ok(inc.data.video === (i % 2 === 0), 'incoming-call.video matches the request');
    const ack = await Promise.race([ackP, sleep(8000 * scale).then(() => null)]);
    if (ack && ack.id) t.eq(String(ack.id), String(inc.data.id), 'start-call ack id = incoming-call id');
    else t.warn(`call ${i + 1}: start-call ack not received (lost/failed request)`);
    id = inc.data.id;

    // a second call while one is ringing is refused
    if (i === 0 && env.profileName !== 'bad') {
      const m2 = A.mark();
      A.emit('start-call', { video: true });
      const ce = await A.waitFor('call-error', { since: m2, timeout: 10000 }).catch(() => null);
      t.ok(ce && /already in progress/i.test(ce.data.message), "start-call while ringing -> call-error 'already in progress'", ce && JSON.stringify(ce.data));
    }

    t0 = nowMs();
    const mA2 = A.mark();
    B.emit('accept-call');
    let acc = await A.waitFor('call-accepted', { since: mA2, timeout: 20000 * scale }).catch(() => null);
    if (!acc) {
      tapsExtra++;
      t0 = nowMs();
      B.emit('accept-call');
      acc = await A.waitFor('call-accepted', { since: mA2, timeout: 20000 * scale }).catch(() => null);
    }
    t.ok(acc, `call ${i + 1}: caller gets 'call-accepted'`);
    if (!acc) return;
    accepts.push(acc.t - t0);
    t.eq(String(acc.data.id), String(id), 'call-accepted.id = call id');

    const pa = await ping(A);
    const pb = await ping(B);
    t.ok(pa && pa.active === true && pb && pb.active === true, 'call-ping: active=true on both phones during the call', JSON.stringify([pa, pb]));
    await sleep(1100); // some talk time so that duration is >= 1

    t0 = nowMs();
    const mB3 = B.mark();
    A.emit('end-call');
    let end = await B.waitFor('call-ended', { since: mB3, timeout: 20000 * scale }).catch(() => null);
    if (!end) {
      tapsExtra++;
      t0 = nowMs();
      A.emit('end-call');
      end = await B.waitFor('call-ended', { since: mB3, timeout: 20000 * scale }).catch(() => null);
    }
    t.ok(end, `call ${i + 1}: callee gets 'call-ended' after the caller hung up`);
    if (end) ends.push(end.t - t0);
    const pa2 = await ping(A);
    const pb2 = await ping(B);
    t.ok(pa2 && pa2.active === false && pb2 && pb2.active === false, 'call-ping: active=false on both phones after the call', JSON.stringify([pa2, pb2]));
    if (i === 0) {
      // call log entry in both chats
      const ea = await A.waitFor('chat-message', { since: mA, pred: (d) => d.call, timeout: 10000 }).catch(() => null);
      const eb = await B.waitFor('chat-message', { since: mB, pred: (d) => d.call, timeout: 10000 }).catch(() => null);
      t.ok(ea && ea.data.call.status === 'completed' && ea.data.call.outgoing === true && ea.data.call.duration >= 1, 'caller chat gets a completed/outgoing call entry with duration', ea && JSON.stringify(ea.data.call));
      t.ok(eb && eb.data.call.status === 'completed' && eb.data.call.outgoing === false, 'callee chat gets a completed/incoming call entry', eb && JSON.stringify(eb.data.call));
    }

    // ---- call 2: ring -> callee declines
    const mA4 = A.mark();
    const r2 = await ring(false);
    t.ok(r2, `call ${i + 1} (decline round): callee gets 'incoming-call' (within 3 taps)`);
    if (!r2) return;
    await sleep(1500); // the callee looks at the screen for a moment before declining
    t0 = nowMs();
    B.emit('decline-call');
    const dec = await until(() => A.find('call-declined', { since: mA4 }) || A.find('call-ended', { since: mA4 }), 20000 * scale, 'caller notified of the decline').catch(() => null);
    const how = dec ? dec.name : 'nothing';
    t.ok(how === 'call-declined', "decline path: the caller receives 'call-declined' (so the app can say 'Your partner declined the call')", `caller received: ${how}`);
    if (dec) declines.push(dec.t - t0);
    await sleep(300);
    const pp = await ping(A);
    t.ok(pp && pp.active === false, 'after decline the call is not active', JSON.stringify(pp));
  }

  t.lat('ring latency (start-call -> incoming-call)', rings);
  t.lat('accept latency (accept-call -> call-accepted)', accepts);
  t.lat('hang-up latency (end-call -> call-ended)', ends);
  t.lat('decline latency (decline-call -> caller notified)', declines);
  if (tapsExtra) t.metric('extra user taps needed (accept / end)', tapsExtra);
  t.metric('extra taps on the call button (first start-call vanished)', startTaps);
  return { A, B };
}

async function calls(t, env) {
  const { A, B } = await callsBody(t, env, { attempts: 3 });
  if (!A) return;
  // ---- unanswered: the server marks it missed after 40 s. Shorten the wait by moving started_at back 41 s.
  const mB = B.mark();
  const mA = A.mark();
  const ackP = new Promise((res) => A.sock.emit('start-call', { video: true }, (a) => res(a)));
  await B.waitFor('incoming-call', { since: mB, timeout: 10000 });
  const ack = await ackP;
  await env.db.query("UPDATE call_logs SET started_at = now() - interval '41 seconds' WHERE id = $1", [ack.id]);
  const t0 = nowMs();
  const pa = await ping(A);
  t.ok(pa && pa.active === false, 'call-ping after 41 s of ringing -> active=false (ring timeout enforced by the server)', JSON.stringify(pa));
  // both phones are polling too: whichever request notices the expiry first tells the caller (see scenario 'which event does the caller get')
  const miss = await until(() => A.find('call-missed', { since: mA }) || A.find('call-ended', { since: mA }), 5000, 'caller notified').catch(() => null);
  t.ok(miss, "caller is told the unanswered call is over ('call-missed' or 'call-ended')");
  if (miss) t.metric('unanswered: caller got', miss.name);
  const ended = await B.waitFor('call-ended', { since: mB, timeout: 10000 }).catch(() => null);
  t.ok(ended, "callee's phone is told the unanswered call is over ('call-ended')");
  if (ended) t.metric('unanswered: callee notified after caller ping (ms)', Math.round(ended.t - t0));
  const row = (await env.db.query('SELECT status, duration_s FROM call_logs WHERE id = $1', [ack.id])).rows[0];
  t.ok(row.status === 'missed', "call_logs.status = 'missed'", JSON.stringify(row));
  const ea = await A.waitFor('chat-message', { since: mA, pred: (d) => d.call && d.call.status === 'missed', timeout: 8000 }).catch(() => null);
  const eb = await B.waitFor('chat-message', { since: mB, pred: (d) => d.call && d.call.status === 'missed', timeout: 8000 }).catch(() => null);
  t.ok(ea && eb, 'both chats get a missed-call entry');

  // ---- callee hangs up while still ringing
  const mB2 = B.mark();
  const mA2 = A.mark();
  A.emit('start-call', { video: true });
  await B.waitFor('incoming-call', { since: mB2, timeout: 10000 });
  await sleep(1500);
  B.emit('end-call');
  const e2 = await until(() => A.find('call-ended', { since: mA2 }) || A.find('call-missed', { since: mA2 }) || A.find('call-declined', { since: mA2 }), 10000, 'caller notified').catch(() => null);
  t.ok(e2, "callee 'end-call' while ringing -> the caller's call screen is closed by a call-ended/missed/declined event");
  if (e2) t.metric("callee 'end-call' while ringing: caller got", e2.name);

  // ---- caller disappears (bye) while ringing
  const mB3 = B.mark();
  A.emit('start-call', { video: true });
  await B.waitFor('incoming-call', { since: mB3, timeout: 10000 });
  A.sock.bye();
  const e3 = await B.waitFor('call-ended', { since: mB3, timeout: 10000 }).catch(() => null);
  t.ok(e3, "caller vanishes while ringing (bye) -> callee gets 'call-ended'");
}

// Callee hangs up the very moment the ring arrives (before the caller's own long poll has even reported the call).
async function callInstantHangupRace(t, env) {
  const { A, B } = await mkPair(env);
  let notified = 0;
  const N = 6;
  const lat = [];
  const viaPing = [];
  for (let i = 0; i < N; i++) {
    const mA = A.mark();
    const mB = B.mark();
    A.emit('start-call', { video: false });
    await B.waitFor('incoming-call', { since: mB, timeout: 10000 });
    const t0 = nowMs();
    B.emit(i % 2 ? 'decline-call' : 'end-call'); // immediately
    const e = await until(() => A.find('call-ended', { since: mA }) || A.find('call-declined', { since: mA }), 8000, 'caller notified').catch(() => null);
    if (e) {
      notified++;
      lat.push(e.t - t0);
    } else {
      // what the app's call screen does every 6 s: call-ping
      const p = await ping(A);
      viaPing.push(p && p.active === false ? nowMs() - t0 : null);
    }
    await sleep(800);
  }
  t.metric('instant hang-ups notified by RtSocket within 8 s', notified + '/' + N);
  t.lat('notified latency', lat);
  t.metric('missed by RtSocket, caught by call-ping (the app does this every 6 s)', viaPing.length ? viaPing.map((x) => (x === null ? 'ping said still active!' : Math.round(x) + 'ms')).join(', ') : 'none');
  t.ok(viaPing.every((x) => x !== null), 'every call that RtSocket did not report is reported inactive by call-ping (safety net works)');
  if (notified < N) t.warn(`${N - notified}/${N} instant hang-ups were not reported to the caller by RtSocket within 8 s (only the 6 s call-ping safety net of the call screen catches it)`);
}

// Unanswered calls expire on the server. Who notices first (caller's or callee's long poll) decides which event the caller gets.
async function callMissedKind(t, env) {
  const { A, B } = await mkPair(env);
  const N = 8;
  const kinds = [];
  for (let i = 0; i < N; i++) {
    const mA = A.mark();
    const mB = B.mark();
    const ackP = new Promise((res) => A.sock.emit('start-call', { video: true }, (a) => res(a)));
    await B.waitFor('incoming-call', { since: mB, timeout: 10000 });
    const ack = await ackP;
    await sleep(700 + Math.random() * 500); // both polls are running and have seen the ringing call
    await env.db.query("UPDATE call_logs SET started_at = now() - interval '41 seconds' WHERE id = $1", [ack.id]); // no ping: the polls must find it
    const e = await until(() => A.find('call-missed', { since: mA }) || A.find('call-ended', { since: mA }), 10000, 'caller notified').catch(() => null);
    kinds.push(e ? e.name : 'nothing');
    await until(() => B.find('call-ended', { since: mB }) || B.find('call-missed', { since: mB }), 10000, 'callee notified').catch(() => kinds.push('callee-not-notified'));
    await sleep(600);
  }
  const missed = kinds.filter((k) => k === 'call-missed').length;
  t.metric('caller event per trial', kinds.join(','));
  t.ok(!kinds.includes('nothing') && !kinds.includes('callee-not-notified'), 'both phones are always told the unanswered call is over');
  t.ok(missed === N, "caller always gets 'call-missed' ('Your partner did not answer'), whichever phone's long poll notices the timeout first", `call-missed ${missed}/${N}, the rest arrived as call-ended`);
}

// 40 s real ring timeout, nobody touches anything: both phones just poll
async function callRingTimeoutReal(t, env) {
  const { A, B } = await mkPair(env);
  const mA = A.mark();
  const mB = B.mark();
  const t0 = nowMs();
  A.emit('start-call', { video: true });
  await B.waitFor('incoming-call', { since: mB, timeout: 10000 });
  const endA = await until(() => A.find('call-missed', { since: mA }) || A.find('call-ended', { since: mA }), 70000, "caller notified of the unanswered call").catch(() => null);
  const endB = await until(() => B.find('call-ended', { since: mB }) || B.find('call-missed', { since: mB }), 70000, 'callee notified').catch(() => null);
  t.ok(endA, 'caller is told the call went unanswered by itself (no user action)');
  t.ok(endB, 'callee ringing screen is closed by itself');
  if (endA) {
    t.metric('caller notified after (s)', Math.round(((endA.t - t0) / 1000) * 10) / 10);
    t.metric('caller event', endA.name);
    t.ok((endA.t - t0) / 1000 >= 39 && (endA.t - t0) / 1000 <= 50, 'ring timeout is ~40 s (39..50 s observed window)');
    t.ok(endA.name === 'call-missed', "caller gets 'call-missed' (not just 'call-ended') so the app can say 'Your partner did not answer'", `got ${endA.name}`);
  }
  if (endB) t.metric('callee notified after (s)', Math.round(((endB.t - t0) / 1000) * 10) / 10);
}

// ------------------------------------------------------------------------------------------------------------------------------
async function presence(t, env) {
  const { A, B } = await mkPair(env);
  await sleep(1500); // let both long polls settle: a bye() that overlaps a poll which is just restarting can be undone by it (see report)
  // B leaves politely (bye)
  let m = A.mark();
  let t0 = nowMs();
  B.hold = true;
  B.sock.bye();
  B.sock.disconnect();
  let e = await A.waitFor('partner-status', { since: m, pred: (d) => d.online === false, timeout: 15000 }).catch(() => null);
  t.ok(e, "A sees partner-status offline after B's bye()");
  if (e) t.metric('offline seen after bye (ms)', Math.round(e.t - t0));
  t.ok(e && typeof e.data.lastSeen === 'number', 'partner-status carries lastSeen');
  t.eq(A.internals.partnerOnline, false, "A socket's partnerOnline = false");
  // B comes back
  m = A.mark();
  t0 = nowMs();
  await goOnline(B);
  e = await A.waitFor('partner-status', { since: m, pred: (d) => d.online === true, timeout: 15000 }).catch(() => null);
  t.ok(e, 'A sees partner-status online when B reconnects');
  if (e) t.metric('online seen after B reconnect (ms)', Math.round(e.t - t0));
  const reg = B.all('registered').pop();
  t.ok(reg && reg.data.isPartnerOnline === true, "B's 'registered' says the partner is online");
}

async function presenceSilentDrop(t, env) {
  // The phone just loses signal / is killed: no bye(). The partner must still notice (45 s presence window).
  const { A, B } = await mkPair(env);
  const m = A.mark();
  const t0 = nowMs();
  await goOffline(B);
  const e = await A.waitFor('partner-status', { since: m, pred: (d) => d.online === false, timeout: 75000 }).catch(() => null);
  t.ok(e, 'A eventually sees B offline without bye()');
  if (e) {
    const s = (e.t - t0) / 1000;
    t.metric('offline seen after silent drop (s)', Math.round(s * 10) / 10);
    t.ok(s > 35 && s < 60, 'detected inside the 45 s presence window (35..60 s)');
  }
  t.metric('app calls RtSocket.bye() anywhere', 'no (grep: only the definition)');
}

// ------------------------------------------------------------------------------------------------------------------------------
async function unpair(t, env) {
  const { A, B } = await mkPair(env);
  A.send('chat-message', { message: { id: 'pre-' + Math.random().toString(36).slice(2, 6), text: 'queued before unpair', timestamp: Date.now() } });
  const mB0 = B.mark();
  await B.waitFor('chat-message', { since: mB0, timeout: 10000 });
  const mA = A.mark();
  const mB = B.mark();
  const t0 = nowMs();
  A.emit('unpair');
  const ea = await A.waitFor('unpaired', { since: mA, timeout: 10000 }).catch(() => null);
  const eb = await B.waitFor('unpaired', { since: mB, timeout: 15000 }).catch(() => null);
  t.ok(ea && ea.data.message === 'Unpaired.', "A (initiator) gets 'unpaired' (Unpaired.)", ea && JSON.stringify(ea.data));
  t.ok(eb && /partner has unpaired/i.test(eb.data.message), "B gets 'unpaired' (Your partner has unpaired.)", eb && JSON.stringify(eb.data));
  if (ea) t.metric('unpair: initiator notified (ms)', Math.round(ea.t - t0));
  if (eb) t.metric('unpair: partner notified (ms)', Math.round(eb.t - t0));
  t.eq(A.internals.partnerId, null, 'A forgot the partner');
  t.eq(B.internals.partnerId, null, 'B forgot the partner');
  const { rows } = await env.db.query('SELECT 1 FROM pairings WHERE user_id = ANY($1)', [[A.id, B.id]]);
  t.eq(rows.length, 0, 'pairing rows deleted from the DB');
  const d = await drained(env.db, [A.id, B.id], 10000, '%');
  t.ok(d.ok, 'messages queued between the two are deleted on unpair (DB empty)', JSON.stringify(d.rows));
  // sending after unpair does not vanish silently
  const mB2 = B.mark();
  B.send('chat-message', { message: { id: 'post-' + Math.random().toString(36).slice(2, 6), text: 'after', timestamp: Date.now() } });
  const e = await B.waitFor('unpaired', { since: mB2, timeout: 10000 }).catch(() => null);
  t.ok(e && /not paired/i.test(e.data.message), "message sent after the partner unpaired -> 'unpaired' notice instead of silent loss", e && JSON.stringify(e.data));
  // re-pairing works afterwards
  const m3 = A.mark();
  A.emit('pair-with-partner', { targetPartnerId: B.id });
  const ok = await A.waitFor('pair-success', { since: m3, timeout: 10000 }).catch(() => null);
  t.ok(ok, 'the same two phones can pair again');
}

// ------------------------------------------------------------------------------------------------------------------------------
async function disconnectIsFinal(t, env) {
  // socket.io semantic: after disconnect() the client must stay disconnected until connect() is called again.
  const { A, B } = await mkPair(env);
  B.hold = true;
  await sleep(300); // a long poll is now in flight
  const m = B.mark();
  B.sock.disconnect();
  t.ok(B.sock.connected === false, 'right after disconnect(): connected=false');
  await sleep(8000); // longer than the 6 s long poll
  const spurious = B.all('connect', { since: m }).length;
  t.eq(spurious, 0, "no spurious 'connect' event after disconnect() once the in-flight long poll returns");
  t.ok(B.sock.connected === false, 'still connected=false 8 s after disconnect()', `connected=${B.sock.connected}`);
  // and connect() must work afterwards
  B.hold = false;
  const m2 = B.mark();
  B.sock.connect();
  const c = await B.waitFor('registered', { since: m2, timeout: 10000 }).catch(() => null);
  t.ok(c, 'connect() after disconnect() signs in again (a new connect event is raised)', `connect events: ${B.all('connect', { since: m2 }).length}`);
}

module.exports = {
  scenarios: [
    { name: 'register', fn: register },
    { name: 'takeover: old device stays down (found via long poll)', fn: takeover(false) },
    { name: 'takeover: old device stays down (found via an action reply)', fn: takeover(true) },
    { name: 'pair', fn: pair },
    { name: 'messages (20 A->B, 20 B->A, burst 20) + seen + DB drain', fn: messages },
    { name: 'late retry of a delivered+seen message (idempotency)', fn: resendAfterSeen },
    { name: 'events relay (reaction/delete/clear/ack-events)', fn: events },
    { name: 'offline delivery (5 msgs, reconnect)', fn: offlineDelivery },
    { name: 'receipt for away sender (bye + seen)', fn: receiptForAwaySender },
    { name: 'calls (ring/accept/ping/end/decline/missed)', fn: calls },
    { name: 'call: instant hang-up race (caller poll has not seen the call yet)', fn: callInstantHangupRace },
    { name: 'call: unanswered -> which event does the caller get (8 trials)', fn: callMissedKind },
    { name: 'presence (bye / reconnect)', fn: presence },
    { name: 'unpair', fn: unpair },
    { name: 'disconnect() is final', fn: disconnectIsFinal },
    { name: 'presence: silent drop (no bye)', fn: presenceSilentDrop, slow: true },
    { name: 'call: real 40 s ring timeout', fn: callRingTimeoutReal, slow: true },
  ],
  messagesBody,
  callsBody,
};
