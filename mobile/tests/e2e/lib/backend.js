'use strict';
// Spawns the REAL Next.js dev server (d:\E-Browser) against the throwaway database. Never reads the real .env itself:
// every variable that could point at a real service is overridden with a local / empty value in the child's environment
// (process env wins over .env files in Next).
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { REPO } = require('./pg-local');
const { killTree, sleep } = require('./util');

const NEXT_BIN = path.join(REPO, 'node_modules', 'next', 'dist', 'bin', 'next');
const LOGS = path.resolve(__dirname, '..', 'logs');

function getJson(url, ms = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, timeout: ms }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(b) });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, text: b });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Everything that could connect to something real is forced to a local value / empty string (empty disables R2, Pusher, TURN).
function sandboxEnv(databaseUrl, extra = {}) {
  const env = { ...process.env };
  Object.assign(env, {
    DATABASE_URL: databaseUrl,
    DATABASE_SSL: 'false',
    NEXT_DIST_DIR: '.next-e2e',
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: '',
    R2_ALLOWED_ORIGINS: '',
    PUSHER_APP_ID: '',
    PUSHER_SECRET: '',
    NEXT_PUBLIC_PUSHER_KEY: '',
    NEXT_PUBLIC_PUSHER_CLUSTER: '',
    CF_TURN_KEY_ID: '',
    CF_TURN_API_TOKEN: '',
    METERED_APP: '',
    METERED_API_KEY: '',
    VAPID_PUBLIC_KEY: '',
    VAPID_PRIVATE_KEY: '',
    VAPID_SUBJECT: '',
    APK_URL: process.env.EB_E2E_APK_URL || '', // only the apk route test sets this
    APK_R2_KEY: '',
    TURN_URL: '',
    TURN_USERNAME: '',
    TURN_CREDENTIAL: '',
    NEXT_PUBLIC_TURN_URL: '',
    NEXT_PUBLIC_TURN_USERNAME: '',
    NEXT_PUBLIC_TURN_CREDENTIAL: '',
    NEXT_PUBLIC_STUN_SERVERS: 'stun:127.0.0.1:9',
    NEXT_TELEMETRY_DISABLED: '1',
    ...extra,
  });
  return env;
}

async function startBackend({ port, databaseUrl, tag = 'main', extraEnv = {}, log = () => {}, readyTimeoutMs = 180000 }) {
  fs.mkdirSync(LOGS, { recursive: true });
  const logFile = path.join(LOGS, `backend-${tag}.log`);
  const out = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [NEXT_BIN, 'dev', '-p', String(port)], {
    cwd: REPO,
    env: sandboxEnv(databaseUrl, extraEnv),
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  let exited = null;
  child.on('exit', (code) => (exited = code));
  const stop = async () => {
    if (child.pid) killTree(child.pid);
    await sleep(500);
    try {
      fs.closeSync(out);
    } catch {
      /* closed */
    }
  };
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  try {
    for (;;) {
      if (exited !== null) throw new Error(`next dev exited with code ${exited}; see ${logFile}`);
      if (Date.now() - t0 > readyTimeoutMs) throw new Error(`next dev not ready after ${readyTimeoutMs}ms; see ${logFile}`);
      try {
        const r = await getJson(`${base}/api/status`, 60000);
        if (r.status === 200 && r.json) {
          log(`backend ready on ${base} after ${Date.now() - t0} ms`);
          return { base, port, pid: child.pid, logFile, status: r.json, stop, readLog: () => fs.readFileSync(logFile, 'utf8') };
        }
      } catch {
        /* not up yet */
      }
      await sleep(1000);
    }
  } catch (e) {
    await stop();
    throw e;
  }
}

module.exports = { startBackend, getJson, sandboxEnv };
