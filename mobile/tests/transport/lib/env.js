'use strict';
// Whole test environment: throwaway Postgres + real Next dev server + fault proxy. Always torn down by stop() (also on crash / Ctrl-C).
const fs = require('fs');
const path = require('path');
const { startLocalPg } = require('./pg-local');
const { startBackend, getJson } = require('./backend');
const { FaultProxy } = require('./proxy');
const { pickPort, killTree, sleep } = require('./util');
const { REPO } = require('./pg-local');

const STATE = path.resolve(__dirname, '..', '.state');
const STATE_FILE = path.join(STATE, 'env.json');
const SNAP = path.join(STATE, 'snap');
// `next dev` rewrites tsconfig.json (adds .next-test/types, reformats). Those files belong to the project: put them back byte-exact.
const GUARDED = ['tsconfig.json', 'next-env.d.ts'];
function snapshotProjectFiles() {
  fs.mkdirSync(SNAP, { recursive: true });
  for (const f of GUARDED) {
    const dst = path.join(SNAP, f);
    if (!fs.existsSync(dst)) fs.copyFileSync(path.join(REPO, f), dst); // keep the OLDEST snapshot (a crashed run may have left a modified file)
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

const live = new Set(); // things to stop at process exit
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
async function assertSandboxed(pg, backend) {
  const st = (await getJson(`${backend.base}/api/status`)).json;
  const problems = [];
  if (!st || st.cloud.configured !== false) problems.push(`cloud.configured=${st && st.cloud.configured} (must be false: R2 would be live)`);
  if (!st || st.realtime !== false) problems.push(`realtime=${st && st.realtime} (must be false: Pusher would be live)`);
  if (!st || st.database !== true) problems.push(`database=${st && st.database} (must be true)`);
  // Proof the backend's DB is OUR cluster: it must hold a connection to it (the /api/status call just ran SELECT 1).
  const { rows } = await pg.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'ebtest' AND application_name <> 'eb-harness' AND backend_type = 'client backend'"
  );
  if (!rows[0].n) problems.push('the backend holds no connection to the local throwaway Postgres (it might be using another database!)');
  if (problems.length) throw new Error('SANDBOX CHECK FAILED - stopping: ' + problems.join('; '));
  return { status: st, backendConnections: rows[0].n };
}

async function startEnv({ apkUrl = '', backendTag = 'main', log = console.log, withBackend = true } = {}) {
  hookExit();
  const parts = [];
  const stop = async () => {
    live.delete(stop);
    for (const p of parts.reverse()) await p().catch((e) => log('stop error: ' + (e && e.message)));
    try {
      fs.rmSync(STATE_FILE, { force: true });
    } catch {
      /* ignore */
    }
    const nt = path.join(REPO, '.next-test');
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(nt, { recursive: true, force: true });
        if (!fs.existsSync(nt)) break;
      } catch {
        /* still locked */
      }
      await sleep(500);
    }
    log(fs.existsSync(nt) ? 'WARNING: .next-test still exists' : '.next-test removed');
    restoreProjectFiles();
  };
  live.add(stop);
  try {
    snapshotProjectFiles();
    log('starting throwaway Postgres ...');
    const pg = await startLocalPg({ log });
    parts.push(() => pg.stop());
    log(`  Postgres up on 127.0.0.1:${pg.port}, tables: ${pg.tables.join(', ')}`);
    const env = { pg, db: pg };
    if (withBackend) {
      const port = await pickPort(3100);
      log(`starting real Next dev server on ${port} (first compile can take a while) ...`);
      const backend = await startBackend({ port, databaseUrl: pg.url, tag: backendTag, extraEnv: { APK_URL: apkUrl }, log });
      parts.push(() => backend.stop());
      env.backend = backend;
      env.sandbox = await assertSandboxed(pg, backend);
      log(`  sandbox OK: ${JSON.stringify(env.sandbox.status)} (backend holds ${env.sandbox.backendConnections} connection(s) to the local DB)`);
      const proxy = new FaultProxy({ listenPort: await pickPort(port + 1), targetPort: port });
      await proxy.start();
      parts.push(() => proxy.stop());
      env.proxy = proxy;
      log(`  fault proxy on ${proxy.url} -> 127.0.0.1:${port}`);
    }
    env.stop = stop;
    fs.mkdirSync(STATE, { recursive: true });
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ pgUrl: pg.url, pgPort: pg.port, backend: env.backend && env.backend.base, proxy: env.proxy && env.proxy.url, pid: process.pid, backendPid: env.backend && env.backend.pid })
    );
    return env;
  } catch (e) {
    await stop();
    throw e;
  }
}

module.exports = { startEnv, assertSandboxed, STATE_FILE, restoreProjectFiles, snapshotProjectFiles };
