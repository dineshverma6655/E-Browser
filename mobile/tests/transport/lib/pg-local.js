'use strict';
// Throwaway local PostgreSQL (real Windows binaries via the `embedded-postgres` package) for the tests.
// Nothing here ever talks to a real database: the cluster lives in a temp dir on 127.0.0.1 and is deleted on stop.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client, Pool } = require('pg');
const { pickPort, sleep } = require('./util');

const REPO = path.resolve(__dirname, '..', '..', '..', '..'); // d:\E-Browser
const MIGRATIONS = [
  path.join(REPO, 'prisma', 'migrations', '20261124000000_init', 'migration.sql'),
  path.join(REPO, 'prisma', 'migrations', '20261128000000_serverless_state', 'migration.sql'),
];
const PASSWORD = 'ebtest-local-only';
const DB = 'ebtest';

async function rmDir(dir) {
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch {
      /* postgres may still be releasing files */
    }
    await sleep(400);
  }
  return !fs.existsSync(dir);
}

async function startLocalPg({ port, log = () => {} } = {}) {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-transport-pg-'));
  const dataDir = path.join(root, 'data');
  const p = port || (await pickPort(54329));
  const pgLog = [];
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port: p,
    user: 'postgres',
    password: PASSWORD,
    authMethod: 'password',
    initdbFlags: ['--encoding=UTF8', '--locale=C'], // Windows would default to WIN1252; real (Supabase) databases are UTF8
    persistent: true,
    postgresFlags: ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off', '-c', 'max_connections=200'],
    onLog: (m) => pgLog.push(String(m)),
    onError: (m) => pgLog.push('ERR ' + String(m)),
  });
  let started = false;
  const stop = async () => {
    try {
      await pool.end().catch(() => {});
    } catch {
      /* ignore */
    }
    if (started) {
      try {
        await pg.stop();
      } catch (e) {
        log('pg.stop failed: ' + (e && e.message));
      }
      started = false;
    }
    await sleep(500);
    const gone = await rmDir(root);
    log(gone ? `local Postgres stopped, temp dir removed (${root})` : `WARNING: could not remove ${root}`);
    return gone;
  };
  let pool;
  try {
    await pg.initialise();
    await pg.start();
    started = true;
    await pg.createDatabase(DB);
    const url = `postgresql://postgres:${PASSWORD}@127.0.0.1:${p}/${DB}`;
    const c = new Client({ connectionString: url, application_name: 'eb-harness' });
    await c.connect();
    for (const f of MIGRATIONS) await c.query(fs.readFileSync(f, 'utf8'));
    const enc = await c.query('SHOW server_encoding');
    if (enc.rows[0].server_encoding !== 'UTF8') throw new Error('database encoding is ' + enc.rows[0].server_encoding);
    const { rows } = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1");
    await c.end();
    pool = new Pool({ connectionString: url, max: 4, application_name: 'eb-harness' });
    return { url, port: p, root, tables: rows.map((r) => r.table_name), pool, query: (t, v) => pool.query(t, v), stop, pgLog };
  } catch (e) {
    await stop().catch(() => {});
    e.pgLog = pgLog.slice(-20);
    throw e;
  }
}

module.exports = { startLocalPg, MIGRATIONS, REPO };
