'use strict';
// Phone alerts (Firebase) as the APP sees them: channels, token registration, rotation, dismissing, and "no Firebase" never breaks the chat.
// (The server half - who gets woken, what the push says - is mobile/tests/e2e/rt-push-check.js and server/push.test.js.)
const { boot, sendText, sleep } = require('../lib/flows');

// the fcm: rows the server holds for a user
const fcmRows = async (X, id) => (await X.db.query("SELECT endpoint FROM push_subscriptions WHERE user_id = $1 AND endpoint LIKE 'fcm:%' ORDER BY endpoint", [id])).rows.map((r) => r.endpoint);
// wait until the server holds exactly `want` (array) for this user
async function waitRows(X, id, want, ms = 12000) {
  const t0 = Date.now();
  let got = [];
  while (Date.now() - t0 < ms) {
    got = await fcmRows(X, id);
    if (JSON.stringify(got) === JSON.stringify(want)) return got;
    await sleep(250);
  }
  return got;
}
const pushRec = (ph) => ph.rec({ kinds: ['push'] });

const scenarios = [
  {
    name: 'alerts: channels exist before the token is asked for; the token reaches the server as fcm:<token>',
    async fn(t, X) {
      const A = await boot(X, 'A');
      const rec = await pushRec(A);
      const channels = rec.filter((r) => r.k === 'push.channel').map((r) => r.a);
      const ids = channels.map((c) => c.id);
      t.eq(ids.sort(), ['briefing', 'news'], 'two channels: news (messages) and briefing (calls)');
      const news = channels.find((c) => c.id === 'news') || {};
      const brief = channels.find((c) => c.id === 'briefing') || {};
      t.eq([news.name, brief.name], ['Top stories', 'Daily briefing'], 'names read like a news app (what Android settings show)');
      t.eq([news.importance, brief.importance], [6, 6], 'both HIGH: a normal notification sound, no ringtone importance (MAX)');
      t.eq([news.lockscreenVisibility, brief.lockscreenVisibility], [1, 1], 'both PUBLIC on the lock screen (an innocent headline; "content hidden" would look suspicious)');
      t.ok(Array.isArray(brief.vibrationPattern) && brief.vibrationPattern.length === 2 && brief.vibrationPattern[1] <= 300, 'the call channel adds only ONE short vibration, no ringing pattern');
      t.ok(!news.sound && !brief.sound || (news.sound !== 'ringtone' && brief.sound !== 'ringtone'), 'no custom ringtone on either channel');
      const deleted = rec.filter((r) => r.k === 'push.channel.delete').map((r) => r.a).sort();
      t.eq(deleted, ['alerts', 'updates'], 'the channels of the first test build are removed from Android settings');
      const ask = rec.find((r) => r.k === 'push.token.request');
      t.ok(ask && ask.a.channels.includes('news') && ask.a.channels.includes('briefing'), 'both channels existed when Firebase was asked for the token', ask && ask.a);
      const handler = rec.find((r) => r.k === 'push.handler');
      t.eq(handler && handler.a, { shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false, shouldSetBadge: false }, 'a push that arrives while the app is open shows nothing (the chat shows it itself)');
      const tokenRec = rec.find((r) => r.k === 'push.token');
      t.ok(tokenRec && typeof tokenRec.a === 'string', 'the app got a token from Firebase');
      const rows = await waitRows(X, A.myId, ['fcm:' + tokenRec.a]);
      t.eq(rows, ['fcm:' + tokenRec.a], 'server stored fcm:<token> for this phone');
      t.ok((await A.state()).socket.registered, 'the chat itself is signed in as usual');
    },
  },

  {
    name: 'alerts: restart = new token replaces the old one; Firebase rotating the token is picked up; one device per account',
    async fn(t, X) {
      const A = await boot(X, 'A', {});
      const tok1 = (await pushRec(A)).find((r) => r.k === 'push.token').a;
      t.eq(await waitRows(X, A.myId, ['fcm:' + tok1]), ['fcm:' + tok1], 'first launch: token stored');

      await A.restart(); // same identity, new process = new fake Firebase token
      await A.wait('s.isReady && s.socket.registered', 20000, 'sign-in after restart');
      const tok2 = (await pushRec(A)).find((r) => r.k === 'push.token').a;
      t.ok(tok2 !== tok1, 'the restarted phone got a different token');
      t.eq(await waitRows(X, A.myId, ['fcm:' + tok2]), ['fcm:' + tok2], 'restart: the old token is gone, the new one is the only row');

      const tok3 = 'rotated:APA91b' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      await A.push({ token: tok3 }); // Firebase rotates the token while the app runs
      t.eq(await waitRows(X, A.myId, ['fcm:' + tok3]), ['fcm:' + tok3], 'rotated token: replaced on the server without a restart');

      const rows = await fcmRows(X, A.myId);
      t.eq(rows.length, 1, 'still ONE row for this account');
      t.ok((await A.state()).socket.registered, 'chat still signed in');
    },
  },

  {
    name: 'alerts: the notification shade is cleared when the app is opened / comes to the front',
    async fn(t, X) {
      const A = await boot(X, 'A');
      const count = async () => (await pushRec(A)).filter((r) => r.k === 'push.dismiss').length;
      const n0 = await count(); // opening the app already clears stale ones
      t.ok(n0 >= 1, 'app opened (active): stale notifications dismissed', n0);
      await A.appState('background');
      await sleep(300);
      t.eq(await count(), n0, 'going to the background dismisses nothing');
      await A.appState('active');
      await sleep(300);
      t.eq(await count(), n0 + 1, 'coming back to the front dismisses them again');
    },
  },

  {
    name: 'alerts: leaving the app / coming back is told to the server (it keeps polling in the background, so it must say so)',
    async fn(t, X) {
      const A = await boot(X, 'A');
      const away = async () => {
        const r = (await X.db.query("SELECT keys->>'away' AS away FROM push_subscriptions WHERE user_id = $1 AND endpoint LIKE 'fcm:%'", [A.myId])).rows;
        return r.length === 1 ? r[0].away : `(${r.length} rows)`;
      };
      const waitAway = async (want) => {
        const t0 = Date.now();
        let got;
        while (Date.now() - t0 < 8000) {
          got = await away();
          if (got === want) return got;
          await sleep(200);
        }
        return got;
      };
      t.eq(await waitAway('false'), 'false', 'after registering the token the server knows the app is in front');
      await A.appState('background');
      t.eq(await waitAway('true'), 'true', 'app to the background -> server flag away = true');
      await A.appState('active');
      t.eq(await waitAway('false'), 'false', 'app back in front -> away = false');
      await A.appState('background');
      await waitAway('true');
      const tok = 'bgrot:APA91b' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      await A.push({ token: tok }); // Firebase rotates the token while the app is out of sight
      t.eq(await waitRows(X, A.myId, ['fcm:' + tok]), ['fcm:' + tok], 'token rotated in the background: registered');
      t.eq(await waitAway('true'), 'true', 'the new token row also knows the app is out of sight');
    },
  },

  {
    name: 'alerts: no Firebase on the phone (no Play services / no config) -> no crash, no row, chat works',
    async fn(t, X) {
      const A = await X.phone('A', { env: { E2E_PUSH_FAIL: '1' } });
      const B = await boot(X, 'B');
      await A.wait('s.isReady && s.myId && s.socket.registered', 20000, 'sign-in without Firebase');
      await A.call('pairWithPartner', B.myId);
      await Promise.all([A.wait(`s.partnerId === '${B.myId}'`, 15000, 'A paired'), B.wait(`s.partnerId === '${A.myId}'`, 15000, 'B paired')]);
      await Promise.all([A.call('setChatActive', true, true), B.call('setChatActive', true, true)]);
      const rec = await pushRec(A);
      t.ok(rec.some((r) => r.k === 'push.token.request'), 'the app did ask Firebase');
      t.ok(!rec.some((r) => r.k === 'push.token'), 'Firebase gave nothing (failure injected)');
      await sleep(800);
      t.eq(await fcmRows(X, A.myId), [], 'no token row for the phone without Firebase');
      const errs = await A.errors();
      t.eq(errs.length, 0, 'the failure was swallowed (no unhandled error in the app)', errs);
      const r = await sendText(A, B, 'still works without Firebase');
      t.ok(r.theirs && r.theirs.text === 'still works without Firebase', 'chat works: B received the message');
      // and Firebase coming back later (token listener) fixes it
      const tok = 'late:APA91b' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
      await A.push({ fail: false, token: tok });
      t.eq(await waitRows(X, A.myId, ['fcm:' + tok]), ['fcm:' + tok], 'when Firebase delivers a token later, it is registered');
    },
  },
];

module.exports = { scenarios };
