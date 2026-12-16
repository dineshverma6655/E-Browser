'use strict';
// On-device chat history (SQLite) through the real hook: it survives a hard kill, "Clear chat" empties both phones for good, unpairing.
const { boot, mkPair, sendText, db, sleep } = require('../lib/flows');

const strip = (m) => ({ id: m.id, sender: m.sender, text: m.text, status: m.status, replyTo: m.replyTo, reactions: m.reactions, deleted: m.deleted });
const rows = (ph) => ph.sql('SELECT id FROM messages ORDER BY ts, id').then((r) => r.map((x) => x.id));

const scenarios = [
  {
    name: 'persistence: the chat survives a hard kill of either phone (order, ids, seen, reply, reaction, tombstone) and nothing doubles',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const m1 = await sendText(A, B, 'one from A');
      await sendText(B, A, 'two from B');
      await sendText(A, B, 'three from A');
      await B.call('startReply', (await B.state()).messages.find((m) => m.text === 'three from A'));
      await B.call('sendMessage', 'four from B, a reply');
      await A.wait("h.byText('four from B, a reply')", 8000);
      await A.call('reactToMessage', m1.id, '👍');
      await B.wait(`h.msg(${JSON.stringify(m1.id)}).reactions && h.msg(${JSON.stringify(m1.id)}).reactions.peer === '👍'`, 8000, 'reaction arrives');
      const gone = await sendText(B, A, 'five will be deleted');
      await B.call('deleteForEveryone', gone.id);
      await A.wait(`h.msg(${JSON.stringify(gone.id)}).deleted`, 8000, 'tombstone arrives');
      await A.wait("s.messages.filter(m => m.sender === 'me' && m.status === 'seen').length === 2", 8000, 'A: both of its messages seen');
      await sleep(400); // the saved copy follows the screen almost at once

      const beforeA = (await A.state()).messages.map(strip);
      const beforeB = (await B.state()).messages.map(strip);
      t.eq(beforeA.length, 5, 'A: 5 bubbles before the kill');
      await Promise.all([A.kill(), B.kill()]);
      await Promise.all([A.start(), B.start()]);
      await Promise.all([A.wait('s.isReady && s.messages.length >= 5', 20000, 'A history back'), B.wait('s.isReady && s.messages.length >= 5', 20000, 'B history back')]);
      await sleep(2500); // anything the server might hand over a second time
      t.eq((await A.state()).messages.map(strip), beforeA, 'A: the same 5 bubbles after the restart (order, ids, status, reply, reaction, tombstone)');
      t.eq((await B.state()).messages.map(strip), beforeB, 'B: the same bubbles after the restart');
      t.eq((await rows(A)).length, 5, 'A: 5 rows in SQLite (no duplicates, no receipt rows)');
      t.eq((await A.state()).unseenCount + (await B.state()).unseenCount, 0, 'no unread badge after the restart');
      t.eq((await A.state()).partnerId, B.myId, 'still paired after the restart');
      await Promise.all([A.wait('s.p2pChannels >= 1 && s.isPartnerOnline', 30000, 'A direct channel back'), B.wait('s.p2pChannels >= 1 && s.isPartnerOnline', 30000, 'B direct channel back')]);
      await sendText(A, B, 'after the restart');
      t.ok(true, 'chat works again after both restarted');
    },
  },

  {
    name: 'persistence: a message that was seen is gone from the server, so the phone must have saved it before it is closed',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: false, chat: true });
      // relay only so the server really held the copy (no direct channel yet)
      X.peerTcp.setRefuse(true);
      X.peerTcp.killAll();
      await A.control('closeDataChannels');
      await B.control('closeDataChannels');
      await sleep(500);
      await A.call('sendMessage', 'seen then killed');
      await B.wait("h.byText('seen then killed')", 10000, 'arrives');
      // B has the chat open: it tells the server "seen", which deletes the server copy. Kill B at that very moment.
      for (let i = 0; i < 40 && (await db.pendingCount(X, B.myId)) > 0; i++) await sleep(50);
      await B.kill();
      t.eq(await db.pendingCount(X, B.myId), 0, 'the server no longer holds the message');
      await B.start();
      await B.wait('s.isReady && s.messages.length >= 1', 20000, 'history back');
      t.eq((await B.state()).messages.map((m) => m.text), ['seen then killed'], 'B still shows the message after being killed right after "seen"');
      X.peerTcp.setRefuse(false);
    },
  },

  {
    name: 'persistence: "Clear chat" empties BOTH phones and the saved copies, for good (a phone that was offline is cleared when it returns)',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      for (let i = 0; i < 3; i++) {
        await sendText(A, B, `a${i}`);
        await sendText(B, A, `b${i}`);
      }
      await sleep(400);
      t.eq((await rows(A)).length, 6, 'A: 6 saved rows before the clear');
      await A.call('clearChatForBoth');
      await B.wait('s.messages.length === 0', 10000, 'B cleared');
      t.eq((await A.state()).messages.length, 0, 'A: empty on screen');
      await sleep(500);
      t.eq(await rows(A), [], 'A: SQLite table empty');
      t.eq(await rows(B), [], 'B: SQLite table empty');
      await Promise.all([A.restart(), B.restart()]);
      await Promise.all([A.wait('s.isReady', 20000), B.wait('s.isReady', 20000)]);
      await sleep(1500);
      t.eq([(await A.state()).messages.length, (await B.state()).messages.length], [0, 0], 'still empty after both restarted');

      // B is away when A clears
      await A.wait('s.p2pChannels >= 1 && s.isPartnerOnline', 30000, 'channel back');
      await sendText(A, B, 'keep until clear');
      await sleep(500);
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      await A.call('clearChatForBoth');
      t.eq((await A.state()).messages.length, 0, 'A cleared while B is offline');
      await B.start();
      await B.wait('s.isReady', 20000);
      await B.wait('s.messages.length === 0', 20000, 'B cleared after coming back');
      await sleep(500);
      t.eq(await rows(B), [], 'B: saved copy cleared too (it was loaded first, then the clear arrived)');
      await Promise.all([A.restart(), B.restart()]);
      await sleep(2000);
      t.eq([(await A.state()).messages.length, (await B.state()).messages.length], [0, 0], 'a clear is not repeated or undone on the next start');
    },
  },

  {
    name: 'persistence: unpairing removes the pairing from both phones; the chat of that pairing is gone, a new pairing starts empty',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await sendText(A, B, 'old pairing');
      await sleep(400);
      await A.call('unpair');
      await Promise.all([A.wait('s.partnerId === null', 15000, 'A unpaired'), B.wait('s.partnerId === null', 15000, 'B unpaired')]);
      t.ok(!('p2p_my_partner_id' in A.kv()) && !('p2p_my_partner_id' in B.kv()), 'partner id removed from both key-value stores');
      await Promise.all([A.restart(), B.restart()]);
      await Promise.all([A.wait('s.isReady && s.socket.registered', 20000), B.wait('s.isReady && s.socket.registered', 20000)]);
      t.eq([(await A.state()).partnerId, (await B.state()).partnerId], [null, null], 'still unpaired after a restart');
      t.eq([(await A.state()).messages.length, (await B.state()).messages.length], [0, 0], 'no chat shown without a partner');
      // pair again (B enters A's code): a fresh, empty chat
      await B.call('pairWithPartner', A.myId);
      await Promise.all([A.wait(`s.partnerId === '${B.myId}'`, 15000), B.wait(`s.partnerId === '${A.myId}'`, 15000)]);
      await sleep(1000);
      t.eq([(await A.state()).messages.length, (await B.state()).messages.length], [0, 0], 'pairing the same two phones again starts an empty chat');
    },
  },
];

module.exports = { scenarios };
