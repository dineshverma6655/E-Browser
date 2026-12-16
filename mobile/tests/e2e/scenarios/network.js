'use strict';
// Bad networks through the real hook: the server unreachable, lost answers (retry must not double a message), mobile-4G latency / jitter,
// "network is back" / "app is back in front" catch-up.
const { mkPair, sendText, db, sleep, stats } = require('../lib/flows');

/** Direct channels dead for good (PeerServer refuses + channels closed): everything must go through the server. */
async function relayOnly(X, A, B) {
  X.peerTcp.setRefuse(true);
  X.peerTcp.killAll();
  await sleep(200);
  await A.control('closeDataChannels');
  await B.control('closeDataChannels');
  await Promise.all([A.wait('s.p2pChannels === 0', 10000, 'A channel closed'), B.wait('s.p2pChannels === 0', 10000, 'B channel closed')]);
  await sleep(3500); // the hook re-dials after 2 s: it finds no signalling and gives up quietly
}

const seq = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
const peerTexts = (ph, prefix) => ph.state().then((s) => s.messages.filter((m) => m.sender === 'peer' && m.text && m.text.startsWith(prefix)).map((m) => m.text));

const scenarios = [
  {
    name: 'network: the server is unreachable for 8 s — direct messages are not affected, the phones reconnect by themselves afterwards',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      X.proxy.blackout(8000);
      const lat = [];
      for (let i = 0; i < 6; i++) {
        const r = await sendText(i % 2 ? B : A, i % 2 ? A : B, `during-${i}`);
        lat.push(r.latency);
        await sleep(600);
      }
      t.ok(stats(lat).max < 400, 'peer-to-peer messages keep their speed while the server is down (max < 400 ms)', JSON.stringify(stats(lat)));
      t.metric('direct latency during the outage', stats(lat));
      await sleep(Math.max(0, 8500 - 6 * 650));
      // back: the socket reports connected again, nothing duplicated, a new message flows
      await Promise.all([A.wait('s.socketConnected === true && s.socket.registered', 40000, 'A reconnects'), B.wait('s.socketConnected === true && s.socket.registered', 40000, 'B reconnects')]);
      const sa = await A.state();
      t.eq(sa.messages.filter((m) => m.text && m.text.startsWith('during-')).length, 6, 'exactly the 6 messages, no duplicates after the server returns');
      t.eq(sa.partnerId, B.myId, 'still paired');
      const r = await sendText(A, B, 'after-outage');
      t.ok(r.latency < 400, 'fast again after the outage', String(r.latency));
    },
  },

  {
    name: 'network: messages sent through the server while it is unreachable (8 s) arrive once, in order, right after it is back',
    timeoutMs: 180000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await relayOnly(X, A, B);
      X.proxy.blackout(8000);
      const t0 = Date.now();
      const sent = seq('blackout', 6);
      for (const m of sent) {
        await A.call('sendMessage', m);
        await sleep(150);
      }
      await sleep(Math.max(0, 8000 - (Date.now() - t0)) + 100);
      const tBack = Date.now();
      await B.wait('h.peerTexts().filter(x => x.startsWith("blackout-")).length >= 6', 60000, 'B gets all 6');
      t.metric('server back -> all 6 messages on the partner screen (ms)', Date.now() - tBack);
      await sleep(2000);
      t.eq(await peerTexts(B, 'blackout-'), sent, 'B: each message exactly once, in sending order');
      await A.wait("s.messages.filter(m => m.text && m.text.startsWith('blackout-') && m.status === 'seen').length === 6", 30000, 'A shows all 6 seen');
      for (let i = 0; i < 40 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      t.eq(await db.pendingBetween(X, A.myId, B.myId), 0, 'server queue empty afterwards');
      X.peerTcp.setRefuse(false);
    },
  },

  {
    name: 'network: a lossy link (20% requests never arrive, 20% answers are lost) — every message arrives exactly once, in order, both directions',
    timeoutMs: 240000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await relayOnly(X, A, B);
      X.proxy.setProfile({ delayMs: 40, jitterMs: 20, dropBefore: 0.2, failAfter: 0.2 });
      const ab = seq('lossy-ab', 20);
      const ba = seq('lossy-ba', 20);
      for (let i = 0; i < 20; i++) {
        await A.call('sendMessage', ab[i]);
        await B.call('sendMessage', ba[i]);
        await sleep(120);
      }
      await Promise.all([
        B.wait(`h.peerTexts().filter(x => x.startsWith("lossy-ab-")).length >= 20`, 120000, 'B gets 20'),
        A.wait(`h.peerTexts().filter(x => x.startsWith("lossy-ba-")).length >= 20`, 120000, 'A gets 20'),
      ]);
      await sleep(4000); // retries of answers that were lost
      t.eq(await peerTexts(B, 'lossy-ab-'), ab, 'B: 20 messages, once each, in order');
      t.eq(await peerTexts(A, 'lossy-ba-'), ba, 'A: 20 messages, once each, in order');
      X.proxy.reset();
      await A.wait("s.messages.filter(m => m.sender === 'me' && m.text.startsWith('lossy-ab') && m.status === 'seen').length === 20", 60000, 'A shows all seen');
      await B.wait("s.messages.filter(m => m.sender === 'me' && m.text.startsWith('lossy-ba') && m.status === 'seen').length === 20", 60000, 'B shows all seen');
      for (let i = 0; i < 80 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      const left = (await X.db.query('SELECT id, from_id, to_id, created_at FROM pending_messages WHERE to_id = $1 OR to_id = $2', [A.myId, B.myId])).rows;
      // Known server behaviour (reproduced straight against /api/rt, see the README): when the ANSWER of a chat-message is lost the phone retries;
      // a retry that reaches the server after the receiver's 'seen' re-creates the row, and nobody acknowledges it again. The chat itself is
      // right (checked above); the row is a ghost that only the 24 h housekeeping removes. So: every leftover must be a message that is already
      // seen on the sender, anything else is a real stuck message.
      const seenIds = new Set([...(await A.state()).messages, ...(await B.state()).messages].filter((m) => m.status === 'seen').map((m) => m.id));
      const stuck = left.filter((r) => !seenIds.has(r.id));
      t.ok(stuck.length === 0, 'no message is stuck on the server (every leftover row is a message already shown as seen)', 'stuck: ' + JSON.stringify(stuck.map((r) => r.id)));
      if (left.length) t.warn(left.length + ' ghost row(s) left on the server after seen: a retried chat-message re-created the row after the receiver deleted it (server behaviour, same as the web app)');
      const sum = X.proxy.summary();
      t.note('proxy outcomes: ' + JSON.stringify(sum));
      X.peerTcp.setRefuse(false);
    },
  },

  {
    name: 'network: wifi vs mobile 4G (120 ± 60 ms each way) — a burst of 30 messages through the server arrives in order, once',
    timeoutMs: 180000,
    profiles: ['wifi', 'mobile-4g'],
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await relayOnly(X, A, B);
      const burst = seq('burst', 30);
      const t0 = Date.now();
      for (const m of burst) await A.call('sendMessage', m); // no pause: jitter can overtake
      await B.wait('h.peerTexts().filter(x => x.startsWith("burst-")).length >= 30', 90000, 'B gets 30');
      t.metric('30-message burst on the partner screen (ms)', Date.now() - t0);
      await sleep(2500);
      t.eq(await peerTexts(B, 'burst-'), burst, 'B: in sending order, each once (jitter must not reorder or double)');
      const lat = [];
      for (let i = 0; i < 10; i++) {
        lat.push((await sendText(B, A, `ping-${i}`)).latency);
        await sleep(150);
      }
      t.lat('relay latency (10 pings B -> A)', lat);
      t.ok(stats(lat).p50 < (X.spec.profile === 'mobile-4g' ? 1500 : 900), 'relay round is fast enough for the profile', JSON.stringify(stats(lat)));
      X.peerTcp.setRefuse(false);
    },
  },

  {
    name: 'network: a late retry of an already seen message (lost answer) must not bring the message back after "Clear chat" + restart',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await relayOnly(X, A, B);
      const first = await sendText(A, B, 'ghost me');
      await A.wait(`h.msg(${JSON.stringify(first.id)}).status === 'seen'`, 15000, 'seen');
      for (let i = 0; i < 40 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      t.eq(await db.pendingBetween(X, A.myId, B.myId), 0, 'server queue empty after the message was seen');
      // the retry of a chat-message whose answer was lost, arriving late: exactly what the phone's retry sends
      const secret = A.kv().p2p_my_secret;
      const res = await fetch(`${X.backend.base}/api/rt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: A.myId, secret, sessionId: 'late-retry', event: 'chat-message', payload: { message: { id: first.id, text: 'ghost me', timestamp: first.mine.ts } } }),
      });
      t.ok(res.ok, 'the late retry is accepted by the server', String(res.status));
      // does the server keep a ghost row for the seen message, and for how long?
      let appeared = null;
      let gone = null;
      const tRetry = Date.now();
      while (Date.now() - tRetry < 6000) {
        const n = await db.pendingBetween(X, A.myId, B.myId);
        if (n > 0 && appeared === null) appeared = Date.now() - tRetry;
        if (n === 0 && appeared !== null) {
          gone = Date.now() - tRetry;
          break;
        }
        await sleep(20);
      }
      t.metric('ghost row of a seen message: appeared after / removed after (ms)', appeared === null ? 'never stored' : appeared + ' / ' + gone);
      t.ok(appeared === null || gone !== null, 'a re-created row of an already seen message does not stay on the server (the receiver acknowledges it again)', 'appeared after ' + appeared + ' ms and was still there after 6 s');
      await A.call('clearChatForBoth');
      await B.wait('s.messages.length === 0', 15000, 'B cleared');
      await B.restart();
      await B.wait('s.isReady && s.socket.registered', 20000, 'B signs in again');
      await sleep(4000);
      const back = (await B.state()).messages.filter((m) => m.text === 'ghost me').length;
      t.ok(back === 0, 'the cleared message does not come back after B restarts', back + ' bubble(s) with the cleared text');
      X.peerTcp.setRefuse(false);
    },
  },

  {
    name: 'network: network comes back / app comes back to the front — the phone catches up at once instead of waiting for its retry timer',
    timeoutMs: 240000,
    async fn(t, X) {
      const out = {};
      for (const how of ['none', 'net', 'app']) {
        X.peerTcp.setRefuse(false);
        const { A, B } = await mkPair(X, { p2p: true, chat: true, names: ['A', 'B'] });
        await relayOnly(X, A, B);
        if (how === 'net') await Promise.all([A.net({ isConnected: false, isInternetReachable: false }), B.net({ isConnected: false, isInternetReachable: false })]);
        if (how === 'app') await Promise.all([A.appState('background'), B.appState('background')]);
        X.proxy.blackout(9000);
        await sleep(200);
        await A.call('sendMessage', `catchup-${how}`);
        await sleep(9300);
        const tBack = Date.now();
        if (how === 'net') await Promise.all([A.net({ isConnected: true, isInternetReachable: true }), B.net({ isConnected: true, isInternetReachable: true })]);
        if (how === 'app') await Promise.all([A.appState('active'), B.appState('active')]);
        await B.wait(`h.byText('catchup-${how}')`, 60000, `${how}: B gets the message`);
        out[how] = Date.now() - tBack;
        t.metric(`blackout over -> message on the partner screen (${how}) (ms)`, out[how]);
        await Promise.all([A.kill(), B.kill()]);
      }
      t.ok(out.net < 4000, 'network back event: caught up within 4 s', JSON.stringify(out));
      t.ok(out.app < 4000, 'app back in front: caught up within 4 s', JSON.stringify(out));
      t.ok(out.net <= out.none + 1500 && out.app <= out.none + 1500, 'the events are never slower than waiting', JSON.stringify(out));
      X.peerTcp.setRefuse(false);
    },
  },
];

module.exports = { scenarios };
