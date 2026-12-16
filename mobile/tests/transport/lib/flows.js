'use strict';
// Reusable pieces of user behaviour built on Phone.
const { nowMs, sleep, until, rnd } = require('./util');

/** Both phones sign in, A pairs with B (the user taps again if the app says it could not reach the server). */
async function mkPair(env, { optsA, optsB, maxAttempts = 8 } = {}) {
  const A = await env.phone('A', optsA);
  const B = await env.phone('B', optsB);
  const t0 = nowMs();
  await Promise.all([A.start(30000 * env.scale), B.start(30000 * env.scale)]);
  const registerMs = nowMs() - t0;
  const t1 = nowMs();
  let attempts = 0;
  for (; attempts < maxAttempts; ) {
    attempts++;
    const mA = A.mark();
    const mB = B.mark();
    A.emit('pair-with-partner', { targetPartnerId: B.id });
    const res = await until(() => A.find('pair-success', { since: mA }) || A.find('pair-error', { since: mA }), 25000 * env.scale, 'pair result on A').catch(() => null);
    if (res && res.name === 'pair-success') {
      // B learns about the pairing either through a 'pair-success' event or - if it signed in again meanwhile - through 'registered'.partnerId
      await until(
        () => B.find('pair-success', { since: mB }) || B.all('registered', { since: mB }).find((e) => e.data.partnerId === A.id),
        30000 * env.scale,
        'B to learn about the pairing'
      ).catch((e) => {
        throw new Error(e.message + ' | B events: ' + B.events.slice(-12).map((x) => x.name).join(','));
      });
      return { A, B, registerMs, pairMs: nowMs() - t1, pairAttempts: attempts };
    }
    await sleep(500);
  }
  throw new Error(`could not pair after ${maxAttempts} attempts`);
}

const idList = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(2, '0')}-${rnd(4, 'abcdefghjkmnpqrstuvwxyz23456789')}`);

/**
 * `from` sends n messages to `to`. Paced = one at a time like a conversation (each waits for the previous to arrive), burst = all in one tick.
 * Returns exactly-once / order / latency facts.
 */
async function exchange(env, from, to, n, prefix, { burst = false, settleMs = 1500, timeout } = {}) {
  const tmo = timeout || 20000 * env.scale;
  const ids = idList(prefix, n);
  const text = (i) => `message ${i} (${prefix}) ✅ ünïcode`;
  const mTo = to.mark();
  const mFrom = from.mark();
  const sentAt = {};
  const sendOne = (id, i) => {
    sentAt[id] = nowMs();
    from.send('chat-message', { message: { id, text: text(i), timestamp: Date.now() } });
  };
  if (burst) ids.forEach(sendOne);
  else {
    for (let i = 0; i < n; i++) {
      sendOne(ids[i], i);
      await to.waitFor('chat-message', { since: mTo, pred: (d) => d && d.id === ids[i], timeout: tmo });
      await sleep(100 + Math.random() * 900); // random think time: the long-poll phase is then random, like real life
    }
  }
  const set = new Set(ids);
  await until(() => ids.every((id) => to.find('chat-message', { since: mTo, pred: (d) => d && d.id === id })), tmo, `all ${n} messages ${prefix} to arrive`).catch(() => {});
  await sleep(settleMs); // late duplicates would show up here
  const arrivals = to.all('chat-message', { since: mTo, pred: (d) => d && set.has(d.id) });
  const firstAt = {};
  const count = {};
  const order = [];
  for (const e of arrivals) {
    count[e.data.id] = (count[e.data.id] || 0) + 1;
    if (!(e.data.id in firstAt)) {
      firstAt[e.data.id] = e.t;
      order.push(e.data.id);
    }
  }
  const missing = ids.filter((id) => !(id in firstAt));
  const dups = Object.values(count).reduce((a, c) => a + (c - 1), 0);
  const latency = ids.filter((id) => id in firstAt).map((id) => firstAt[id] - sentAt[id]);
  const textOk = ids.every((id, i) => {
    const e = arrivals.find((a) => a.data.id === id);
    return !e || e.data.text === text(i);
  });
  const inOrder = JSON.stringify(order) === JSON.stringify(ids.filter((id) => id in firstAt));
  const sendSpanMs = Math.max(...Object.values(sentAt)) - Math.min(...Object.values(sentAt));
  const totalMs = Math.max(...Object.values(firstAt).concat([0])) - Math.min(...Object.values(sentAt));
  return { ids, missing, dups, inOrder, textOk, latency, sendSpanMs, totalMs, firstAt, mFrom, mTo };
}

/** Did the sender get 'messages-seen' for every id (receiver auto-confirms)? Returns latencies relative to the receiver's arrival time. */
async function seenAtSender(from, ids, firstAt, mFrom, timeout) {
  const seenAt = {};
  await until(
    () => {
      for (const e of from.all('messages-seen', { since: mFrom })) for (const id of (e.data && e.data.ids) || []) if (!(id in seenAt)) seenAt[id] = e.t;
      return ids.every((id) => id in seenAt);
    },
    timeout,
    'messages-seen for every id at the sender'
  ).catch(() => {});
  const missing = ids.filter((id) => !(id in seenAt));
  const lat = ids.filter((id) => id in seenAt && id in firstAt).map((id) => seenAt[id] - firstAt[id]);
  return { missing, lat };
}

const rowsFor = async (db, ids, like = '%') =>
  (await db.query('SELECT id, to_id, from_id FROM pending_messages WHERE (to_id = ANY($1) OR from_id = ANY($1)) AND id LIKE $2 ORDER BY created_at', [ids, like])).rows;

async function drained(db, ids, timeout, like = '%') {
  try {
    await until(async () => (await rowsFor(db, ids, like)).length === 0, timeout, 'pending_messages rows to be removed');
    return { ok: true, rows: [] };
  } catch {
    return { ok: false, rows: await rowsFor(db, ids, like) };
  }
}

/** Makes the phone leave the network cleanly: disconnect() and wait until its in-flight long poll is over. */
async function goOffline(phone, { bye = false } = {}) {
  phone.hold = true; // do not auto-register on a stray 'connect'
  if (bye) {
    phone.sock.bye();
    await sleep(300);
  }
  phone.sock.disconnect();
  const m = phone.mark();
  await until(() => !phone.sock.beating, 15000, `${phone.name} in-flight poll to finish`).catch(() => {});
  await sleep(200);
  const ghost = phone.sock.connected || Boolean(phone.find('connect', { since: m }));
  if (ghost) phone.sock.disconnect(); // keep the rest of the scenario honest
  return { ghost };
}

async function goOnline(phone, timeout = 20000) {
  phone.hold = false;
  const m = phone.mark();
  phone.sock.connect();
  return phone.waitFor('registered', { since: m, timeout });
}

module.exports = { mkPair, exchange, seenAtSender, rowsFor, drained, goOffline, goOnline, idList };
