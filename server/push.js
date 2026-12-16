// Phone alerts through Firebase Cloud Messaging (FCM, free). Used when the partner's app is closed or asleep and cannot hear the
// long poll: a new message or an incoming call then wakes the phone with a notification.
//
// The notification text is deliberately boring and never contains a name or a message ("E-Browser: 1 update"): this is a
// secret chat disguised as a browser and the lock screen is visible to everybody.
//
// Setup: Vercel environment variable FIREBASE_SERVICE_ACCOUNT = the whole JSON of a Firebase service-account key
// (Firebase console -> Project settings -> Service accounts -> Generate new private key). Without it everything here is a no-op.
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const fcmUrl = (project) => `https://fcm.googleapis.com/v1/projects/${project}/messages:send`;

// What the phone shows. channel ids are created by the app at start (mobile/src/lib/push.ts).
const KINDS = {
  message: { channel: 'updates', tag: 'eb-updates', title: 'E-Browser', body: '1 update', ttl: '3600s' },
  call: { channel: 'alerts', tag: 'eb-alerts', title: 'E-Browser', body: 'Update waiting', ttl: '45s' },
};

// A heartbeat younger than this means the app is polling and gets the event within a second: no alert needed.
const AWAY_AFTER_S = { message: 15, call: 4 };

const b64url = (b) => Buffer.from(b).toString('base64url');

function readAccount(raw) {
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(text);
    if (j && j.client_email && j.private_key && j.project_id) return { email: j.client_email, key: String(j.private_key).replace(/\\n/g, '\n'), project: j.project_id };
  } catch {
    /* fall through */
  }
  return null;
}

// `fetchFn` / `urls` are injectable for tests.
function createPush({ db, env = process.env, fetchFn = (...a) => fetch(...a), tokenUrl = TOKEN_URL, sendUrl = fcmUrl } = {}) {
  const account = readAccount(env.FIREBASE_SERVICE_ACCOUNT || '');
  const enabled = Boolean(account);
  if (!enabled) console.warn('> Phone alerts disabled: set FIREBASE_SERVICE_ACCOUNT (Firebase service-account JSON).');

  let cached = null; // { value, exp }
  async function accessToken() {
    if (cached && Date.now() < cached.exp - 60_000) return cached.value;
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({ iss: account.email, scope: SCOPE, aud: tokenUrl, iat: now, exp: now + 3300 }));
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claim}`), account.key);
    const jwt = `${head}.${claim}.${b64url(sig)}`;
    const r = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${jwt}`,
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`Google token request failed (HTTP ${r.status})`);
    const j = await r.json();
    cached = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3300) * 1000 };
    return cached.value;
  }

  async function sendTo(token, kind, bearer) {
    const k = KINDS[kind];
    const r = await fetchFn(sendUrl(account.project), {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: k.title, body: k.body },
          data: { k: kind },
          android: {
            priority: 'HIGH',
            ttl: k.ttl,
            notification: { channel_id: k.channel, tag: k.tag, visibility: 'PRIVATE', notification_priority: 'PRIORITY_HIGH' },
          },
        },
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (r.ok) return 'sent';
    let status = '';
    try {
      status = String(((await r.json()).error || {}).status || '');
    } catch {
      /* ignore */
    }
    // The app was uninstalled or the token is old: forget it.
    if (r.status === 404 || status === 'NOT_FOUND' || status === 'UNREGISTERED') return 'gone';
    throw new Error(`FCM refused (HTTP ${r.status} ${status})`);
  }

  return {
    enabled,
    // Alert the partner's phone that something is waiting. Never throws; a failed alert must not fail a chat request.
    async notify(userId, kind) {
      if (!enabled || !KINDS[kind]) return 'disabled';
      try {
        if (!(await db.isAway(userId, AWAY_AFTER_S[kind]))) return 'online';
        const tokens = await db.getPushTokens(userId);
        if (tokens.length === 0) return 'no-token';
        const bearer = await accessToken();
        let sent = 0;
        for (const t of tokens) {
          const res = await sendTo(t, kind, bearer);
          if (res === 'gone') await db.deletePushToken(t);
          else sent++;
        }
        return sent > 0 ? 'sent' : 'gone';
      } catch (e) {
        console.warn('> phone alert failed:', e && e.message);
        return 'error';
      }
    },
  };
}

module.exports = { createPush, KINDS };
