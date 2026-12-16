'use strict';
// Scenarios that go through the latency/fault proxy: network profiles, a blackout in the middle of a burst, long-poll idle behaviour.
const { sleep, nowMs, until, rnd } = require('../lib/util');
const { mkPair, rowsFor, drained, idList } = require('../lib/flows');
const { messagesBody, callsBody } = require('./core');

const PROFILES = {
  wifi: { delayMs: 30, jitterMs: 10 },
  'mobile-4g': { delayMs: 120, jitterMs: 60 },
  bad: { delayMs: 400, jitterMs: 300, dropBefore: 0.1, failAfter: 0.1 },
};
const SCALE = { wifi: 1, 'mobile-4g': 1.5, bad: 3 };

// ------------------------------------------------------------------------------------------------------------------------------
async function blackoutBurst(t, env, { mode, phoneMode, blackoutMs = 15000, n = 30, back = 10 }) {
  const { A, B } = await mkPair(env, { optsA: { mode: phoneMode }, optsB: { mode: phoneMode } });
  const proxy = env.proxy;
  const idsAB = idList('bo-ab', n);
  const idsBA = idList('bo-ba', back);
  const sentAt = {};
  const mA = A.mark();
  const mB = B.mark();
  const t0 = nowMs();
  const timers = [];
  const sendLater = (phone, id, ms, k) =>
    timers.push(
      new Promise((res) =>
        setTimeout(() => {
          sentAt[id] = nowMs();
          phone.send('chat-message', { message: { id, text: `burst ${k}`, timestamp: Date.now() } });
          res();
        }, ms)
      )
    );
  idsAB.forEach((id, k) => sendLater(A, id, k * 1000, k));
  idsBA.forEach((id, k) => sendLater(B, id, 1500 + k * 2200, k));
  setTimeout(() => proxy.blackout(blackoutMs, mode), 8000);
  await Promise.all(timers);
  const tSent = nowMs();
  const all = (to, ids, m) => ids.every((id) => to.find('chat-message', { since: m, pred: (d) => d.id === id }));
  const deadline = 150000;
  await until(() => all(B, idsAB, mB) && all(A, idsBA, mA), deadline, 'every message delivered after the blackout').catch(() => {});
  await sleep(2500);

  const verdict = (to, ids, m, label) => {
    const set = new Set(ids);
    const arr = to.all('chat-message', { since: m, pred: (d) => d && set.has(d.id) });
    const first = {};
    const order = [];
    const cnt = {};
    for (const e of arr) {
      cnt[e.data.id] = (cnt[e.data.id] || 0) + 1;
      if (!(e.data.id in first)) {
        first[e.data.id] = e;
        order.push(e.data.id);
      }
    }
    const missing = ids.filter((id) => !(id in first));
    const dups = Object.values(cnt).reduce((a, c) => a + c - 1, 0);
    const arrivalOk = JSON.stringify(order) === JSON.stringify(ids.filter((id) => id in first));
    // what the app shows: appendMessage keeps the partner's messages sorted by the sender's own timestamp
    const byTs = order.slice().sort((x, y) => first[x].data.timestamp - first[y].data.timestamp);
    const appOk = JSON.stringify(byTs) === JSON.stringify(ids.filter((id) => id in first));
    let inversions = 0;
    const pos = Object.fromEntries(ids.map((id, i) => [id, i]));
    for (let i = 1; i < order.length; i++) if (pos[order[i]] < pos[order[i - 1]]) inversions++;
    const lat = ids.filter((id) => id in first).map((id) => first[id].t - sentAt[id]);
    t.eq(missing, [], `${label}: no message lost`);
    t.eq(dups, 0, `${label}: no message delivered twice at RtSocket level`);
    t.ok(arrivalOk, `${label}: arrival order == send order`, `arrival inversions: ${inversions}`);
    t.ok(appOk, `${label}: order the app shows (sorted by sender timestamp, as appendMessage does) == send order`);
    t.metric(`${label} arrival-order inversions`, inversions);
    if (inversions) t.metric(`${label} arrival sequence (send index of each arrival)`, order.map((id) => pos[id]).join(','));
    t.lat(`${label} latency`, lat);
    return { lat, first };
  };
  const r1 = verdict(B, idsAB, mB, 'A->B');
  const r2 = verdict(A, idsBA, mA, 'B->A');
  const worst = Math.max(...r1.lat.concat(r2.lat));
  t.metric('worst delivery latency (s)', Math.round(worst / 100) / 10);
  const lastSend = tSent - t0;
  t.metric('all sent after (s)', Math.round(lastSend / 100) / 10);
  // time from blackout end to the first message that was delivered after it
  const bEnd = t0 + 8000 + blackoutMs;
  const after = Object.values(r1.first).map((e) => e.t).filter((x) => x >= bEnd).sort((a, b) => a - b);
  if (after.length) t.metric('first delivery after blackout ended (s)', Math.round((after[0] - bEnd) / 100) / 10);
  const lastBack = Math.max(...Object.values(r1.first).map((e) => e.t), ...Object.values(r2.first).map((e) => e.t));
  t.metric('everything delivered (s after blackout end)', Math.round((lastBack - bEnd) / 100) / 10);
  for (const p of [A, B]) {
    t.metric(`${p.name} disconnect/connect cycles`, `${p.all('disconnect').length}/${p.registerCount}`);
    t.metric(`${p.name} unsent (outbox + RtSocket retry queue)`, p.outbox.length + p.internals.failed);
    t.ok(p.outbox.length === 0 && p.internals.failed === 0, `${p.name}: nothing left unsent at the end`, `outbox=${p.outbox.length} failed=${p.internals.failed}`);
  }
  const seen = await until(
    async () => (await rowsFor(env.db, [A.id, B.id])).length === 0,
    60000,
    'DB drained after the burst'
  ).catch(() => null);
  const rows = await rowsFor(env.db, [A.id, B.id]);
  t.ok(rows.length === 0, "every message was confirmed seen and its row deleted (DB empty)", JSON.stringify(rows.map((r) => r.id)));
  t.metric('proxy requests by outcome', JSON.stringify(proxy.summary()).replace(/"/g, ''));
}

// ------------------------------------------------------------------------------------------------------------------------------
async function idle(t, env, { seconds = 60 }) {
  const { A, B } = await mkPair(env);
  await sleep(1500);
  const mA = A.mark();
  const mB = B.mark();
  const proxy = env.proxy;
  const dbx = async () => (await env.db.query("SELECT xact_commit + xact_rollback AS x FROM pg_stat_database WHERE datname = 'ebtest'")).rows[0].x;
  const x0 = Number(await dbx());
  const tStart = Date.now();
  proxy.log = [];
  // sample connection state every second
  const samples = [];
  const iv = setInterval(() => samples.push([A.internals.connected && A.internals.registered, B.internals.connected && B.internals.registered]), 1000);
  await sleep(seconds * 1000);
  clearInterval(iv);
  const elapsed = (Date.now() - tStart) / 1000;
  const x1 = Number(await dbx());
  const req = proxy.log.filter((l) => l.t >= tStart);
  const by = {};
  for (const l of req) by[l.event] = (by[l.event] || 0) + 1;
  const perMin = (n) => Math.round((n / elapsed) * 600) / 10;
  t.metric('window (s)', Math.round(elapsed));
  t.metric('requests/min total (2 phones)', perMin(req.length));
  t.metric('requests/min per phone', perMin(req.length / 2));
  t.metric('request mix', JSON.stringify(by).replace(/"/g, ''));
  const long = req.filter((l) => l.event === 'heartbeat' && l.outcome === 'ok');
  if (long.length) t.metric('long-poll duration avg (s)', Math.round((long.reduce((a, l) => a + l.ms, 0) / long.length / 1000) * 10) / 10);
  t.metric('DB transactions/min (whole backend, 2 idle phones)', Math.round(((x1 - x0) / elapsed) * 60));
  t.metric('DB transactions/s per idle phone', Math.round(((x1 - x0) / elapsed / 2) * 10) / 10);
  t.ok(samples.length >= seconds - 3 && samples.every(([a, b]) => a && b), "both sockets stayed 'connected' + registered for the whole window", `bad samples: ${samples.filter(([a, b]) => !(a && b)).length}/${samples.length}`);
  t.eq(A.all('disconnect', { since: mA }).length + B.all('disconnect', { since: mB }).length, 0, 'no disconnect event during idle');
  t.eq(A.all('partner-status', { since: mA }).length + B.all('partner-status', { since: mB }).length, 0, 'no partner-status flapping during idle');
  t.eq(A.internals.partnerOnline, true, 'A still believes the partner is online');
  t.eq(B.internals.partnerOnline, true, 'B still believes the partner is online');
  const pres = await env.db.query("SELECT id, (online_at > now() - interval '45 seconds' AND NOT offline) AS online, extract(epoch from now() - online_at) AS age FROM users WHERE id = ANY($1)", [[A.id, B.id]]);
  t.ok(pres.rows.length === 2 && pres.rows.every((r) => r.online), 'presence (DB) is online for both after the idle window', JSON.stringify(pres.rows));
  t.metric('max online_at age at the end (s)', Math.round(Math.max(...pres.rows.map((r) => Number(r.age))) * 10) / 10);
  // a message sent after the quiet period is still delivered at normal speed
  const id = 'idle-' + rnd(5, 'abcdefghjk');
  const t0 = nowMs();
  A.send('chat-message', { message: { id, text: 'after idle', timestamp: Date.now() } });
  const e = await B.waitFor('chat-message', { pred: (d) => d.id === id, timeout: 15000 }).catch(() => null);
  t.ok(e, 'message after the idle period is delivered');
  if (e) t.metric('first message after idle (ms)', Math.round(e.t - t0));
}

// ------------------------------------------------------------------------------------------------------------------------------
// Waking up: the phone loses its network for a while, the OS tells the app (NetInfo) when it is back -> catch up at once.
async function netinfoWake(t, env) {
  const { A, B } = await mkPair(env);
  const proxy = env.proxy;
  await sleep(500);
  const mB = B.mark();
  proxy.blackout(9000, 'fail');
  A.mod.NetInfo.__emit({ isConnected: false });
  B.mod.NetInfo.__emit({ isConnected: false });
  const id = 'wake-' + rnd(5, 'abcdefghjk');
  await sleep(500);
  A.send('chat-message', { message: { id, text: 'sent while B has no network', timestamp: Date.now() } });
  await sleep(9200);
  const back = nowMs();
  A.mod.NetInfo.__emit({ isConnected: true }); // network back: the app must catch up immediately, not wait for its next timer
  B.mod.NetInfo.__emit({ isConnected: true });
  const e = await B.waitFor('chat-message', { since: mB, pred: (d) => d.id === id, timeout: 30000 }).catch(() => null);
  t.ok(e, 'message sent during the outage reaches B');
  if (e) t.metric('network back (NetInfo) -> message delivered (ms)', Math.round(e.t - back));
  t.ok(e && e.t - back <= 3000, 'after NetInfo reports the network is back, the message that was waiting is delivered within 3 s (kick() = catch up at once)', e ? `took ${Math.round(e.t - back)} ms` : 'never');
  t.metric('B disconnect events during outage', B.all('disconnect', { since: mB }).length);
  t.metric('A unsent at the end', A.outbox.length + A.internals.failed);
}

module.exports = {
  PROFILES,
  SCALE,
  scenarios: [
    ...Object.keys(PROFILES).flatMap((p) => [
      { name: `messages@${p}`, profile: p, fn: (t, env) => messagesBody(t, env), group: 'net' },
      { name: `calls@${p}`, profile: p, fn: (t, env) => callsBody(t, env, { attempts: p === 'bad' ? 3 : 3 }), group: 'net' },
    ]),
    { name: 'blackout 15 s mid-burst (fail fast, app outbox)', profile: 'wifi', fn: (t, e) => blackoutBurst(t, e, { mode: 'fail', phoneMode: 'hook' }), group: 'net', slow: true },
    { name: 'blackout 15 s mid-burst (hanging requests, app outbox)', profile: 'wifi', fn: (t, e) => blackoutBurst(t, e, { mode: 'hang', phoneMode: 'hook' }), group: 'net', slow: true },
    { name: 'blackout 15 s mid-burst (fail fast, RtSocket only: no app outbox)', profile: 'wifi', fn: (t, e) => blackoutBurst(t, e, { mode: 'fail', phoneMode: 'raw' }), group: 'net', slow: true },
    { name: 'NetInfo wake-up after outage', profile: 'wifi', fn: netinfoWake, group: 'net' },
    { name: 'long-poll idle 60 s (rate, connection, presence)', profile: 'proxy-clean', fn: (t, e) => idle(t, e, { seconds: 60 }), group: 'net', slow: true },
  ],
};
