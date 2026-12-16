'use strict';
// End-to-end runner: the REAL usePermanentP2P hook x2 (two Node processes) against the real Next backend.
//   node run.js                       everything (builds dist/phone.cjs first; starts + stops the whole environment)
//   node run.js --only <text,...>     scenarios whose name or group contains <text> (case-insensitive)
//   node run.js --skip-slow           skip scenarios marked slow (>= ~40 s: 40 s ring/connect timeouts, blackouts ...)
//   node run.js --runs 2              run the selection N times (flakiness)
//   node run.js --attach              reuse the Postgres + Next that `node dev-env.js` keeps running
//   node run.js --list                list scenarios
const fs = require('fs');
const path = require('path');
const { build } = require('./build');
const { startEnv } = require('./lib/env');
const { PhoneProc } = require('./lib/phone-proc');
const { T } = require('./lib/t');
const { sleep, fmtStats } = require('./lib/util');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d = null) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};
const only = (opt('--only') || '').toLowerCase().split(',').filter(Boolean);
const RUNS = Number(opt('--runs', 1));

const PROFILES = {
  wifi: { delayMs: 30, jitterMs: 10 },
  'mobile-4g': { delayMs: 120, jitterMs: 60 },
};

// `--cloud` = the backend gets cloud storage (a local FAKE of R2) and ONLY the 'cloud' group runs; without it cloud stays off and 'cloud' is skipped.
const MODULES = flag('--cloud') ? ['cloud'] : ['identity', 'messages', 'persistence', 'media', 'calls', 'network', 'alerts'];
const specs = MODULES.flatMap((m) => require(`./scenarios/${m}`).scenarios.map((s) => ({ group: m, ...s })));

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);

function makeX(base, spec, t, runTag) {
  const phones = [];
  const profile = spec.profile ? PROFILES[spec.profile] : null;
  const X = {
    ...base,
    t,
    spec,
    phones,
    sleep,
    api: spec.direct ? base.backend.base : base.proxy.url,
    async phone(name, o = {}) {
      const dir = path.join(base.tmpRoot, runTag, o.dir || name); // fresh phones for every run of every scenario
      const ph = new PhoneProc(name, { dataDir: dir, apiUrl: o.apiUrl || X.api, peer: base.peer, extraEnv: o.env, runTag });
      phones.push(ph);
      await ph.start();
      return ph;
    },
    /** A phone that was killed gets a NEW process on the same data dir: ph.restart(). */
  };
  if (profile) {
    base.proxy.reset();
    base.proxy.setProfile(profile);
  }
  return X;
}

async function resetShared(base) {
  base.proxy.reset();
  base.peerTcp.setRefuse(false);
  base.peerTcp.freezeAll(false);
  base.peerTcp.unfreeze();
}

async function runOne(spec, base, results, runIdx) {
  const t = new T(spec.name);
  const runTag = `r${runIdx}-${slug(spec.name)}${spec.profile ? '-' + spec.profile : ''}`;
  const X = makeX(base, spec, t, runTag);
  const t0 = Date.now();
  process.stdout.write(`> ${spec.name}${spec.profile ? ' @' + spec.profile : ''} ... `);
  let error = null;
  try {
    let timer;
    await Promise.race([
      spec.fn(t, X),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`scenario timeout (${(spec.timeoutMs || 240000) / 1000}s)`)), spec.timeoutMs || 240000);
      }),
    ]).finally(() => clearTimeout(timer));
  } catch (e) {
    error = e;
    t.ok(false, `scenario aborted: ${e && e.message}`.slice(0, 900), e && e.stack && e.stack.split('\n').slice(1, 4).join(' | '));
  }
  // a hook that throws / rejects somewhere is a defect even if every other check passed
  if (!spec.allowPhoneErrors) {
    for (const ph of X.phones) {
      if (!ph.alive) continue;
      try {
        const errs = await ph.errors();
        t.ok(errs.length === 0, `phone ${ph.name}: no uncaught exception / unhandled rejection in the app process`, errs.map((e) => e.msg.split('\n')[0]).join(' || '));
      } catch {
        /* phone already gone */
      }
    }
  }
  // keep the phone consoles of a failed scenario (the warnings of the app are the first thing to read)
  if (t.failures.length) {
    for (const ph of X.phones) {
      if (!ph.alive) continue;
      try {
        const c = await ph.consoleLines(0);
        t.note(`console of ${ph.name} (last 12): ` + c.slice(-12).map((l) => `${l.level}: ${l.line.slice(0, 160)}`).join(' // '));
      } catch {
        /* ignore */
      }
    }
  }
  for (const ph of X.phones) await ph.kill().catch(() => {});
  await resetShared(base);
  const secs = (Date.now() - t0) / 1000;
  const status = t.failures.length ? (error ? 'ERROR' : 'FAIL') : t.warns.length ? 'PASS*' : 'PASS';
  console.log(`${status} (${secs.toFixed(1)}s)`);
  results.push({
    run: runIdx,
    name: spec.name,
    group: spec.group,
    profile: spec.profile || null,
    status,
    secs,
    checks: t.checks,
    metrics: t.metrics,
    notes: t.notes,
    warns: t.warns,
    logs: X.phones.map((p) => path.relative(__dirname, p.logFile || '')),
  });
  await sleep(800); // let the long polls of the finished phones end
}

function table(rows, cols) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
  const line = (r) => cols.map((c, i) => String(r[c]).padEnd(w[i])).join('  ');
  return [line(Object.fromEntries(cols.map((c) => [c, c]))), w.map((x) => '-'.repeat(x)).join('  '), ...rows.map(line)].join('\n');
}

let teardown = null;
process.on('unhandledRejection', (e) => console.error('UNHANDLED REJECTION (harness):', e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
process.on('uncaughtException', async (e) => {
  console.error('UNCAUGHT EXCEPTION (harness):', e && e.stack);
  if (teardown) await teardown().catch(() => {});
  process.exit(3);
});

(async () => {
  if (flag('--list')) {
    for (const s of specs) console.log(`${s.group.padEnd(12)} ${s.slow ? '[slow] ' : '       '}${s.name}${s.profile ? ' @' + s.profile : ''}`);
    return;
  }
  const startedAt = Date.now();
  const results = [];
  let base = null;
  const phonesAll = [];
  try {
    const b = await build();
    console.log(`built dist/phone.cjs from ${b.appFiles.length} files of mobile/src (the real hook + libs + rtc)`);
    console.log('=== environment ===');
    base = await startEnv({ log: (m) => console.log(m), attach: flag('--attach'), cloud: flag('--cloud') });
    teardown = async () => base && base.stop();
    // first request of each API route compiles it (next dev)
    const w0 = Date.now();
    const warmId = 'P2P-' + 'WARM' + Math.random().toString(36).slice(2, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X').padEnd(2, 'X');
    await fetch(`${base.backend.base}/api/rt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: warmId, secret: 'warmup-secret-warmup-secret', sessionId: 'warm', event: 'register-user', payload: {} }),
    }).then((r) => r.json());
    await fetch(`${base.backend.base}/api/config`).then((r) => r.json());
    console.log(`warm-up (first requests compile the routes): ${Date.now() - w0} ms`);

    const wanted = (s) => !only.length || only.some((o) => s.name.toLowerCase().includes(o) || s.group.includes(o));
    const list = [];
    for (const s of specs) {
      if (!wanted(s) || (flag('--skip-slow') && s.slow)) continue;
      if (s.profiles) for (const p of s.profiles) list.push({ ...s, profile: p });
      else list.push(s);
    }
    console.log(`\n=== running ${list.length} scenarios x ${RUNS} run(s) ===`);
    for (let run = 1; run <= RUNS; run++) {
      if (RUNS > 1) console.log(`\n--- run ${run}/${RUNS} ---`);
      for (const s of list) await runOne(s, base, results, run);
    }

    // ---------------------------------------------------------------- report
    console.log('\n=== results ===');
    console.log(
      table(
        results.map((r) => ({
          run: r.run,
          scenario: r.name + (r.profile ? ' @' + r.profile : ''),
          status: r.status,
          secs: r.secs.toFixed(1),
          checks: r.checks.length,
          failed: r.checks.filter((c) => !c.ok).length,
        })),
        ['run', 'scenario', 'status', 'secs', 'checks', 'failed']
      )
    );
    console.log('\n=== metrics ===');
    for (const r of results) {
      console.log(`\n[${r.status}] run ${r.run}: ${r.name}${r.profile ? ' @' + r.profile : ''}`);
      for (const [k, v] of Object.entries(r.metrics)) console.log(`    ${k}: ${v && typeof v === 'object' && 'p50' in v ? fmtStats(v) : typeof v === 'object' ? JSON.stringify(v) : v}`);
      for (const w of r.warns) console.log(`    WARN: ${w}`);
      for (const n of r.notes) console.log(`    note: ${n}`);
      for (const c of r.checks.filter((c) => !c.ok)) console.log(`    FAILED CHECK: ${c.msg}${c.detail ? '  -> ' + c.detail : ''}`);
    }
    const fails = results.filter((r) => r.status === 'FAIL' || r.status === 'ERROR');
    const flaky = [];
    if (RUNS > 1) {
      const by = {};
      for (const r of results) (by[r.name + '|' + r.profile] ||= []).push(r.status);
      for (const [k, v] of Object.entries(by)) if (new Set(v.map((s) => (s.startsWith('PASS') ? 'PASS' : 'FAIL'))).size > 1) flaky.push(`${k}: ${v.join(',')}`);
    }
    const out = path.join(__dirname, 'results', `run-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ startedAt, secs: (Date.now() - startedAt) / 1000, runs: RUNS, appFiles: b.appFiles, results }, null, 1));
    console.log(`\n${results.length - fails.length}/${results.length} passed, ${fails.length} failed${flaky.length ? ', FLAKY: ' + flaky.join('; ') : ''}; results: ${path.relative(process.cwd(), out)}`);
    process.exitCode = fails.length ? 1 : 0;
  } finally {
    if (base) await base.stop().catch((e) => console.error('teardown error', e && e.message));
  }
})()
  .then(() => {
    // Everything is stopped and reported; a leftover handle (proxy socket, pg pool, timer) must not keep the process alive for ever
    // (that looked like a hang after the report was printed).
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  })
  .catch((e) => {
    console.error('RUN FAILED:', e && e.stack ? e.stack : e);
    process.exit(2);
  });
