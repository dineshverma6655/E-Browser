'use strict';
// Backend + transport test runner.
//   node run.js                    full suite (fresh throwaway Postgres + real Next dev server, torn down at the end)
//   node run.js --only <text>      only scenarios whose name contains <text> (case-insensitive; comma = several)
//   node run.js --skip-slow        skip scenarios that take > ~40 s (idle 60 s, blackouts, silent presence drop, 40 s ring timeout)
//   node run.js --attach           use the environment started by `node dev-env.js` (fast iteration)
//   node run.js --no-apk           do not restart the dev server with APK_URL set
const fs = require('fs');
const path = require('path');
const { startEnv, STATE_FILE } = require('./lib/env');
const { Phone } = require('./lib/phone');
const { FaultProxy } = require('./lib/proxy');
const { T } = require('./lib/t');
const { sleep, fmtStats } = require('./lib/util');
const { cleanBuild } = require('./lib/bundle');
const core = require('./scenarios/core');
const net = require('./scenarios/network');
const apk = require('./scenarios/apk');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : null;
};
const only = (opt('--only') || '').toLowerCase().split(',').filter(Boolean);
const PROFILES = { ...net.PROFILES, 'proxy-clean': {} };

function makeEnv(base, profileName) {
  const phones = [];
  const useProxy = profileName !== 'direct';
  const api = useProxy ? base.proxy.url : base.backend.base;
  const env = {
    ...base,
    profileName,
    api,
    scale: net.SCALE[profileName] || 1,
    phones,
    async phone(name, opts) {
      const p = await Phone.create(`${name}`, api, opts);
      phones.push(p);
      return p;
    },
    stopPhones() {
      phones.forEach((p) => p.stop());
    },
  };
  return env;
}

async function runOne(spec, base, results) {
  const profileName = spec.profile || 'direct';
  const t = new T(spec.name);
  const env = makeEnv(base, profileName);
  if (profileName !== 'direct') {
    base.proxy.reset();
    base.proxy.setProfile(PROFILES[profileName]);
  }
  const t0 = Date.now();
  process.stdout.write(`> ${spec.name} ... `);
  let error = null;
  try {
    await Promise.race([
      spec.fn(t, env),
      sleep((spec.timeoutMs || 300000)).then(() => {
        throw new Error(`scenario timeout (${(spec.timeoutMs || 300000) / 1000}s)`);
      }),
    ]);
  } catch (e) {
    error = e;
    t.ok(false, `scenario aborted: ${e && e.message}`, e && e.stack && e.stack.split('\n').slice(0, 4).join(' | '));
  } finally {
    env.stopPhones();
    if (profileName !== 'direct') base.proxy.reset();
  }
  const secs = (Date.now() - t0) / 1000;
  const status = t.failures.length ? (error ? 'ERROR' : 'FAIL') : t.warns.length ? 'PASS*' : 'PASS';
  console.log(`${status} (${secs.toFixed(1)}s)`);
  results.push({ name: spec.name, profile: profileName, status, secs, checks: t.checks, metrics: t.metrics, notes: t.notes, warns: t.warns });
  await sleep(1200); // let in-flight long polls of the finished phones end
}

function scanLog(base) {
  let log = '';
  try {
    log = base.backend.readLog();
  } catch {
    return { errors: [], lines: 0 };
  }
  const lines = log.split(/\r?\n/);
  const errors = lines.filter((l) => /rt [a-z-]+ failed|unhandled|UnhandledPromise|TypeError|ReferenceError|ECONNRESET|pg idle client error|background task failed|event queue failed|⨯|error -/i.test(l));
  return { errors: errors.slice(0, 15), lines: lines.length, statusLines: lines.filter((l) => / (POST|GET) \/api\//.test(l)).length, slow: lines.filter((l) => /POST \/api\/rt 5\d\d/.test(l)).length };
}

function table(rows, cols) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (r) => cols.map((c, i) => String(r[c]).padEnd(w[i])).join('  ');
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), w.map((x) => '-'.repeat(x)).join('  '), ...rows.map(line)].join('\n');
}

// A rejected promise inside the app code (RtSocket) must not kill the run (and skip the teardown): log it, count it, report it.
const unhandled = [];
process.on('unhandledRejection', (e) => {
  unhandled.push(String((e && e.stack) || e).split('\n').slice(0, 4).join(' | '));
  console.error('UNHANDLED REJECTION:', unhandled[unhandled.length - 1]);
});
let teardown = null;
process.on('uncaughtException', async (e) => {
  console.error('UNCAUGHT EXCEPTION:', e && e.stack);
  if (teardown) await teardown().catch(() => {});
  process.exit(3);
});

(async () => {
  const startedAt = Date.now();
  const results = [];
  let base;
  let ownsEnv = true;
  const log = (m) => console.log(m);
  try {
    if (flag('--attach')) {
      const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const { Pool } = require('pg');
      const pool = new Pool({ connectionString: st.pgUrl, max: 4, application_name: 'eb-harness' });
      const proxy = { url: st.proxy, ...Object.fromEntries([]) };
      // attach: proxy control lives in the dev-env process, so run the proxy here instead (pointing at the same backend)
      const p = new FaultProxy({ listenPort: Number(new URL(st.proxy).port) + 10, targetPort: Number(new URL(st.backend).port) });
      await p.start();
      base = { backend: { base: st.backend, readLog: () => fs.readFileSync(path.join(__dirname, 'logs', 'backend-main.log'), 'utf8') }, proxy: p, db: { query: (a, b) => pool.query(a, b) } };
      ownsEnv = false;
      log(`attached to ${st.backend} (own proxy ${p.url})`);
    } else {
      log('=== environment ===');
      base = await startEnv({ log, backendTag: 'main' });
    }

    if (ownsEnv) {
      const w0 = Date.now();
      const warm = await Phone.create('warm-up', base.backend.base);
      await warm.start(120000);
      await sleep(300);
      warm.stop();
      log(`warm-up (first /api/rt request compiles the route): ${Date.now() - w0} ms`);
    }

    teardown = async () => {
      if (ownsEnv && base && base.stop) await base.stop();
    };
    const wanted = (s) => !only.length || only.some((o) => s.name.toLowerCase().includes(o));
    const specs = [
      { name: 'apk endpoint (APK_URL unset, R2 off)', fn: apk.apkUnset, group: 'apk' },
      ...core.scenarios,
      ...net.scenarios,
    ].filter((s) => wanted(s) && !(flag('--skip-slow') && s.slow));

    console.log(`\n=== running ${specs.length} scenarios ===`);
    for (const s of specs) await runOne(s, base, results);

    const logScan = scanLog(base);
    // ---- phase 2: the APK route with APK_URL set (needs a dev-server restart)
    if (!flag('--no-apk') && (!only.length || only.some((o) => 'apk'.includes(o) || o.includes('apk')))) {
      console.log('\n=== phase 2: restart dev server with APK_URL set ===');
      if (ownsEnv) {
        await base.stop();
        base = await startEnv({ log, backendTag: 'apk', apkUrl: apk.WANT, withBackend: true });
      } else {
        console.log('(--attach: skipped, needs its own environment)');
      }
      if (ownsEnv) await runOne({ name: 'apk endpoint (APK_URL set)', fn: apk.apkSet }, base, results);
    }

    // ---- report
    console.log('\n=== results ===');
    console.log(table(results.map((r) => ({ scenario: r.name, status: r.status, secs: r.secs.toFixed(1), failed: r.checks.filter((c) => !c.ok).length, checks: r.checks.length })), ['scenario', 'status', 'secs', 'checks', 'failed']));
    console.log('\n=== metrics ===');
    for (const r of results) {
      console.log(`\n[${r.status}] ${r.name}`);
      for (const [k, v] of Object.entries(r.metrics)) console.log(`    ${k}: ${v && typeof v === 'object' && 'p50' in v ? fmtStats(v) : v}`);
      for (const w of r.warns) console.log(`    WARN: ${w}`);
      for (const c of r.checks.filter((c) => !c.ok)) console.log(`    FAILED CHECK: ${c.msg}${c.detail ? '  -> ' + c.detail : ''}`);
    }
    // ---- latency per network profile
    const pick = (name, key) => {
      const r = results.find((x) => x.name === name);
      const v = r && r.metrics[key];
      return v && typeof v === 'object' ? v : null;
    };
    const f = (v, k) => (v && v.n ? String(v[k]) : '-');
    const prof = [['direct', 'messages (20 A->B, 20 B->A, burst 20) + seen + DB drain', 'calls (ring/accept/ping/end/decline/missed)'], ...Object.keys(net.PROFILES).map((p) => [p, `messages@${p}`, `calls@${p}`])];
    const rows = prof.map(([p, m, c]) => {
      const msg = pick(m, 'paced latency (A->B + B->A)');
      const seen = pick(m, 'A->B paced seen latency');
      const ring = pick(c, 'ring latency (start-call -> incoming-call)');
      const acc = pick(c, 'accept latency (accept-call -> call-accepted)');
      const end = pick(c, 'hang-up latency (end-call -> call-ended)');
      const burst = results.find((x) => x.name === m);
      return {
        profile: p,
        'msg p50': f(msg, 'p50'), 'msg p90': f(msg, 'p90'), 'msg max': f(msg, 'max'), 'seen p50': f(seen, 'p50'),
        'burst20 total': burst && burst.metrics['burst of 20: all delivered after (ms)'] !== undefined ? burst.metrics['burst of 20: all delivered after (ms)'] : '-',
        'ring p50/max': ring && ring.n ? `${ring.p50}/${ring.max}` : '-',
        'accept p50/max': acc && acc.n ? `${acc.p50}/${acc.max}` : '-',
        'hangup p50/max': end && end.n ? `${end.p50}/${end.max}` : '-',
      };
    });
    console.log('\n=== latency per profile (ms) ===');
    console.log(table(rows, Object.keys(rows[0])));

    console.log('\n=== backend log scan ===');
    console.log(JSON.stringify({ lines: logScan.lines, apiLines: logScan.statusLines, http5xxOnRt: logScan.slow, unhandledRejectionsInTestProcess: unhandled.length }));
    for (const u of unhandled.slice(0, 5)) console.log('  unhandled rejection: ' + u.slice(0, 300));
    for (const l of logScan.errors) console.log('  ' + l.slice(0, 200));

    const out = path.join(__dirname, 'results', `run-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ startedAt, secs: (Date.now() - startedAt) / 1000, results, logScan }, null, 1));
    const bad = results.filter((r) => r.status === 'FAIL' || r.status === 'ERROR');
    console.log(`\n${results.length - bad.length}/${results.length} scenarios passed, ${bad.length} failed.  details: ${out}`);
    process.exitCode = bad.length ? 1 : 0;
  } catch (e) {
    console.error('\nHARNESS ERROR:', e);
    process.exitCode = 2;
  } finally {
    if (base && base.proxy && base.proxy.stop && !ownsEnv) await base.proxy.stop().catch(() => {});
    if (ownsEnv && base && base.stop) await base.stop().catch((e) => console.error('teardown error', e));
    cleanBuild();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
})();
