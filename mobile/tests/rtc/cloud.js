'use strict';
// Protocol-compatibility check against the REAL public PeerServer cloud (0.peerjs.com:443, wss) - the same public service the web
// app uses. Scenarios (a) and (g) only, unique random ids, a handful of messages. Nothing here touches any user data.
//   node cloud.js [--out results/cloud.json]
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { installWsSpy, record } = require('./lib/harness');

const args = process.argv.slice(2);
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const out = { host: '0.peerjs.com', port: 443, secure: true, checks: [], metrics: {}, status: 'PASS' };
  const check = (name, pass, detail = '') => {
    out.checks.push({ name, pass: !!pass, detail: String(detail) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`);
    if (!pass) out.status = 'FAIL';
  };
  // 0. reachability (plain HTTPS GET of the server's banner)
  try {
    const t = Date.now();
    const r = await fetch('https://0.peerjs.com/', { signal: AbortSignal.timeout(8000) });
    const body = await r.text();
    out.metrics.https_banner = `${r.status} ${body.slice(0, 80)} (${Date.now() - t} ms)`;
    check('0.peerjs.com reachable over HTTPS', r.status === 200, out.metrics.https_banner);
  } catch (e) {
    out.status = 'BLOCKED';
    out.error = String(e && e.message);
    console.log('BLOCKED: cannot reach https://0.peerjs.com/ :', out.error);
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
    }
    process.exit(3);
  }

  delete process.env.EXPO_PUBLIC_PEER_HOST;
  delete process.env.EXPO_PUBLIC_PEER_PORT;
  delete process.env.EXPO_PUBLIC_PEER_SECURE;
  const wsLog = installWsSpy();
  const App = require('./dist/app.cjs');
  const rid = () => 'rtctest-' + crypto.randomBytes(8).toString('hex');
  const warn = [];
  const origWarn = console.warn;
  console.warn = (...a) => warn.push(a.join(' '));

  const mk = (id) => {
    const peer = new App.Peer(id, { config: { iceServers: [], iceCandidatePoolSize: 4 } });
    const rec = record(peer, ['open', 'disconnected', 'error', 'close']);
    const errors = [];
    peer.on('error', (e) => errors.push(e));
    return { peer, rec, errors, id };
  };
  const waitFor = async (fn, ms) => {
    const t = Date.now();
    while (!fn()) {
      if (Date.now() - t > ms) return -1;
      await sleep(25);
    }
    return Date.now() - t;
  };

  const idA = rid();
  const idB = rid();
  const t0 = Date.now();
  const A = mk(idA);
  const B = mk(idB);
  const tA = await waitFor(() => A.peer.open, 15000);
  const tB = await waitFor(() => B.peer.open, 15000);
  out.metrics.time_to_open_A = tA + ' ms';
  out.metrics.time_to_open_B = tB + ' ms';
  check('(a) both Peers open against the real cloud', tA >= 0 && tB >= 0, `A=${tA} ms B=${tB} ms`);
  const wA = wsLog.find((l) => l.id === idA && l.dir === 'new');
  check('(a) URL = wss://0.peerjs.com:443/peerjs?key=peerjs&id=..&token=..&version=1.5.5', wA && /^wss:\/\/0\.peerjs\.com:443\/peerjs\?key=peerjs&id=rtctest-[0-9a-f]{16}&token=[a-z0-9]+&version=1\.5\.5$/.test(wA.url), wA && wA.url.replace(/token=[a-z0-9]+/, 'token=<redacted>'));
  const inA = wsLog.filter((l) => l.id === idA && l.dir === 'in').map((l) => l.type);
  check('(a) first server message is OPEN', inA[0] === 'OPEN', inA.join(','));
  check("(a) Peer 'open' payload is the id", A.rec.first('open') && A.rec.first('open').a[0] === idA);

  // (g) peer-unavailable via EXPIRE: one data connection offer to an id nobody owns (one OFFER + a few candidates)
  const ghost = rid();
  const tg = Date.now();
  const dc = A.peer.connect(ghost, { reliable: true });
  const tErr = await waitFor(() => A.errors.some((e) => e.type === 'peer-unavailable'), 20000);
  out.metrics.time_to_EXPIRE_error = tErr + ' ms';
  check('(g) connect() to a non-existent id -> Peer error type peer-unavailable', tErr >= 0, `after ${tErr} ms (local server: ~5 s)`);
  const exp = wsLog.filter((l) => l.id === idA && l.dir === 'in' && l.type === 'EXPIRE');
  check('(g) the cloud delivered an EXPIRE message whose src is the ghost id', exp.length >= 1 && exp[0].src === ghost, JSON.stringify(exp.map((e) => e.src)));
  // OBSERVED (real cloud != local peer package): EXPIRE comes back within ~0.3 s (local server: 5 s) and the cloud then closes the
  // dialer's WebSocket (code 1000), so the Peer reports 'disconnected' right after 'peer-unavailable'.
  const tDisc = await waitFor(() => A.rec.count('disconnected') >= 1, 3000);
  out.metrics.cloud_closes_dialers_socket_after_EXPIRE = tDisc >= 0 ? 'yes' : 'no';
  const closeEv = wsLog.find((l) => l.id === idA && l.dir === 'close');
  out.metrics.close_code_and_delay = closeEv ? `code ${closeEv.code}, ${closeEv.t - tg} ms after connect()` : 'none';
  if (A.peer.disconnected) {
    const opens = A.rec.count('open');
    const tr = Date.now();
    A.peer.reconnect();
    const tOpen = await waitFor(() => A.rec.count('open') > opens, 10000);
    out.metrics.reconnect_to_open_on_cloud = tOpen + ' ms';
    check("(h-like) peer.reconnect() after the cloud dropped the socket -> 'open' again", tOpen >= 0 && A.peer.open, `${tOpen} ms`);
    const realOpen = wsLog.filter((l) => l.id === idA && l.seq === 2 && l.dir === 'in' && l.type === 'OPEN').length;
    out.metrics.reconnect_open_was = realOpen ? 'real OPEN from the cloud' : 'synthetic (1 s quiet-socket timer)';
  } else check('Peer A still open afterwards', A.peer.open && !A.peer.destroyed);
  dc.close();
  const offers = wsLog.filter((l) => l.id === idA && l.dir === 'out' && (l.type === 'OFFER' || l.type === 'CANDIDATE')).length;
  out.metrics.signalling_messages_sent_by_A = offers;
  A.peer.destroy();
  B.peer.destroy();
  await sleep(500);
  console.warn = origWarn;
  out.metrics.total_wall = Date.now() - t0 + ' ms';
  out.warnings = warn.slice(0, 10);
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  }
  console.log(out.status, JSON.stringify(out.metrics));
  process.exit(out.status === 'PASS' ? 0 : 1);
})().catch((e) => {
  console.error('cloud check crashed', e);
  process.exit(2);
});
