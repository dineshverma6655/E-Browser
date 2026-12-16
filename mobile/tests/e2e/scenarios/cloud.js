'use strict';
// The CLOUD route of photos and videos, as it runs in production (Cloudflare R2), against a local FAKE of R2 (lib/fake-r2.js):
// phone -> /api/rt media-upload-url -> presigned PUT -> chat-message {media} -> server HEAD -> partner presigned GET -> server DELETE once seen.
// Only runs with `node run.js --cloud` (the normal run has cloud storage switched off on purpose).
const crypto = require('crypto');
const { mkPair, photoDataUrl, db, sleep } = require('../lib/flows');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const imageOf = (s, id) => (s.messages.find((m) => m.id === id) || {}).image;

async function sendPhoto(A, url) {
  const before = new Set((await A.state()).messages.map((m) => m.id));
  await A.call('sendPhoto', url);
  return (await A.state()).messages.find((x) => !before.has(x.id) && x.id.startsWith('photo-'));
}
// the JPEG bytes inside a data URL
const bytesOf = (dataUrl) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
async function untilKeys(R2, n, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (R2.keys().length === n) return true;
    await sleep(250);
  }
  return R2.keys().length === n;
}

const scenarios = [
  {
    name: 'cloud: a photo above the direct limit (300 KB, 1.2 MB) goes to storage with a presigned PUT, the partner downloads it, storage is empty again once it was seen',
    async fn(t, X) {
      const R2 = X.r2;
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      for (const [kb, seed] of [[300, 41], [1200, 42]]) {
        const p = photoDataUrl(kb * 1024, seed);
        const since = Date.now();
        const m = await sendPhoto(A, p.url);
        await B.wait(`h.msg(${JSON.stringify(m.id)}) && !h.msg(${JSON.stringify(m.id)}).transfer`, 30000, `${kb} KB photo arrives`);
        const got = imageOf(await B.state(), m.id);
        t.ok(got && got.kind === 'file' && got.exists, `${kb} KB: the partner holds a downloaded FILE (it came from storage, not inline)`, JSON.stringify(got));
        const [info] = await B.fileInfo(got.uri);
        t.eq(info.sha256, sha256(bytesOf(p.url)), `${kb} KB: the downloaded file is byte-identical to what was sent`);
        const puts = R2.log.filter((l) => l.method === 'PUT' && l.t >= since);
        t.eq(puts.length, 1, `${kb} KB: exactly ONE upload to storage`);
        t.ok(puts[0] && puts[0].via === 'presigned' && puts[0].status === 200 && puts[0].bytes === bytesOf(p.url).length, `${kb} KB: it was a presigned PUT, 200, of the full size`, JSON.stringify(puts[0]));
        t.ok(X.proxy.count((l) => l.event === 'media-upload-url', since) >= 1, `${kb} KB: the app asked the server for an upload link`);
        t.ok(R2.log.some((l) => l.method === 'GET' && l.via === 'presigned' && l.status === 200 && l.t >= since), `${kb} KB: the partner fetched it with a presigned GET`);
        await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 20000, `${kb} KB seen`);
        t.ok(await untilKeys(R2, 0), `${kb} KB: seen -> the object was deleted from storage`, R2.keys());
      }
      for (let i = 0; i < 30 && (await db.pendingBetween(X, A.myId, B.myId)) > 0; i++) await sleep(250);
      t.eq(await db.pendingBetween(X, A.myId, B.myId), 0, 'server queue empty');
    },
  },

  {
    name: 'cloud: a photo for an offline partner waits in storage and arrives once after the restart; storage is cleaned when seen',
    async fn(t, X) {
      const R2 = X.r2;
      const { A, B } = await mkPair(X, { p2p: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      const p = photoDataUrl(400 * 1024, 51);
      const m = await sendPhoto(A, p.url);
      t.ok(await untilKeys(R2, 1), 'the photo is in storage while B is away', R2.keys());
      t.eq(await db.pendingCount(X, B.myId), 1, 'and queued once for B on the server');
      await B.start();
      await B.wait(`h.msg(${JSON.stringify(m.id)}) && !h.msg(${JSON.stringify(m.id)}).transfer`, 30000, 'photo arrives after the restart');
      await sleep(1000);
      const sb = await B.state();
      t.eq(sb.messages.filter((x) => x.id === m.id).length, 1, 'exactly one bubble');
      const got = imageOf(sb, m.id);
      const [info] = await B.fileInfo(got.uri);
      t.eq(info.sha256, sha256(bytesOf(p.url)), 'photo byte-identical');
      await B.call('setChatActive', true, true);
      await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 20000, 'A sees it seen');
      t.ok(await untilKeys(R2, 0), 'seen -> deleted from storage', R2.keys());
    },
  },

  {
    name: 'cloud: a video (3 MB) for an offline partner goes through storage, arrives bit-exact with rising progress, storage cleaned when seen',
    async fn(t, X) {
      const R2 = X.r2;
      const { A, B } = await mkPair(X, { p2p: true });
      await B.kill();
      await db.markGone(X, B.myId);
      await A.wait('s.isPartnerOnline === false', 20000, 'A sees B gone');
      const f = await A.makeFile('clip.mp4', 3 * 1024 * 1024, 9, 'video/mp4');
      const since = Date.now();
      const ok = await A.call('sendVideo', { uri: f.uri, name: f.name, type: f.type, size: f.size });
      t.eq(ok, true, 'sendVideo resolves true (cloud is available)');
      t.ok(await untilKeys(R2, 1, 30000), 'the video is in storage', R2.keys());
      const put = R2.log.find((l) => l.method === 'PUT' && l.t >= since);
      t.ok(put && put.via === 'presigned' && put.bytes === f.size, 'presigned PUT of the full file size', JSON.stringify(put));
      const mine = (await A.state()).messages.find((m) => m.id.startsWith('video-'));
      t.ok(mine && !mine.transfer, 'sender: transfer finished', JSON.stringify(mine));
      await B.start();
      await B.wait(`h.msg(${JSON.stringify(mine.id)}) && h.msg(${JSON.stringify(mine.id)}).video && !h.msg(${JSON.stringify(mine.id)}).transfer`, 40000, 'video arrives');
      const theirs = (await B.state()).messages.find((m) => m.id === mine.id);
      const [info] = await B.fileInfo(theirs.video.uri);
      t.ok(info.exists && info.size === f.size && info.sha256 === f.sha256, 'B: size and sha256 identical to the sender file', JSON.stringify(info));
      await B.call('setChatActive', true, true);
      await A.wait(`h.msg(${JSON.stringify(mine.id)}).status === 'seen'`, 20000, 'video seen');
      t.ok(await untilKeys(R2, 0), 'seen -> deleted from storage', R2.keys());
    },
  },

  {
    name: 'cloud: storage refuses the upload (403) -> the photo still reaches the partner through the database relay',
    async fn(t, X) {
      const R2 = X.r2;
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      R2.mode.putStatus = 403;
      try {
        const p = photoDataUrl(300 * 1024, 61);
        const m = await sendPhoto(A, p.url);
        await B.wait(`h.msg(${JSON.stringify(m.id)}) && !h.msg(${JSON.stringify(m.id)}).transfer`, 30000, 'photo arrives anyway');
        const got = imageOf(await B.state(), m.id);
        t.ok(got && (got.kind === 'data' ? got.sha === sha256(p.url) : got.exists), 'photo intact via the relay', JSON.stringify(got));
        t.ok(R2.log.some((l) => l.method === 'PUT' && l.status === 403), 'the upload really was refused');
        t.eq(R2.keys().length, 0, 'nothing was stored');
        await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 20000, 'seen');
      } finally {
        R2.mode.putStatus = 0;
      }
    },
  },

  {
    name: 'cloud: storage download fails at first (500) and recovers -> the partner retries by itself and the photo arrives',
    async fn(t, X) {
      const R2 = X.r2;
      const { A, B } = await mkPair(X, { p2p: true, chat: true });
      const p = photoDataUrl(300 * 1024, 71);
      R2.mode.getStatus = 500;
      let m;
      try {
        m = await sendPhoto(A, p.url);
        await B.wait(`h.msg(${JSON.stringify(m.id)})`, 20000, 'the receiving bubble appears');
        await sleep(2500);
      } finally {
        R2.mode.getStatus = 0; // storage is back before the retry (4 s after the first failure)
      }
      await B.wait(`h.msg(${JSON.stringify(m.id)}) && !h.msg(${JSON.stringify(m.id)}).transfer`, 30000, 'photo arrives after the retry');
      const got = imageOf(await B.state(), m.id);
      t.ok(got && got.exists, 'photo downloaded after the retry', JSON.stringify(got));
      t.ok(R2.log.filter((l) => l.method === 'GET' && l.status === 500).length >= 1, 'a download really failed first');
      await A.wait(`h.msg(${JSON.stringify(m.id)}).status === 'seen'`, 20000, 'seen');
      t.ok(await untilKeys(R2, 0), 'seen -> deleted from storage', R2.keys());
    },
  },
];

module.exports = { scenarios };
