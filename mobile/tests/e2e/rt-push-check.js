'use strict';
// Server side of the phone alerts, end to end WITHOUT a phone: the REAL server/db.js + server/rt.js + server/push.js on a throwaway local
// PostgreSQL; only Google (OAuth + FCM) is faked. Nothing touches the real database (.env is never read).
//
//   cd mobile/tests/e2e && node rt-push-check.js        exit code 0 = everything passed
const path = require('path');
const crypto = require('crypto');
const { startLocalPg } = require('./lib/pg-local');

const SERVER = path.resolve(__dirname, '..', '..', '..', 'server');

let failed = 0;
let total = 0;
const ok = (cond, label, extra) => {
  total++;
  if (!cond) failed++;
  console.log(`${cond ? '  ok  ' : '  FAIL'}  ${label}${!cond && extra !== undefined ? '   -> ' + JSON.stringify(extra) : ''}`);
};
const eq = (a, b, label) => ok(JSON.stringify(a) === JSON.stringify(b), label, { got: a, want: b });

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const account = { client_email: 'svc@demo.iam.gserviceaccount.com', private_key: privateKey, project_id: 'demo-project' };

const tok = (n) => `fake${n}:APA91b${crypto.randomBytes(24).toString('hex')}`;
const secretOf = () => crypto.randomBytes(20).toString('hex');
const idOf = () => 'P2P-' + Array.from(crypto.randomBytes(6), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

async function main() {
  const pg = await startLocalPg({ log: () => {} });
  try {
    process.env.DATABASE_URL = pg.url;
    delete process.env.DATABASE_SSL;
    const { createDb } = require(path.join(SERVER, 'db'));
    const { createPush, HEADLINES } = require(path.join(SERVER, 'push'));
    const { createRt } = require(path.join(SERVER, 'rt'));
    const db = createDb();
    await db.init?.();

    // fake Google: remembers every FCM message; `fcmStatus` decides what FCM answers
    const sent = [];
    let fcmStatus = 200;
    const fetchFn = async (url, init) => {
      const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
      if (String(url).includes('oauth2')) return reply(200, { access_token: 'ya29.fake', expires_in: 3600 });
      sent.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return fcmStatus === 200 ? reply(200, { name: 'x' }) : reply(fcmStatus, { error: { status: fcmStatus === 404 ? 'NOT_FOUND' : 'INTERNAL', message: 'x' } });
    };
    const push = createPush({
      db,
      env: { FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) },
      fetchFn,
      tokenUrl: 'https://oauth2.example/token',
      sendUrl: (p) => `https://fcm.example/v1/projects/${p}/messages:send`,
    });
    const publisher = { enabled: false, publish: async () => {} }; // like production without Pusher: events for the partner go through the queue
    const rt = createRt({ db, publisher, push });

    const A = { id: idOf(), secret: secretOf(), session: 'sa' };
    const B = { id: idOf(), secret: secretOf(), session: 'sb' };
    const call = (u, event, payload) => rt.handle({ userId: u.id, secret: u.secret, sessionId: u.session, event, payload });
    const away = (u) => pg.query("UPDATE users SET online_at = now() - interval '5 minutes' WHERE id = $1", [u.id]);
    const rows = async (u) => (await pg.query("SELECT endpoint FROM push_subscriptions WHERE user_id = $1 AND endpoint LIKE 'fcm:%' ORDER BY endpoint", [u.id])).rows.map((r) => r.endpoint);
    const msg = (text) => ({ message: { id: 'm-' + crypto.randomBytes(5).toString('hex'), text, timestamp: Date.now() } });

    console.log('\nregistration');
    await call(A, 'register-user', {});
    await call(B, 'register-user', {});
    await call(A, 'pair-with-partner', { targetPartnerId: B.id });
    ok(push.enabled, 'push is enabled (service account present)');
    const t1 = tok(1);
    eq((await call(B, 'register-push', { token: t1 })).ack, { ok: true }, "register-push is acknowledged { ok: true }");
    eq(await rows(B), ['fcm:' + t1], 'the token is stored as fcm:<token> for B');
    for (const bad of [undefined, '', 'short', 'x'.repeat(5000), 'has space in it 1234567890', 12345, { a: 1 }]) {
      const r = await call(B, 'register-push', { token: bad });
      eq(r.ack, { ok: false }, `bad token ${JSON.stringify(bad)?.slice(0, 24)} is refused`);
    }
    eq(await rows(B), ['fcm:' + t1], 'refused tokens left no row');
    const unauth = await rt.handle({ userId: B.id, secret: secretOf(), sessionId: 'x', event: 'register-push', payload: { token: tok(9) } });
    ok(unauth.events.some((e) => e[0] === 'register-error'), 'register-push with a wrong secret is rejected');
    eq(await rows(B), ['fcm:' + t1], 'the wrong-secret request stored nothing');
    const t2 = tok(2);
    await call(B, 'register-push', { token: t2 });
    eq(await rows(B), ['fcm:' + t2], 'a new token REPLACES the old one (one device per account)');
    await call(A, 'register-push', { token: tok(3) });
    eq((await rows(B)).length, 1, "A's registration does not touch B's token");

    console.log('\nmessages: only an away phone is woken');
    await call(B, 'heartbeat', {}); // B's app is open and polling
    await call(A, 'chat-message', msg('hello'));
    eq(sent.length, 0, 'partner polling -> NO push');
    await away(B);
    await call(A, 'chat-message', msg('a message that must never leave the server'));
    eq(sent.length, 1, 'partner away -> exactly one push');
    const m = sent[0];
    ok(m && m.url.includes('/projects/demo-project/'), 'sent to the project of the service account', m && m.url);
    ok(m && m.auth === 'Bearer ya29.fake', 'with the OAuth token');
    const body = m && m.body.message;
    eq(body && body.token, t2, "addressed to B's CURRENT token");
    ok(body && HEADLINES.some(([t, b]) => t === body.notification.title && b === body.notification.body), 'text is a harmless news-style headline from the pool', body && body.notification);
    eq(body && body.android && body.android.notification && body.android.notification.channel_id, 'news', 'channel "news"');
    eq(body && body.android.notification.visibility, 'PUBLIC', 'shown openly on the lock screen (hidden content would look suspicious)');
    eq(body && body.android && body.android.priority, 'HIGH', 'high priority (wakes a dozing phone)');
    const flat = JSON.stringify(m);
    ok(!flat.includes('must never leave') && !flat.includes(A.id) && !flat.includes(B.id), 'no message text and no user ids anywhere in the push');
    ok(!flat.includes('hello'), 'no earlier message text either');

    console.log('\napp out of sight but still polling (push-away)');
    sent.length = 0;
    await call(B, 'heartbeat', {});
    await call(B, 'register-push', { token: t2 }); // (same token again: no change)
    eq((await call(B, 'push-away', { away: true })).ack, { ok: true }, 'push-away is acknowledged');
    await call(B, 'heartbeat', {}); // the backgrounded app keeps polling...
    await call(A, 'chat-message', msg('B is in another app'));
    eq(sent.length, 1, '...but it said it is out of sight -> push right away (no 15 s wait)');
    sent.length = 0;
    await call(B, 'push-away', { away: false });
    await call(B, 'heartbeat', {});
    await call(A, 'chat-message', msg('B is back in front'));
    eq(sent.length, 0, 'back in front and polling -> no push');
    await call(B, 'push-away', { away: true });
    const t4 = tok(5);
    await call(B, 'register-push', { token: t4 });
    await call(B, 'heartbeat', {});
    await call(A, 'chat-message', msg('after a token change'));
    eq(sent.length, 0, 'a new token row starts "in front" (the app re-sends its state right after registering)');
    const C = { id: idOf(), secret: secretOf(), session: 'sc' };
    await call(C, 'register-user', {});
    const rc = await call(C, 'push-away', { away: true });
    ok(!rc.error && rc.ack && rc.ack.ok, 'push-away for an account without a token row is harmless');
    await call(B, 'push-away', { away: false });
    await call(B, 'heartbeat', {});

    console.log('\ncalls: shorter grace, own channel');
    sent.length = 0;
    await call(B, 'heartbeat', {});
    await call(A, 'start-call', { video: true });
    eq(sent.length, 0, 'callee polling -> no push');
    await call(A, 'end-call', {});
    await pg.query("UPDATE users SET online_at = now() - interval '6 seconds' WHERE id = $1", [B.id]);
    await call(A, 'start-call', { video: false });
    eq(sent.length, 1, 'callee silent for 6 s -> push (calls use a 4 s grace, messages 15 s)');
    eq(sent[0] && sent[0].body.message.android.notification.channel_id, 'briefing', 'channel "briefing"');
    const cn = sent[0] && sent[0].body.message.notification;
    ok(cn && HEADLINES.some(([t, b]) => t === cn.title && b === cn.body), 'a call alert is also just a news-style headline (nothing says "call")', cn);
    await call(A, 'end-call', {});

    console.log('\nmessage grace: a phone silent for only 6 s is not woken for a message');
    sent.length = 0;
    await pg.query("UPDATE users SET online_at = now() - interval '6 seconds' WHERE id = $1", [B.id]);
    await call(A, 'chat-message', msg('quick one'));
    eq(sent.length, 0, 'silent 6 s (< 15 s) -> no message push');

    console.log('\nclean-up of dead tokens / outages');
    fcmStatus = 404;
    await away(B);
    await call(A, 'chat-message', msg('to a dead token'));
    eq(await rows(B), [], 'FCM says NOT_FOUND -> the token is deleted');
    const t3 = tok(4);
    await call(B, 'register-push', { token: t3 });
    fcmStatus = 500;
    await away(B);
    const r = await call(A, 'chat-message', msg('during an FCM outage'));
    ok(!r.error, 'an FCM outage does not fail the sender\'s request');
    eq(await rows(B), ['fcm:' + t3], 'an FCM outage keeps the token');
    fcmStatus = 200;
    const q = await pg.query('SELECT count(*)::int n FROM pending_messages WHERE to_id = $1', [B.id]);
    ok(q.rows[0].n >= 1, 'the message itself is still queued for B', q.rows[0]);

    console.log('\nno service account = nothing happens');
    const off = createPush({ db, env: {}, fetchFn });
    const rt2 = createRt({ db, publisher, push: off });
    sent.length = 0;
    await away(B);
    await rt2.handle({ userId: A.id, secret: A.secret, sessionId: A.session, event: 'chat-message', payload: msg('no firebase') });
    eq(sent.length, 0, 'push disabled -> no request to Google');
  } finally {
    await pg.stop().catch(() => {});
  }
  console.log(`\n${total - failed}/${total} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('rt-push-check crashed:', e);
  process.exit(2);
});
