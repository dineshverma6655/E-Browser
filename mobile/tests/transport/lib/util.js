'use strict';
// Small helpers shared by the whole harness.
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => performance.now();

function stats(values) {
  const v = values.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
  if (!v.length) return { n: 0, min: null, p50: null, p90: null, max: null, mean: null };
  const pick = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
  const sum = v.reduce((a, b) => a + b, 0);
  const r = (x) => Math.round(x);
  return { n: v.length, min: r(v[0]), p50: r(pick(50)), p90: r(pick(90)), max: r(v[v.length - 1]), mean: r(sum / v.length) };
}
const fmtStats = (s) => (s && s.n ? `n=${s.n} p50=${s.p50}ms p90=${s.p90}ms max=${s.max}ms` : 'n=0');

function tryListen(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}
async function portFree(port) {
  return (await tryListen(port, '127.0.0.1')) && (await tryListen(port, '0.0.0.0'));
}
async function pickPort(preferred) {
  for (let p = preferred; p < preferred + 200; p++) if (await portFree(p)) return p;
  throw new Error(`no free port near ${preferred}`);
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
}

const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rnd = (len, alphabet) => Array.from({ length: len }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
// Same shape as the app (hooks/usePermanentP2P.ts createIdentity)
const genIdentity = () => ({ id: `P2P-${rnd(6, ID_ALPHABET)}`, secret: rnd(40, 'abcdefghijklmnopqrstuvwxyz0123456789') });

// Poll `cond` until it returns a truthy value, or throw after `ms`.
async function until(cond, ms, label, every = 15) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout after ${ms}ms waiting for: ${label}`);
    await sleep(every);
  }
}

module.exports = { sleep, nowMs, stats, fmtStats, pickPort, portFree, killTree, genIdentity, until, rnd };
