'use strict';
// Text messages through the real hook: ordering, ids, replies, reactions, deletes, seen receipts, P2P vs server relay, offline partner.
const { boot, mkPair, sendText, uniq, db, sleep, stats } = require('../lib/flows');

const MSG_ID = /^msg-\d+-[a-z0-9]{5}$/;

/** n paced messages from -> to; returns the latencies (ms). */
async function paced(from, to, n, gapMs, prefix) {
  const lat = [];
  for (let i = 0; i < n; i++) {
    const r = await sendText(from, to, `${prefix}-${i}`);
    lat.push(r.latency);
    await sleep(gapMs);
  }
  return lat;
}

const scenarios = [
  {
    name: 'messages: text both ways over the direct channel (ids, order, mine/peer, unseen badge)',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      const r = await sendText(A, B, 'hello from A');
      t.eq(r.theirs.sender, 'peer', "receiver: sender 'peer'");
      t.eq(r.mine.sender, 'me', "sender: sender 'me'");
      t.ok(MSG_ID.test(r.id), 'message id looks like msg-<ts>-<5 chars>', r.id);
      t.eq(r.theirs.id, r.mine.id, 'same id on both phones');
      t.eq(r.theirs.ts, r.mine.ts, 'same timestamp on both phones (the sender\'s clock)');
      t.eq((await B.state()).unseenCount, 1, 'B (chat not on screen): unseenCount 1');
      t.eq((await A.state()).messages[0].status, undefined, 'A: no seen status while B has not looked');

      // ordering: 25 quick messages A->B interleaved with 10 B->A
      for (let i = 0; i < 25; i++) {
        await A.call('sendMessage', `o-${i}`);
        if (i % 5 === 0) await B.call('sendMessage', `r-${i / 5}`);
      }
      await Promise.all([B.wait("h.byText('o-24')", 15000, 'last A message'), A.wait("h.byText('r-4')", 15000, 'last B message')]);
      const sa = await A.state();
      const sb = await B.state();
      const o = Array.from({ length: 25 }, (_, i) => `o-${i}`);
      t.eq(sb.messages.filter((m) => m.sender === 'peer').map((m) => m.text), ['hello from A', ...o], 'B shows the partner messages in the order A typed them');
      t.eq(sa.messages.filter((m) => m.sender === 'peer').map((m) => m.text), Array.from({ length: 5 }, (_, i) => `r-${i}`), 'A shows B messages in order');
      t.eq(sa.messages.filter((m) => m.sender === 'me').map((m) => m.text), ['hello from A', ...o], "A's own list keeps its typing order");
      const ids = sb.messages.map((m) => m.id);
      t.eq(new Set(ids).size, ids.length, 'no duplicate ids on B');
      t.eq(sb.unseenCount, 26, 'B unseen badge counts every partner message (26)');
      t.ok(sa.messages.every((m) => m.sender !== 'me' || !m.status), "none of A's messages is 'seen' (B has not opened the chat)");
      t.eq((await A.state()).messages.length, 31, 'A has 26 own + 5 partner messages');
    },
  },

  {
    name: 'messages: replies attach replyTo (mine flipped), reactions toggle, delete for everyone / for me',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const orig = await sendText(A, B, 'the original question');
      // B replies to A's message
      await B.call('startReply', orig.theirs);
      t.eq((await B.state()).replyTarget, orig.id, 'startReply: replyTarget set');
      await B.call('cancelReply');
      t.eq((await B.state()).replyTarget, null, 'cancelReply clears it');
      const plain = await sendText(B, A, 'plain after cancel');
      t.eq(plain.mine.replyTo, undefined, 'after cancelReply the next message has no replyTo');
      await B.call('startReply', orig.theirs);
      const rep = await sendText(B, A, 'the answer');
      t.eq(rep.mine.replyTo, { id: orig.id, text: 'the original question', kind: 'text', mine: false }, "sender: replyTo {id,text,kind:'text',mine:false} (B quotes A's message)");
      t.eq(rep.theirs.replyTo, { id: orig.id, text: 'the original question', kind: 'text', mine: true }, "receiver: the same reply arrives with mine FLIPPED to true (it is A's own message)");
      t.eq((await B.state()).replyTarget, null, 'replyTarget cleared after sending');
      // a long quoted text is cut to 120 chars
      const long = await sendText(A, B, 'L'.repeat(300));
      await B.call('startReply', long.theirs);
      const rl = await sendText(B, A, 'reply to long');
      t.eq(rl.mine.replyTo.text.length, 120, 'quoted text is cut to 120 characters');

      // reactions (server-queued event path)
      const t0 = Date.now();
      await A.call('reactToMessage', rep.id, '👍');
      const got = await B.wait(`(h.msg('${rep.id}').reactions || {}).peer === '👍'`, 12000, 'reaction arrives');
      t.metric('reaction latency (ms)', got.at - t0);
      t.eq((await A.state()).messages.find((m) => m.id === rep.id).reactions, { me: '👍' }, 'reactor: reactions.me');
      // that was B's own message on A... A reacted to B's message: B shows it as peer
      t.eq((await B.state()).messages.find((m) => m.id === rep.id).reactions, { peer: '👍' }, "message owner: reactions.peer == '👍'");
      await A.call('reactToMessage', rep.id, '👍');
      await B.wait(`!(h.msg('${rep.id}').reactions)`, 12000, 'reaction removed (same emoji toggles it off)');
      t.eq((await A.state()).messages.find((m) => m.id === rep.id).reactions, undefined, 'tapping the same emoji again removes it');
      await A.call('reactToMessage', rep.id, '❤️');
      await A.call('reactToMessage', rep.id, '😂');
      await B.wait(`(h.msg('${rep.id}').reactions || {}).peer === '😂'`, 12000, 'reaction replaced');
      t.ok(true, 'a different emoji replaces the previous one');
      await B.call('reactToMessage', rep.id, '🔥'); // own message: both reactions side by side
      await A.wait(`(h.msg('${rep.id}').reactions || {}).peer === '🔥'`, 12000, 'owner reaction arrives');
      t.eq((await A.state()).messages.find((m) => m.id === rep.id).reactions, { me: '😂', peer: '🔥' }, 'both reactions show next to each other');

      // delete for everyone: tombstone on both, content dropped
      const del = await sendText(A, B, 'secret to delete');
      await A.call('deleteForEveryone', del.id);
      await B.wait(`h.msg('${del.id}') && h.msg('${del.id}').deleted`, 12000, 'tombstone on B');
      const ta = (await A.state()).messages.find((m) => m.id === del.id);
      const tb = (await B.state()).messages.find((m) => m.id === del.id);
      t.ok(ta && ta.deleted && ta.text === undefined, 'A: tombstone without text');
      t.ok(tb && tb.deleted && tb.text === undefined, 'B: tombstone without text');
      // a partner message cannot be deleted for everyone
      await A.call('deleteForEveryone', plain.id);
      await sleep(500);
      t.ok(!(await A.state()).messages.find((m) => m.id === plain.id).deleted, "deleteForEveryone on the partner's message does nothing");
      // delete for me: only here
      await B.call('deleteForMe', plain.id);
      t.ok(!(await B.state()).messages.find((m) => m.id === plain.id), 'deleteForMe removes it from this phone');
      t.ok((await A.state()).messages.find((m) => m.id === plain.id), 'deleteForMe leaves it on the partner phone');
      await B.call('startReply', orig.theirs);
      await B.call('deleteForMe', orig.id);
      t.eq((await B.state()).replyTarget, null, 'deleting the message being replied to cancels the reply');
    },
  },

  {
    name: 'messages: delete for everyone also removes the copy the server holds for an unseen message',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      const m = await sendText(A, B, 'will be deleted');
      await sleep(4600); // not seen after 4 s: the sender also leaves a copy on the server
      t.ok((await db.pending(X, B.myId)).some((r) => r.id === m.id), 'after 4 s without "seen" the server holds a copy for B');
      await A.call('deleteForEveryone', m.id);
      await B.wait(`h.msg('${m.id}').deleted`, 12000, 'tombstone');
      await sleep(300);
      t.ok(!(await db.pending(X, B.myId)).some((r) => r.id === m.id), 'delete-message removed the server copy');
    },
  },

  {
    name: 'messages: seen only when the chat is on screen (setChatActive), badge, background app',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      for (let i = 0; i < 3; i++) await sendText(A, B, `s-${i}`);
      let sb = await B.state();
      t.eq(sb.unseenCount, 3, 'chat closed: unseenCount 3');
      await sleep(500);
      t.ok((await A.state()).messages.every((m) => !m.status), 'sender: nothing seen while the chat is closed');
      await sleep(4500);
      t.eq((await db.pending(X, B.myId)).length, 3, 'unseen messages are kept on the server (copy made after 4 s)');

      // chat unlocked but messages not on screen (call video showing): nothing is confirmed
      await B.call('setChatActive', true, false);
      await sleep(1500);
      t.ok((await A.state()).messages.every((m) => !m.status), "setChatActive(true,false): sender still sees no 'seen'");
      t.eq((await B.state()).unseenCount, 3, 'setChatActive(true,false): badge stays');

      // now on screen
      const t0 = Date.now();
      await B.call('setChatActive', true, true);
      await A.wait("s.messages.filter(m => m.sender === 'me' && m.status === 'seen').length === 3", 12000, 'three seen');
      t.metric('seen receipt: setChatActive(true,true) -> sender shows seen for 3 messages (ms)', Date.now() - t0);
      t.eq((await B.state()).unseenCount, 0, 'badge cleared');
      for (let i = 0; i < 20; i++) {
        if ((await db.pending(X, B.myId)).length === 0) break;
        await sleep(200);
      }
      t.eq((await db.pending(X, B.myId)).length, 0, 'server queue drained after seen');

      // a message that arrives while the chat is on screen is seen at once
      const sl = [];
      for (let i = 0; i < 8; i++) {
        const r = await sendText(A, B, `live-${i}`);
        await A.wait(`h.msg('${r.id}').status === 'seen'`, 8000, 'seen live');
        const a = (await A.state()).messages.find((m) => m.id === r.id);
        sl.push(a.seenAt - a.ts);
      }
      t.lat('seen latency while chat on screen (send -> sender shows seen)', sl);
      t.eq((await B.state()).unseenCount, 0, 'no badge while the chat is on screen');

      // app in the background (AppState): receives but does not confirm seen
      await B.appState('background');
      const bg = await sendText(A, B, 'while backgrounded');
      await sleep(800);
      t.ok(!(await A.state()).messages.find((m) => m.id === bg.id).status, 'backgrounded receiver: message arrives but is NOT confirmed as seen');
      t.eq((await B.state()).unseenCount, 1, 'backgrounded receiver: badge 1');
      await B.appState('active');
      await A.wait(`h.msg('${bg.id}').status === 'seen'`, 12000, 'seen after returning');
      t.eq((await B.state()).unseenCount, 0, 'returning to the app confirms it and clears the badge');

      // chat closed, reopened: sync-pending is requested on the false->true edge
      await B.call('setChatActive', false);
      const closed = await sendText(A, B, 'while closed');
      await sleep(600);
      t.ok(!(await A.state()).messages.find((m) => m.id === closed.id).status, 'closed chat: not seen');
      await B.call('setChatActive', true, true);
      await A.wait(`h.msg('${closed.id}').status === 'seen'`, 12000, 'seen after reopening');
      t.ok(true, 'reopening the chat confirms what arrived meanwhile');
    },
  },

  {
    name: 'messages: direct channel vs server relay (latency of both, dead-channel safety net, recovery)',
    timeoutMs: 300000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const since = Date.now();
      const p2pAB = await paced(A, B, 30, 80, 'p2p-ab');
      const p2pBA = await paced(B, A, 30, 80, 'p2p-ba');
      t.lat('P2P path latency (60 msgs, both directions)', p2pAB.concat(p2pBA));
      const relayedDuring = X.proxy.count((l) => l.event === 'chat-message', since);
      t.eq(relayedDuring, 0, 'direct path: no message touched the server (receiver confirms seen at once, so no safety copy)');
      t.ok(stats(p2pAB.concat(p2pBA)).p90 < 250, 'direct path p90 < 250 ms (localhost)', JSON.stringify(stats(p2pAB.concat(p2pBA))));

      // ---- relay only: the signalling server is gone and the data channels are closed
      X.peerTcp.setRefuse(true);
      X.peerTcp.killAll();
      await sleep(200);
      await A.control('closeDataChannels');
      await B.control('closeDataChannels');
      await Promise.all([A.wait('s.p2pChannels === 0', 10000, 'A channel closed'), B.wait('s.p2pChannels === 0', 10000, 'B channel closed')]);
      await sleep(3500); // the hook re-dials 2 s after a close: it must find no signalling and give up quietly
      t.eq((await A.state()).p2pChannels + (await B.state()).p2pChannels, 0, 'no direct channel can form while the PeerServer is down');
      const since2 = Date.now();
      const relAB = await paced(A, B, 25, 80, 'rel-ab');
      const relBA = await paced(B, A, 25, 80, 'rel-ba');
      t.lat('server relay path latency (50 msgs, both directions)', relAB.concat(relBA));
      t.ok(X.proxy.count((l) => l.event === 'chat-message', since2) >= 50, 'relay path: every message went through /api/rt chat-message', String(X.proxy.count((l) => l.event === 'chat-message', since2)));
      await A.wait("s.messages.filter(m => m.sender === 'me' && m.text.startsWith('rel-ab') && m.status === 'seen').length === 25", 15000, 'relay messages seen');
      t.ok(true, "relayed messages get their 'seen' receipt (B had the chat on screen)");
      // B's last acknowledgements (to A's relayed messages) and A's receipts are still on their way when A shows the last "seen": give them a moment.
      for (let i = 0; i < 40 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      t.ok((await db.pendingBetween(X, A.myId, B.myId)) === 0, 'server queue (both directions) empty again after the relayed messages were seen',
        'left over: ' + JSON.stringify((await db.pending(X, B.myId)).concat(await db.pending(X, A.myId))));

      // ---- the PeerServer is back: the direct channel re-forms by itself
      const tBack = Date.now();
      X.peerTcp.setRefuse(false);
      await Promise.all([A.wait('s.p2pChannels >= 1', 40000, 'A channel back'), B.wait('s.p2pChannels >= 1', 40000, 'B channel back')]);
      t.metric('direct channel re-formed after the PeerServer came back (ms)', Date.now() - tBack);

      // ---- a channel that LOOKS open but carries nothing (dead link): the 1.5 s "no got" safety net
      await A.control('setBlackhole', true);
      const dead = [];
      for (let i = 0; i < 6; i++) {
        const r = await sendText(A, B, `dead-${i}`, { timeout: 15000 });
        dead.push(r.latency);
        await sleep(100);
      }
      await A.control('setBlackhole', false);
      t.lat('dead-but-open channel: latency (the sender notices after 1.5 s and relays)', dead);
      const st = stats(dead);
      t.ok(st.p50 >= 1300 && st.max < 4500, 'dead channel: messages still arrive, after ~1.5 s via the server (p50 1.3-4.5 s)', JSON.stringify(st));
      const texts = (await B.state()).messages.filter((m) => m.sender === 'peer').map((m) => m.text);
      t.eq(texts.filter((x) => x.startsWith('dead-')), Array.from({ length: 6 }, (_, i) => `dead-${i}`), 'dead channel: each message arrives exactly once, in order');
      // back to normal
      const ok = await sendText(A, B, 'normal-again');
      t.ok(ok.latency < 500, 'after the blackhole is lifted messages are fast again', String(ok.latency));
    },
  },

  {
    name: 'messages: partner phone killed (offline): 5 messages wait on the server, arrive once and in order after restart, then seen',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A learns B is offline');
      const tOff = Date.now();
      for (let i = 0; i < 5; i++) await A.call('sendMessage', `off-${i}`);
      // the direct channel to a vanished phone still looks open: the 1.5 s safety net sends them through the server
      for (let i = 0; i < 40; i++) {
        if ((await db.pendingCount(X, B.myId)) >= 5) break;
        await sleep(250);
      }
      t.eq((await db.pending(X, B.myId)).map((r) => r.id).length, 5, 'all 5 messages are queued on the server for B');
      t.metric('messages reached the server queue after (ms)', Date.now() - tOff);
      const idsSent = (await A.state()).messages.map((m) => m.id);
      t.eq((await A.state()).messages.map((m) => m.status), [undefined, undefined, undefined, undefined, undefined], 'A: none seen yet');

      const tUp = Date.now();
      await B.restart();
      await B.wait("h.peerTexts().length >= 5", 20000, 'B got the queued messages');
      t.metric('restart -> the 5 queued messages are on screen (ms)', Date.now() - tUp);
      await sleep(1500); // anything that would arrive twice
      const sb = await B.state();
      t.eq(sb.messages.filter((m) => m.sender === 'peer').map((m) => m.text), ['off-0', 'off-1', 'off-2', 'off-3', 'off-4'], 'B shows exactly the 5 messages, once each, in sending order');
      t.eq(sb.messages.map((m) => m.id), idsSent, 'ids are the sender ids');
      t.eq(sb.unseenCount, 5, 'B badge 5');
      await B.call('setChatActive', true, true);
      await A.wait("s.messages.filter(m => m.status === 'seen').length === 5", 15000, 'A sees 5 seen');
      t.ok(true, 'after B opens the chat A shows all 5 as seen');
      for (let i = 0; i < 20 && (await db.pendingCount(X, B.myId)) > 0; i++) await sleep(200);
      t.eq(await db.pendingCount(X, B.myId), 0, 'server queue empty afterwards');
      await A.wait('s.isPartnerOnline === true', 20000, 'A sees B online again');
    },
  },

  {
    name: 'messages: sender is away when the partner reads: the sender gets a seen receipt message after coming back',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      await A.call('sendMessage', 'read while I am away');
      await B.wait("h.byText('read while I am away')", 10000);
      await sleep(4500); // copy on the server
      await A.kill();
      await db.markGone(X, A.myId);
      await B.wait('s.isPartnerOnline === false', 20000, 'B sees A offline');
      await B.call('setChatActive', true, true); // B reads it now: the server keeps a receipt for A
      for (let i = 0; i < 30; i++) {
        if ((await db.pending(X, A.myId)).some((r) => r.id.startsWith('seen-'))) break;
        await sleep(200);
      }
      t.ok((await db.pending(X, A.myId)).some((r) => r.id.startsWith('seen-')), 'the server stored a seen-receipt for the absent sender');
      await A.restart();
      await A.wait("s.messages.some(m => m.sender === 'me' && m.status === 'seen')", 20000, 'receipt shows up');
      const sa = await A.state();
      const mine = sa.messages.filter((m) => m.sender === 'me');
      if (mine.length !== 1) {
        const tl = await A.timeline({ kinds: ['msg', 'partnerId', 'socketConnected', 'myId'] });
        t.note('A messages: ' + JSON.stringify(sa.messages.map((m) => ({ id: m.id, st: m.status, at: m.at }))));
        t.note('A timeline: ' + JSON.stringify(tl.map((r) => [r.t - tl[0].t, r.k, r.v && (r.v.id || r.v)])));
      }
      t.eq(mine.length, 1, 'one message of mine (the receipt, not two bubbles)');
      t.eq(mine[0].text, 'read while I am away', 'the receipt carries the text');
      t.eq(mine[0].status, 'seen', "status 'seen'");
      t.eq(sa.unseenCount, 0, 'receipts do not count for the badge');
    },
  },
];

module.exports = { scenarios };
