// Unit tests for the phone-alert sender (server/push.js). No network: Google's token + FCM endpoints are faked.
// Run: npm run test:push
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createPush, HEADLINES } = require('./push');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const account = { client_email: 'svc@demo.iam.gserviceaccount.com', private_key: privateKey, project_id: 'demo-project' };
const TOKEN = 'dGVzdC10b2tlbjEyMzQ1Njc4OTA:APA91bTestTokenTestTokenTestToken';

function fakeDb({ away = true, tokens = [TOKEN] } = {}) {
  const calls = { deleted: [], isAway: [] };
  return {
    calls,
    async isAway(userId, graceS) {
      calls.isAway.push([userId, graceS]);
      return away;
    },
    async getPushTokens() {
      return tokens;
    },
    async deletePushToken(t) {
      calls.deleted.push(t);
    },
  };
}

// A fake Google: records requests; fcm(status, body) decides the answer of a message send.
function fakeGoogle(fcm = () => ({ status: 200, body: { name: 'projects/demo-project/messages/1' } })) {
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push({ url: String(url), init });
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (String(url).includes('oauth2')) return reply(200, { access_token: 'ya29.fake', expires_in: 3600 });
    const r = fcm(requests.length);
    return reply(r.status, r.body);
  };
  return { requests, fetchFn };
}

const make = (db, google, env = { FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) }) =>
  createPush({ db, env, fetchFn: google.fetchFn, tokenUrl: 'https://oauth2.example/token', sendUrl: (p) => `https://fcm.example/v1/projects/${p}/messages:send` });

test('without FIREBASE_SERVICE_ACCOUNT everything is a quiet no-op', async () => {
  const google = fakeGoogle();
  const p = createPush({ db: fakeDb(), env: {}, fetchFn: google.fetchFn });
  assert.equal(p.enabled, false);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'disabled');
  assert.equal(google.requests.length, 0);
});

test('a partner who is polling gets no alert', async () => {
  const google = fakeGoogle();
  const p = make(fakeDb({ away: false }), google);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'online');
  assert.equal(google.requests.length, 0);
});

test('an away partner: signed token request, then a generic, high-priority FCM message', async () => {
  const google = fakeGoogle();
  const db = fakeDb();
  const p = make(db, google);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'sent');

  const [tokenReq, sendReq] = google.requests;
  // the JWT is a valid RS256 signature of the service account
  const assertion = new URLSearchParams(tokenReq.init.body).get('assertion');
  const [h, c, s] = assertion.split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url')), 'JWT signature verifies');
  const claim = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claim.iss, account.client_email);
  assert.match(claim.scope, /firebase\.messaging/);

  assert.equal(sendReq.url, 'https://fcm.example/v1/projects/demo-project/messages:send');
  assert.equal(sendReq.init.headers.Authorization, 'Bearer ya29.fake');
  const m = JSON.parse(sendReq.init.body).message;
  assert.equal(m.token, TOKEN);
  // looks like a browser news / tips alert: one of the harmless headlines, shown openly (a hidden notification would look suspicious)
  assert.ok(HEADLINES.some(([title, body]) => title === m.notification.title && body === m.notification.body), 'a headline from the pool', JSON.stringify(m.notification));
  assert.equal(m.android.priority, 'HIGH');
  assert.equal(m.android.notification.channel_id, 'news');
  assert.equal(m.android.notification.visibility, 'PUBLIC');
  // nothing about the chat may ever be in the payload
  assert.doesNotMatch(JSON.stringify(m), /P2P-|text|name|caller|e-browser|chat|secret/i);
  assert.deepEqual(db.calls.isAway[0], ['P2P-AAAAAA', 15]);
});

test('the headline pool is harmless: never mentions chat, calls, messages or the app, and picks follow the random source', async () => {
  assert.ok(HEADLINES.length >= 10);
  assert.equal(new Set(HEADLINES.map((h) => h.join('|'))).size, HEADLINES.length, 'no duplicates');
  for (const [title, body] of HEADLINES) {
    assert.ok(title && body, 'both parts filled');
    assert.doesNotMatch(`${title} ${body}`, /chat|call|message|secret|e-browser|p2p|partner|private|hidden/i, `${title}: ${body}`);
  }
  for (const [r, want] of [[0, HEADLINES[0]], [0.9999, HEADLINES[HEADLINES.length - 1]]]) {
    const google = fakeGoogle();
    const p = createPush({ db: fakeDb(), env: { FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) }, fetchFn: google.fetchFn, tokenUrl: 'https://oauth2.example/token', sendUrl: (x) => `https://fcm.example/v1/projects/${x}/messages:send`, rand: () => r });
    await p.notify('P2P-AAAAAA', 'message');
    assert.deepEqual(JSON.parse(google.requests[1].init.body).message.notification, { title: want[0], body: want[1] });
  }
});

test('a call uses its own channel, expires fast and is sent even a few seconds after the last beat', async () => {
  const google = fakeGoogle();
  const db = fakeDb();
  const p = make(db, google);
  assert.equal(await p.notify('P2P-AAAAAA', 'call'), 'sent');
  const m = JSON.parse(google.requests[1].init.body).message;
  assert.equal(m.android.notification.channel_id, 'briefing');
  assert.equal(m.android.ttl, '45s');
  assert.deepEqual(db.calls.isAway[0], ['P2P-AAAAAA', 4]);
});

test('the Google access token is reused for the next alert', async () => {
  const google = fakeGoogle();
  const p = make(fakeDb(), google);
  await p.notify('P2P-AAAAAA', 'message');
  await p.notify('P2P-AAAAAA', 'message');
  assert.equal(google.requests.filter((r) => r.url.includes('oauth2')).length, 1);
  assert.equal(google.requests.filter((r) => r.url.includes('messages:send')).length, 2);
});

test('an uninstalled app (UNREGISTERED / 404) loses its token', async () => {
  const google = fakeGoogle(() => ({ status: 404, body: { error: { status: 'NOT_FOUND' } } }));
  const db = fakeDb();
  const p = make(db, google);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'gone');
  assert.deepEqual(db.calls.deleted, [TOKEN]);
});

test('a Google outage never throws into the chat request', async () => {
  const google = fakeGoogle(() => ({ status: 503, body: { error: { status: 'UNAVAILABLE' } } }));
  const db = fakeDb();
  const p = make(db, google);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'error');
  assert.deepEqual(db.calls.deleted, []); // a temporary failure must not delete the token
  const broken = createPush({ db, env: { FIREBASE_SERVICE_ACCOUNT: JSON.stringify(account) }, fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(await broken.notify('P2P-AAAAAA', 'call'), 'error');
});

test('no registered phone -> nothing sent; unknown kind -> ignored', async () => {
  const google = fakeGoogle();
  const p = make(fakeDb({ tokens: [] }), google);
  assert.equal(await p.notify('P2P-AAAAAA', 'message'), 'no-token');
  assert.equal(await p.notify('P2P-AAAAAA', 'nonsense'), 'disabled');
  assert.equal(google.requests.length, 0);
});

test('the key may be given as base64 and with escaped newlines', async () => {
  const google = fakeGoogle();
  const b64 = Buffer.from(JSON.stringify(account)).toString('base64');
  assert.equal(await make(fakeDb(), google, { FIREBASE_SERVICE_ACCOUNT: b64 }).notify('P2P-AAAAAA', 'message'), 'sent');
  const escaped = JSON.stringify({ ...account, private_key: privateKey.replace(/\n/g, '\\n') });
  assert.equal(await make(fakeDb(), fakeGoogle(), { FIREBASE_SERVICE_ACCOUNT: escaped }).notify('P2P-AAAAAA', 'message'), 'sent');
});
