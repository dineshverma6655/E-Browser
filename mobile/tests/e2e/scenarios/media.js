'use strict';
// Photos, videos, save-to-gallery through the real hook: direct channel vs server relay, limits, interrupted transfers, disk full.
const crypto = require('crypto');
const { mkPair, photoDataUrl, db, sleep } = require('../lib/flows');

const shaStr = (s) => crypto.createHash('sha256').update(s).digest('hex');
const imageOf = (s, id) => (s.messages.find((m) => m.id === id) || {}).image;
const SMALL_VIDEO = 100 * 1024;

/** The sender's photo message id (photo-...) */
async function sendPhoto(A, url) {
  const before = new Set((await A.state()).messages.map((m) => m.id));
  await A.call('sendPhoto', url);
  const s = await A.state();
  const m = s.messages.find((x) => !before.has(x.id) && x.id.startsWith('photo-'));
  return m;
}

const scenarios = [
  {
    name: 'media: a photo goes over the direct channel byte-for-byte, never touches the server, shows "seen"; survives a restart',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const p = photoDataUrl(40 * 1024, 11);
      const since = Date.now();
      const t0 = Date.now();
      const m = await sendPhoto(A, p.url);
      t.ok(m && /^photo-\d+-[a-z0-9]{5}$/.test(m.id), 'photo message id looks like photo-<ts>-<rand>', m && m.id);
      await B.wait(`h.msg(${JSON.stringify(m.id)})`, 8000, 'photo arrives');
      t.metric('photo 40 KB: arrival over the direct channel (ms)', Date.now() - t0);
      const got = imageOf(await B.state(), m.id);
      t.eq(got && got.sha, shaStr(p.url), 'B shows exactly the bytes A sent (sha256 of the data URL)');
      t.eq(imageOf(await A.state(), m.id).sha, shaStr(p.url), "A's own bubble holds the same photo");
      await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 8000, 'seen');
      await sleep(5000); // the 4 s "no seen -> copy to the server" timer must NOT fire for a seen photo
      t.eq(X.proxy.count((l) => l.event === 'chat-message' || l.event === 'media-upload-url', since), 0, 'nothing went through the server (seen at once -> no safety copy)');
      await sleep(300);
      await B.restart();
      await B.wait('s.isReady && s.messages.length >= 1', 20000, 'history back');
      const back = (await B.state()).messages.find((x) => x.id === m.id);
      t.ok(back && back.image && (back.image.kind === 'data' ? back.image.sha === shaStr(p.url) : back.image.exists), 'B: the photo is still there after a restart', JSON.stringify(back));
    },
  },

  {
    name: 'media: a photo bigger than the direct-channel limit (150k chars) and a 1.2 MB one reach the partner through the server',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      for (const [kb, seed] of [[300, 21], [1200, 22]]) {
        const p = photoDataUrl(kb * 1024, seed);
        const since = Date.now();
        const t0 = Date.now();
        const m = await sendPhoto(A, p.url);
        await B.wait(`h.msg(${JSON.stringify(m.id)}) && !h.msg(${JSON.stringify(m.id)}).transfer`, 30000, `${kb} KB photo arrives`);
        t.metric(`photo ${kb} KB: arrival through the server (ms)`, Date.now() - t0);
        const got = imageOf(await B.state(), m.id);
        t.ok(got && (got.kind === 'data' ? got.sha === shaStr(p.url) : got.exists), `${kb} KB photo arrived intact`, JSON.stringify(got));
        t.ok(X.proxy.count((l) => l.event === 'chat-message', since) >= 1, `${kb} KB photo travelled through /api/rt chat-message`);
        await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 15000, `${kb} KB photo seen`);
      }
      for (let i = 0; i < 30 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      t.eq(await db.pendingBetween(X, A.myId, B.myId), 0, 'server queue empty again once both photos were seen');
    },
  },

  {
    name: 'media: a photo for a partner that is offline waits on the server and arrives once after the restart',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      const p = photoDataUrl(60 * 1024, 31);
      const m = await sendPhoto(A, p.url);
      for (let i = 0; i < 40 && (await db.pendingCount(X, B.myId)) < 1; i++) await sleep(250);
      t.eq(await db.pendingCount(X, B.myId), 1, 'the photo is queued on the server for B (once)');
      await B.start();
      await B.wait(`h.msg(${JSON.stringify(m.id)})`, 20000, 'photo arrives after the restart');
      await sleep(1500);
      const sb = await B.state();
      t.eq(sb.messages.filter((x) => x.id === m.id).length, 1, 'exactly one bubble');
      const got = imageOf(sb, m.id);
      t.ok(got && (got.kind === 'data' ? got.sha === shaStr(p.url) : got.exists), 'photo intact', JSON.stringify(got));
      t.eq(sb.unseenCount, 1, 'B badge 1');
      await B.call('setChatActive', true, true);
      await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 15000, 'A sees it seen');
    },
  },

  {
    name: 'media: a video goes over the direct channel in chunks (3 MB), bit-exact, with rising progress, and is shown as seen',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const f = await A.makeFile('clip.mp4', 3 * 1024 * 1024, 5, 'video/mp4');
      const since = Date.now();
      const t0 = Date.now();
      const ok = await A.call('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
      t.eq(ok, true, 'sendVideo resolves true');
      t.metric('video 3 MB over the direct channel (ms)', Date.now() - t0);
      const sa = await A.state();
      const mine = sa.messages.find((m) => m.id.startsWith('video-'));
      t.ok(mine && !mine.transfer && mine.progress === undefined, 'sender: transfer finished (no progress / transfer flag left)', JSON.stringify(mine));
      await B.wait(`h.msg(${JSON.stringify(mine.id)}) && h.msg(${JSON.stringify(mine.id)}).video && !h.msg(${JSON.stringify(mine.id)}).transfer`, 20000, 'video complete on B');
      const sb = await B.state();
      const theirs = sb.messages.find((m) => m.id === mine.id);
      const [info] = await B.fileInfo(theirs.video.uri);
      t.ok(info.exists && info.size === f.size && info.sha256 === f.sha256, 'B: file size and sha256 identical to the sender file', JSON.stringify(info));
      const [own] = await A.fileInfo(mine.video.uri);
      t.ok(own.exists && own.sha256 === f.sha256, "A: its own copy in the app folder is intact too");
      const prog = await B.progress(mine.id);
      t.ok(prog.length >= 2 && prog.every((v, i) => i === 0 || v >= prog[i - 1]), 'B: progress only rises (receiving bubble)', JSON.stringify(prog));
      await A.wait(`h.msg(${JSON.stringify(mine.id)}).status === 'seen'`, 15000, 'video seen');
      t.eq(X.proxy.count((l) => l.event === 'media-upload-url', since), 0, 'no cloud upload for a direct transfer');
      t.eq(sb.unseenCount, 0, 'B badge 0 (chat open)');
    },
  },

  {
    name: 'media: video limits — more than 500 MB is refused, a 7th unseen video is refused, the partner can still watch the 6',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: false });
      const big = await A.makeFile('big.mp4', 1024, 3, 'video/mp4');
      const r = await A.call('sendVideo', { uri: big.uri, name: 'big.mp4', type: 'video/mp4', size: 501 * 1024 * 1024 });
      t.eq(r, false, '501 MB: sendVideo returns false');
      t.eq((await A.state()).notice, 'Videos must be 500 MB or smaller.', 'notice text for a too big video');
      t.eq((await A.state()).messages.length, 0, 'no bubble for the refused video');
      await A.call('dismissNotice');
      for (let i = 0; i < 6; i++) {
        const f = await A.makeFile(`v${i}.mp4`, SMALL_VIDEO, 40 + i, 'video/mp4');
        const ok = await A.call('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
        t.eq(ok, true, `unseen video ${i + 1} accepted`);
      }
      await B.wait("s.messages.filter(m => m.video && !m.transfer).length === 6", 20000, 'B has all 6');
      const f7 = await A.makeFile('v7.mp4', SMALL_VIDEO, 49, 'video/mp4');
      const r7 = await A.call('sendVideo', { uri: f7.uri, name: f7.name, type: f7.type, size: f7.size });
      t.eq(r7, false, '7th unseen video refused');
      t.eq((await A.state()).notice, 'You can have at most 6 unseen videos. Wait until your partner watches some.', 'notice text for the 7th video');
      t.eq((await A.state()).messages.filter((m) => m.video).length, 6, 'still 6 video bubbles on the sender');
      t.eq((await B.state()).unseenCount, 6, 'B badge 6');
      await B.call('setChatActive', true, true);
      await A.wait("s.messages.filter(m => m.video && m.status === 'seen').length === 6", 15000, 'A sees all 6 seen');
      const r8 = await A.call('sendVideo', { uri: f7.uri, name: f7.name, type: f7.type, size: f7.size });
      t.eq(r8, true, 'after they were seen a new video is accepted again');
    },
  },

  {
    name: 'media: video for an offline partner without cloud storage is refused with the right text, leaves no bubble and no file',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      const before = await A.send('mediaDirList');
      const f = await A.makeFile('off.mp4', SMALL_VIDEO, 60, 'video/mp4');
      const r = await A.call('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
      t.eq(r, false, 'sendVideo returns false');
      t.eq((await A.state()).notice, 'Your partner is offline and cloud storage is not configured yet.', 'notice text');
      t.eq((await A.state()).messages.filter((m) => m.video).length, 0, 'no video bubble left');
      const after = await A.send('mediaDirList');
      t.eq(after.length, before.length, 'the copy made for the chat was deleted again (no orphan file)');
      const [orig] = await A.fileInfo(f.uri);
      t.ok(orig.exists, "the person's own file is left untouched");
    },
  },

  {
    name: 'media: the direct channel breaks in the middle of a video: the receiver drops the half file, the sender gets the right notice',
    timeoutMs: 120000,
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const f = await A.makeFile('long.mp4', 24 * 1024 * 1024, 70, 'video/mp4');
      const run = await A.callDetached('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
      await B.wait("s.messages.some(m => m.transfer === 'receiving' && m.progress > 0.1)", 20000, 'transfer under way');
      await A.control('closeDataChannels');
      await B.control('closeDataChannels');
      const res = await A.waitResult(run, 60000);
      t.eq(res.value, false, 'sendVideo ends with false (no cloud storage to fall back on)');
      t.eq((await A.state()).notice, 'Your partner is offline and cloud storage is not configured yet.', 'sender notice');
      await B.wait("!s.messages.some(m => m.transfer) && s.messages.filter(m => m.video).length === 0", 10000, 'B bubble removed');
      const files = (await B.send('mediaDirList')).filter((x) => x.size > 0);
      t.eq(files.length, 0, 'B: no half-written video file stays on the phone');
      t.eq((await A.state()).messages.filter((m) => m.video).length, 0, 'A: no video bubble either');
      // the direct channel re-forms and the next video works
      await Promise.all([A.wait('s.p2pChannels >= 1', 40000, 'A channel back'), B.wait('s.p2pChannels >= 1', 40000, 'B channel back')]);
      const small = await A.makeFile('after.mp4', SMALL_VIDEO, 71, 'video/mp4');
      const ok = await A.call('sendVideo', { uri: small.uri, name: small.name, type: small.type, size: small.size });
      t.eq(ok, true, 'a new video works after the channel is back');
    },
  },

  {
    name: 'media: disk full while receiving a video: nothing half-written stays and the sender is not told it was "seen"',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      await B.send('fsFail', { afterBytes: 300 * 1024 });
      const f = await A.makeFile('full.mp4', 2 * 1024 * 1024, 80, 'video/mp4');
      await A.call('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
      await B.wait("s.notice === 'A video transfer was interrupted.'", 15000, 'B notice');
      t.eq((await B.state()).messages.filter((m) => m.video || m.transfer).length, 0, 'B: no video bubble (it is not "received")');
      t.eq((await B.send('mediaDirList')).filter((x) => x.size > 0).length, 0, 'B: the partial file is deleted');
      await sleep(1500);
      const mine = (await A.state()).messages.find((m) => m.id.startsWith('video-'));
      t.ok(!mine || mine.status !== 'seen', 'A: the video is not shown as seen', JSON.stringify(mine));
    },
  },

  {
    name: 'media: saving to the gallery — denied permission gives the right text; saving the partner photo tells the partner (both sides get a line)',
    async fn(t, X) {
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const p = photoDataUrl(30 * 1024, 90);
      const m = await sendPhoto(A, p.url);
      await B.wait(`h.msg(${JSON.stringify(m.id)})`, 8000, 'photo arrives');
      const theirs = (await B.state()).messages.find((x) => x.id === m.id);
      await B.perms({ mediaLibrary: false });
      await B.call('saveMedia', { id: theirs.id, sender: 'peer', imageUrl: p.url });
      t.eq((await B.state()).notice, 'Allow E-Browser to save to your photos in Settings.', 'denied permission: notice text');
      t.eq((await B.rec({ kinds: ['mediaLibrary.save'] })).length, 0, 'nothing was saved');
      await B.call('dismissNotice');
      await B.perms({ mediaLibrary: true });
      await B.call('saveMedia', { id: theirs.id, sender: 'peer', imageUrl: p.url });
      const saves = await B.rec({ kinds: ['mediaLibrary.save'] });
      t.eq(saves.length, 1, 'saved to the gallery once');
      t.ok(saves[0] && saves[0].a.size === p.bytes.length, 'the saved file has the size of the photo', JSON.stringify(saves[0]));
      await B.wait("s.messages.some(m => m.sender === 'system' && m.text.startsWith('📥 You saved a photo'))", 5000, 'B system line');
      await A.wait("s.messages.some(m => m.sender === 'system' && m.text === '📥 Your partner saved your photo')", 10000, 'A is told');
      t.ok(true, 'A is told "Your partner saved your photo"');
      // saving MY OWN photo tells nobody
      const nA = (await A.state()).messages.filter((x) => x.sender === 'system').length;
      await A.call('saveMedia', { id: m.id, sender: 'me', imageUrl: p.url });
      await sleep(1000);
      t.eq((await B.state()).messages.filter((x) => x.sender === 'system' && x.text.includes('saved your')).length, 0, 'saving my own photo notifies nobody');
      t.eq((await A.state()).messages.filter((x) => x.sender === 'system').length, nA, 'no extra line on the sender either');
    },
  },
];

module.exports = { scenarios };
