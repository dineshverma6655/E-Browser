'use strict';
// Flows shared by the scenarios: start phones, pair them, send / measure messages, database helpers.
const crypto = require('crypto');
const { sleep, stats } = require('./util');

/** Start a phone (fresh data dir unless `dir` is reused) and wait until the server accepted its sign-in. */
async function boot(X, name, opts = {}) {
  const ph = await X.phone(name, opts);
  await ph.wait('s.isReady && s.myId && s.socket.registered', 20000, 'sign-in');
  return ph;
}

/**
 * Two fresh phones A and B, paired by code (A enters B's code). p2p: also wait for the direct data channel.
 * Returns { A, B, pairMs, p2pMs }.
 */
async function mkPair(X, { p2p = true, chat = false, names = ['A', 'B'] } = {}) {
  const [A, B] = await Promise.all([boot(X, names[0]), boot(X, names[1])]);
  const t0 = Date.now();
  await A.call('pairWithPartner', B.myId);
  await Promise.all([A.wait(`s.partnerId === '${B.myId}'`, 15000, 'A paired'), B.wait(`s.partnerId === '${A.myId}'`, 15000, 'B paired')]);
  const pairMs = Date.now() - t0;
  let p2pMs = null;
  if (p2p) {
    await Promise.all([A.wait('s.p2pChannels >= 1 && s.isPartnerOnline', 30000, 'A direct channel'), B.wait('s.p2pChannels >= 1 && s.isPartnerOnline', 30000, 'B direct channel')]);
    p2pMs = Date.now() - t0;
  }
  if (chat) await Promise.all([A.call('setChatActive', true, true), B.call('setChatActive', true, true)]);
  return { A, B, pairMs, p2pMs };
}

let seq = 0;
const uniq = (p = 'm') => `${p}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

/**
 * `from` sends a text message through the hook; resolves when `to` shows it. Latency = to's first commit with the message minus the
 * sender's timestamp (same machine clock): what a person would see as "delivery time".
 */
async function sendText(from, to, text = uniq(), { timeout = 15000 } = {}) {
  const t0 = Date.now();
  await from.call('sendMessage', text);
  const r = await to.wait(`h.byText(${JSON.stringify(text)})`, timeout, `'${text}' arrives`);
  const m = r.value;
  const mine = (await from.state()).messages.find((x) => x.text === text);
  return { text, id: m.id, latency: m.at - mine.ts, roundTrip: Date.now() - t0, theirs: m, mine };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** A small, valid-looking JPEG data URL of roughly `bytes` bytes (random payload after a JPEG header). */
function photoDataUrl(bytes, seed = 1) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const body = crypto.createHash('sha256').update(String(seed)).digest();
  const parts = [head];
  let n = head.length;
  let i = 0;
  while (n < bytes) {
    const c = crypto.createHash('sha256').update(body).update(String(i++)).digest();
    parts.push(c);
    n += c.length;
  }
  parts.push(Buffer.from([0xff, 0xd9]));
  const buf = Buffer.concat(parts);
  return { url: `data:image/jpeg;base64,${buf.toString('base64')}`, bytes: buf, sha: sha256(buf) };
}

// ---- database (the throwaway server DB) ----
const db = {
  pending: async (X, toId) => (await X.db.query('SELECT id, from_id FROM pending_messages WHERE to_id = $1 ORDER BY created_at', [toId])).rows,
  pendingCount: async (X, toId) => (await X.db.query('SELECT count(*)::int n FROM pending_messages WHERE to_id = $1', [toId])).rows[0].n,
  pendingBetween: async (X, a, b) =>
    (await X.db.query('SELECT count(*)::int n FROM pending_messages WHERE (to_id=$1 AND from_id=$2) OR (to_id=$2 AND from_id=$1)', [a, b])).rows[0].n,
  /** What the server would conclude ~45 s after the phone vanished (heartbeats stopped). */
  markGone: (X, id) => X.db.query("UPDATE users SET online_at = now() - interval '5 minutes', offline = true WHERE id = $1", [id]),
  activeCalls: async (X, id) =>
    (await X.db.query("SELECT id, status, caller_id, callee_id FROM call_logs WHERE ended_at IS NULL AND (caller_id=$1 OR callee_id=$1)", [id])).rows,
  calls: async (X, id) => (await X.db.query('SELECT id, status, duration_s, caller_id, callee_id, video, started_at, answered_at, ended_at FROM call_logs WHERE caller_id=$1 OR callee_id=$1 ORDER BY id', [id])).rows,
  user: async (X, id) => (await X.db.query('SELECT id, secret_hash, offline, online_at FROM users WHERE id=$1', [id])).rows[0],
};

/** Proxy log helpers: when did the phone's long polls / requests reach the backend? */
const heartbeatsSince = (X, since) => X.proxy.log.filter((l) => l.t >= since && /^heartbeat/.test(l.event));

module.exports = { boot, mkPair, sendText, uniq, sha256, photoDataUrl, db, sleep, stats, heartbeatsSince };
