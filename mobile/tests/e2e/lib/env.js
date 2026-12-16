'use strict';
// Whole test environment: throwaway Postgres (54339) + real Next dev server (3200, distDir .next-e2e) + latency/fault proxy (3201)
// + local PeerServer (9300) + TCP proxy in front of it (9301). Always torn down by stop() (also on crash / Ctrl-C).
// Adapted from tests/transport/lib/env.js: own ports, own distDir, own snapshot dir (never touches the other harness's state).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startLocalPg, REPO } = require('./pg-local');
const { startBackend, getJson } = require('./backend');
const { FaultProxy } = require('./proxy');
const { startPeerServer, startProxy } = require('./peer-server');
const { startFakeR2 } = require('./fake-r2');
const { pickPort, killTree, sleep } = require('./util');
const pids = require('./pids');

const HERE = path.resolve(__dirname, '..');
const STATE = path.join(HERE, '.state');
const SNAP = path.join(STATE, 'snap');
const DIST = '.next-e2e';
// `next dev` rewrites tsconfig.json (adds .next-e2e/types, reformats) and may touch next-env.d.ts: put them back byte-exact.
const GUARDED = ['tsconfig.json', 'next-env.d.ts'];

function snapshotProjectFiles() {
  fs.mkdirSync(SNAP, { recursive: true });
  for (const f of GUARDED) {
    const dst = path.join(SNAP, f);
    const src = path.join(REPO, f);
    if (!fs.existsSync(dst) && fs.existsSync(src)) fs.copyFileSync(src, dst); // keep the OLDEST snapshot (a crashed run may have left a modified file)
  }
}
function restoreProjectFiles() {
  for (const f of GUARDED) {
    const src = path.join(SNAP, f);
    if (!fs.existsSync(src)) continue;
    const a = fs.readFileSync(src);
    const cur = path.join(REPO, f);
    if (!fs.existsSync(cur) || !a.equals(fs.readFileSync(cur))) fs.writeFileSync(cur, a);
  }
  fs.rmSync(SNAP, { recursive: true, force: true });
}

const live = new Set();
let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  const bye = async (sig) => {
    console.error(`\n[env] ${sig}: tearing down`);
    for (const stop of Array.from(live)) await stop().catch(() => {});
    process.exit(130);
  };
  process.on('SIGINT', () => bye('SIGINT'));
  process.on('SIGTERM', () => bye('SIGTERM'));
}

/** Verify that this backend can only be talking to our throwaway services. Throws (-> STOP) otherwise. */
async function assertSandboxed(pg, backend, { fakeR2 = null } = {}) {
  const st = (await getJson(`${backend.base}/api/status`)).json;
  const problems = [];
  if (!fakeR2) {
    if (!st || st.cloud.configured !== false) problems.push(`cloud.configured=${st && st.cloud.configured} (must be false: R2 would be live)`);
  } else {
    // --cloud mode: cloud storage is allowed ONLY if it is our local fake (it must have answered the backend's own ping)
    if (!st || st.cloud.configured !== true || st.cloud.ok !== true) problems.push(`cloud=${JSON.stringify(st && st.cloud)} (the local fake R2 must answer the ping)`);
    if (!fakeR2.count((l) => l.method === 'LIST' && l.via === 'auth')) problems.push('the local fake R2 never saw the backend ping: the backend talks to some other storage!');
  }
  if (!st || st.realtime !== false) problems.push(`realtime=${st && st.realtime} (must be false: Pusher would be live)`);
  if (!st || st.database !== true) problems.push(`database=${st && st.database} (must be true)`);
  const { rows } = await pg.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'ebtest' AND application_name <> 'eb-harness' AND backend_type = 'client backend'"
  );
  if (!rows[0].n) problems.push('the backend holds no connection to the local throwaway Postgres (it might be using another database!)');
  const cfg = (await getJson(`${backend.base}/api/config`)).json;
  const hosts = ((cfg && cfg.iceServers) || []).flatMap((s) => [].concat(s.urls));
  if (problems.length) throw new Error('SANDBOX CHECK FAILED - stopping: ' + problems.join('; '));
  return { status: st, backendConnections: rows[0].n, iceServers: hosts };
}

const CORE_FILE = path.join(STATE, 'core.json');

/**
 * log
 * attach  true: reuse the Postgres + Next dev server that `node dev-env.js` keeps running (read from .state/core.json); only the
 *         fault proxy, PeerServer and TCP proxy (cheap, and controlled by the test run) are started here.
 * coreOnly true: only Postgres + Next (used by dev-env.js)
 */
async function startEnv({ log = console.log, attach = false, coreOnly = false, cloud = false } = {}) {
  hookExit();
  const parts = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-e2e-phones-'));
  const stop = async () => {
    live.delete(stop);
    for (const p of parts.reverse()) await p().catch((e) => log('stop error: ' + (e && e.message)));
    parts.length = 0;
    for (let i = 0; i < 8; i++) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        if (!fs.existsSync(tmpRoot)) break;
      } catch {
        /* still locked */
      }
      await sleep(400);
    }
    if (!attach) {
      const nt = path.join(REPO, DIST);
      for (let i = 0; i < 8; i++) {
        try {
          fs.rmSync(nt, { recursive: true, force: true });
          if (!fs.existsSync(nt)) break;
        } catch {
          /* still locked */
        }
        await sleep(500);
      }
      log(`${fs.existsSync(nt) ? 'WARNING: ' + DIST + ' still exists' : DIST + ' removed'}; phone data dirs ${fs.existsSync(tmpRoot) ? 'STILL EXIST' : 'removed'}`);
      restoreProjectFiles();
      try {
        fs.rmSync(CORE_FILE, { force: true });
      } catch {
        /* ignore */
      }
      pids.clear();
    } else log(`phone data dirs ${fs.existsSync(tmpRoot) ? 'STILL EXIST' : 'removed'}`);
  };
  live.add(stop);
  try {
    const env = { tmpRoot };
    let backendPort;
    if (attach) {
      const core = JSON.parse(fs.readFileSync(CORE_FILE, 'utf8'));
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: core.pgUrl, max: 4, application_name: 'eb-harness' });
      parts.push(() => pool.end());
      env.pg = env.db = { url: core.pgUrl, query: (a, b) => pool.query(a, b), pool };
      env.backend = { base: core.backend, port: core.backendPort, readLog: () => fs.readFileSync(core.logFile, 'utf8') };
      backendPort = core.backendPort;
      env.sandbox = await assertSandboxed(env.pg, env.backend);
      log(`attached to ${core.backend} (Postgres ${core.pgUrl.replace(/:[^:@]*@/, ':***@')})`);
    } else {
      snapshotProjectFiles();
      pids.init({ tmpRoot, dist: DIST });
      log('starting throwaway Postgres ...');
      const pg = await startLocalPg({ log, port: await pickPort(54339) });
      parts.push(() => pg.stop());
      pids.set({ pgRoot: pg.root, pgPort: pg.port });
      log(`  Postgres up on 127.0.0.1:${pg.port}, tables: ${pg.tables.join(', ')}`);
      env.pg = env.db = pg;

      let r2Env = {};
      if (cloud) {
        env.r2 = await startFakeR2({ port: await pickPort(9400), bucket: 'e2e-bucket' });
        parts.push(() => env.r2.close());
        r2Env = { R2_ACCOUNT_ID: 'e2e-account', R2_ACCESS_KEY_ID: 'e2e-key', R2_SECRET_ACCESS_KEY: 'e2e-secret', R2_BUCKET: env.r2.bucket, R2_ENDPOINT: env.r2.url };
        log(`  fake R2 (cloud storage) on ${env.r2.url}, bucket ${env.r2.bucket}`);
      }
      backendPort = await pickPort(3200);
      log(`starting real Next dev server on ${backendPort} (distDir ${DIST}; first compile can take a while) ...`);
      const backend = await startBackend({ port: backendPort, databaseUrl: pg.url, tag: 'e2e', extraEnv: { NEXT_DIST_DIR: DIST, ...r2Env }, log });
      parts.push(() => backend.stop());
      pids.set({ backendPid: backend.pid, backendPort });
      env.backend = backend;
      env.sandbox = await assertSandboxed(pg, backend, { fakeR2: env.r2 || null });
      log(`  sandbox OK: ${JSON.stringify(env.sandbox.status)} (backend holds ${env.sandbox.backendConnections} connection(s) to the local DB)`);
      fs.mkdirSync(STATE, { recursive: true });
      fs.writeFileSync(CORE_FILE, JSON.stringify({ pgUrl: pg.url, backend: backend.base, backendPort, logFile: backend.logFile }));
    }
    if (!coreOnly) {
      const proxy = new FaultProxy({ listenPort: await pickPort(3201), targetPort: backendPort });
      await proxy.start();
      parts.push(() => proxy.stop());
      env.proxy = proxy;
      log(`  fault proxy on ${proxy.url} -> 127.0.0.1:${backendPort}`);

      env.peerServer = await startPeerServer({ port: await pickPort(9300) });
      parts.push(() => env.peerServer.close());
      env.peerTcp = await startProxy(env.peerServer.port, await pickPort(env.peerServer.port + 1));
      parts.push(() => env.peerTcp.close());
      env.peer = { host: '127.0.0.1', port: env.peerTcp.port, secure: 'false' };
      log(`  PeerServer on 127.0.0.1:${env.peerServer.port}, phones reach it through the TCP proxy on ${env.peerTcp.port}`);
    }
    env.stop = stop;
    return env;
  } catch (e) {
    await stop();
    throw e;
  }
}

module.exports = { CORE_FILE, startEnv, assertSandboxed, restoreProjectFiles, snapshotProjectFiles, DIST, STATE, SNAP };
