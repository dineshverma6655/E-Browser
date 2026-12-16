'use strict';
// First launch / identity / pairing through the real hook.
const crypto = require('crypto');
const { boot, mkPair, db, sleep } = require('../lib/flows');

const ID_RE = /^P2P-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

const scenarios = [
  {
    name: 'identity: first launch creates P2P-XXXXXX, stores it under the web keys, restart keeps it',
    async fn(t, X) {
      const A = await boot(X, 'A');
      const B = await boot(X, 'B');
      const s = await A.state();
      t.ok(ID_RE.test(s.myId), 'first launch: myId looks like P2P-XXXXXX (alphabet without I O 0 1)', s.myId);
      t.ok(s.myId !== B.myId, 'two fresh phones get different ids');
      t.eq(s.partnerId, null, 'fresh phone has no partner');
      t.eq(s.callState, 'idle', 'fresh phone: callState idle');
      const kv = A.kv();
      t.eq(kv.p2p_my_permanent_id, s.myId, "storage key 'p2p_my_permanent_id' == myId");
      t.ok(typeof kv.p2p_my_secret === 'string' && /^[a-z0-9]{40}$/.test(kv.p2p_my_secret), "storage key 'p2p_my_secret' is 40 chars [a-z0-9]", kv.p2p_my_secret);
      t.ok(!('p2p_my_partner_id' in kv), "no 'p2p_my_partner_id' before pairing");
      // the server learned the identity
      const u = await db.user(X, s.myId);
      t.ok(u, 'the server created the user row');
      t.eq(u && u.secret_hash, crypto.createHash('sha256').update(kv.p2p_my_secret).digest('hex'), 'server stores sha256(secret) of the phone secret');
      t.ok(s.socketConnected, 'socketConnected true after launch');

      // hard restart (app swiped away, same data dir)
      await A.restart();
      await A.wait('s.isReady && s.socket.registered', 20000, 'sign-in after restart');
      const s2 = await A.state();
      t.eq(s2.myId, s.myId, 'restart: same id');
      t.eq(A.kv().p2p_my_secret, kv.p2p_my_secret, 'restart: same secret');
      const rows = (await X.db.query('SELECT count(*)::int n FROM users WHERE id=$1', [s.myId])).rows[0].n;
      t.eq(rows, 1, 'restart: still ONE user row on the server (no new identity)');
      // graceful restart too
      await A.restart({ graceful: true });
      await A.wait('s.isReady && s.socket.registered', 20000, 'sign-in after graceful restart');
      t.eq((await A.state()).myId, s.myId, 'graceful restart: same id');
      // fresh data dir = new identity
      const A2 = await X.phone('A', { dir: 'A-fresh' });
      t.ok((await A2.state()).myId !== s.myId, 'new data dir = new identity');
    },
  },

  {
    name: 'pairing: wrong / malformed / own code give the exact error texts',
    async fn(t, X) {
      const A = await boot(X, 'A');
      const notice = async (expr, label) => {
        const r = await A.tryWait(expr, 8000);
        return r ? (await A.state()).notice : `(none) ${label}`;
      };
      await A.call('pairWithPartner', 'P2P-ZZZZZZ');
      t.eq(await notice("s.notice && s.notice.startsWith('No one')", 'unknown code'), 'No one has used that code yet. Check it with your partner (they need to open the app first).', 'unknown (well-formed) code');
      await A.call('pairWithPartner', 'abc');
      t.eq(await notice("s.notice === 'That code is not in the right format.'", 'format'), 'That code is not in the right format.', 'malformed code');
      await A.call('pairWithPartner', A.myId);
      t.eq(await notice("s.notice && s.notice.startsWith('You cannot')", 'own'), "You cannot pair with your own code. Enter your partner's code.", 'own code (client side text)');
      await A.call('pairWithPartner', `  ${A.myId.toLowerCase()} `);
      // wait for the previous notice text to change is not possible (same text): check via timeline that no pair request was sent for it
      t.eq((await A.state()).partnerId, null, 'own code (lower case, padded) does not pair');
      const before = (await A.state()).notice;
      await A.call('pairWithPartner', '   ');
      await sleep(400);
      t.eq((await A.state()).notice, before, 'blank code: nothing happens (no notice change)');
      t.eq((await A.state()).partnerId, null, 'still unpaired');
    },
  },

  {
    name: 'pairing: A enters B code, both paired and online; unpair clears both; then B enters A code',
    async fn(t, X) {
      const { A, B, pairMs, p2pMs } = await mkPair(X, { p2p: true });
      t.metric('pairing: A taps pair -> both phones show the partner (ms)', pairMs);
      t.metric('pairing: -> direct P2P data channel open on both (ms)', p2pMs);
      const sa = await A.state();
      const sb = await B.state();
      t.eq(sa.partnerId, B.myId, 'A partnerId == B id');
      t.eq(sb.partnerId, A.myId, 'B partnerId == A id');
      t.ok(sa.isPartnerOnline && sb.isPartnerOnline, 'both see the partner online');
      t.eq(A.kv().p2p_my_partner_id, B.myId, "A storage key 'p2p_my_partner_id'");
      t.eq(B.kv().p2p_my_partner_id, A.myId, "B storage key 'p2p_my_partner_id'");
      t.eq(sa.notice, null, 'no error notice after pairing');
      // restart A: pairing survives (storage + server)
      await A.restart();
      await A.wait(`s.partnerId === '${B.myId}' && s.socket.registered`, 20000, 'A paired after restart');
      t.ok(true, 'restart keeps the pairing');

      // unpair from B: both go back; A gets "Your partner has unpaired.", B (own action) no toast
      await B.call('sendMessage', 'before-unpair');
      await A.wait("h.byText('before-unpair')", 15000, 'message before unpair');
      await B.call('unpair');
      await Promise.all([A.wait('s.partnerId === null', 15000, 'A unpaired'), B.wait('s.partnerId === null', 15000, 'B unpaired')]);
      t.eq((await A.state()).notice, 'Your partner has unpaired.', 'unpaired partner sees "Your partner has unpaired."');
      t.eq((await B.state()).notice, null, 'the phone that pressed unpair shows no toast ("Unpaired." is swallowed)');
      t.ok(!('p2p_my_partner_id' in A.kv()) && !('p2p_my_partner_id' in B.kv()), 'partner key removed from storage on both');
      t.eq((await A.state()).messages.length, 0, 'unpair clears the chat on A');
      t.eq((await B.state()).messages.length, 0, 'unpair clears the chat on B');
      t.eq((await A.state()).isPartnerOnline, false, 'partner offline flag reset');
      t.eq((await db.activeCalls(X, A.myId)).length, 0, 'no active call rows');

      // the other direction: B enters A's code
      const t0 = Date.now();
      await B.call('pairWithPartner', A.myId);
      await Promise.all([A.wait(`s.partnerId === '${B.myId}'`, 15000), B.wait(`s.partnerId === '${A.myId}'`, 15000)]);
      t.metric('pairing (B enters A code): ms until both show it', Date.now() - t0);
      t.ok(true, 'pairing works in both directions');
    },
  },

  {
    name: 'pairing: a code that is already paired / a phone that is already paired is refused with the right text',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: false });
      const C = await boot(X, 'C');
      await C.call('pairWithPartner', A.myId);
      const r = await C.tryWait("s.notice === 'That code is already paired with someone else.'", 10000);
      t.ok(r, "C enters A's code while A is paired with B: 'That code is already paired with someone else.'", JSON.stringify((await C.state()).notice));
      await A.call('pairWithPartner', C.myId);
      const r2 = await A.tryWait("s.notice === 'You are already paired with someone. Unpair first.'", 10000);
      t.ok(r2, "A (paired) enters C's code: 'You are already paired with someone. Unpair first.'", JSON.stringify((await A.state()).notice));
      t.eq((await A.state()).partnerId, B.myId, 'A is still paired with B');
      t.eq((await C.state()).partnerId, null, 'C stays unpaired');
    },
  },
  {
    name: 'permissions: asked ONCE when the app is first opened (camera + microphone, Bluetooth on Android 12+, notifications on Android 13+) and never nagged again',
    async fn(t, X) {
      const CAM = 'android.permission.CAMERA';
      const MIC = 'android.permission.RECORD_AUDIO';
      const BT = 'android.permission.BLUETOOTH_CONNECT';
      const NOTIF = 'android.permission.POST_NOTIFICATIONS';
      const none = { [CAM]: false, [MIC]: false, [BT]: false, [NOTIF]: false };
      const asked = async (ph) => (await ph.rec({ kinds: ['perm.requestMultiple'] })).map((r) => [].concat(r.a).sort());

      // which permissions depend on the Android version
      for (const [api, want] of [[30, [CAM, MIC]], [31, [CAM, MIC, BT]], [33, [CAM, MIC, BT, NOTIF]], [34, [CAM, MIC, BT, NOTIF]]]) {
        const P = await boot(X, 'P' + api);
        await P.perms({ perms: none, grantOnRequest: true });
        t.eq(await P.startupPerms(api), 'asked', 'Android API ' + api + ': first start shows the prompts');
        t.eq(await asked(P), [want.slice().sort()], 'Android API ' + api + ': ONE request with exactly ' + want.length + ' permissions');
        t.ok(P.kv().perms_startup_asked_v1, 'Android API ' + api + ': remembered in storage');
      }

      // once per install: not again in the same run, nor after the app is killed and opened again
      const A = await boot(X, 'A');
      await A.perms({ perms: none, grantOnRequest: true });
      t.eq(await A.startupPerms(34), 'asked', 'first start asks');
      t.eq(await A.startupPerms(), 'skipped', 'second call: skipped');
      await A.restart();
      await A.wait('s.isReady', 20000, 'restarted');
      await A.perms({ perms: none, grantOnRequest: true });
      t.eq(await A.startupPerms(34), 'skipped', 'after a restart: not asked again');
      t.eq((await asked(A)).length, 0, 'no permission request after the restart');

      // already allowed: nothing is shown, but it counts as done
      const G = await boot(X, 'G');
      await G.perms({ perms: { [CAM]: true, [MIC]: true, [BT]: true, [NOTIF]: true } });
      t.eq(await G.startupPerms(34), 'granted', 'everything already allowed: no prompt');
      t.eq((await asked(G)).length, 0, 'no request when all is allowed');

      // only the missing ones are requested
      const M = await boot(X, 'M');
      await M.perms({ perms: { [CAM]: true, [MIC]: true, [BT]: false, [NOTIF]: false }, grantOnRequest: true });
      t.eq(await M.startupPerms(34), 'asked', 'some missing: asks');
      t.eq(await asked(M), [[BT, NOTIF].sort()], 'only the missing permissions are requested');

      // the person says "Don't allow": the chat screen does not ask again on its first tap
      const D = await boot(X, 'D');
      await D.perms({ perms: none, grantOnRequest: false });
      t.eq(await D.startupPerms(34), 'asked', 'denied at the first start');
      await D.call('primeMediaPermissions');
      t.eq((await asked(D)).length, 1, 'no second prompt when the chat is opened (the first start already asked)');

      // a phone that never saw the startup prompts keeps the old behaviour (camera + microphone on first need)
      const F = await boot(X, 'F');
      await F.perms({ perms: none, grantOnRequest: true });
      await F.call('primeMediaPermissions');
      t.eq(await asked(F), [[CAM, MIC].sort()], 'without the startup prompts: the chat still asks for camera + microphone together');
    },
  },
];

module.exports = { scenarios };
