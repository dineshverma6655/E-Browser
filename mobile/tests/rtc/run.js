'use strict';
// Orchestrates the whole WebRTC peer-layer harness.
//   node run.js                 build + 2 full local runs + the real-cloud check (default)
//   node run.js --runs 3        number of full local runs (flakiness)
//   node run.js --no-cloud      skip the check against the public 0.peerjs.com
//   node run.js --only a-,g-    forwarded to suite.js (scenario id prefixes)
//   node run.js --cloud-only
// Every local run is a fresh `node suite.js` process with its own throwaway PeerServer on 127.0.0.1.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { build } = require('./build');

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const runs = Number(opt('--runs', 2));
const only = opt('--only', null);
const skipCloud = args.includes('--no-cloud');
const cloudOnly = args.includes('--cloud-only');
const resDir = path.join(__dirname, 'results');

(async () => {
  fs.mkdirSync(resDir, { recursive: true });
  const b = await build();
  console.log('built dist/app.cjs from:', b.inputs.join(', '));
  const all = [];
  if (!cloudOnly) {
    for (let i = 1; i <= runs; i++) {
      console.log(`\n=== local run ${i}/${runs} ===`);
      const out = path.join(resDir, `run-${i}.json`);
      try {
        fs.rmSync(out);
      } catch {
        /* none */
      }
      const a = ['suite.js', '--out', out];
      if (only) a.push('--only', only);
      const r = spawnSync(process.execPath, a, { cwd: __dirname, stdio: 'inherit', timeout: 20 * 60 * 1000 });
      if (!fs.existsSync(out)) {
        console.log(`run ${i} produced no result file (exit ${r.status}, signal ${r.signal})`);
        all.push(null);
      } else all.push(JSON.parse(fs.readFileSync(out, 'utf8')));
    }
  }
  let cloud = null;
  if (!skipCloud && !only) {
    console.log('\n=== real PeerServer cloud (0.peerjs.com) ===');
    const out = path.join(resDir, 'cloud.json');
    try {
      fs.rmSync(out);
    } catch {
      /* none */
    }
    const r = spawnSync(process.execPath, ['cloud.js', '--out', out], { cwd: __dirname, stdio: 'inherit', timeout: 120000 });
    cloud = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : { status: 'ERROR', exit: r.status };
  }

  // ---- summary
  console.log('\n================ SUMMARY ================');
  const ids = [];
  all.forEach((run) => run && run.results.forEach((x) => !ids.includes(x.id) && ids.push(x.id)));
  let bad = 0;
  let flaky = 0;
  for (const id of ids) {
    const per = all.map((run) => (run ? run.results.find((x) => x.id === id) : null));
    const st = per.map((x) => (x ? x.status : 'MISSING'));
    const same = st.every((s) => s === st[0]);
    if (!same) flaky++;
    if (st.some((s) => s !== 'PASS')) bad++;
    const ms = per.map((x) => (x ? (x.ms / 1000).toFixed(1) + 's' : '-')).join(' / ');
    console.log(`${st.join('/').padEnd(14)} ${id.padEnd(34)} ${ms}${same ? '' : '   <-- FLAKY'}`);
  }
  if (cloud) console.log(`${(cloud.status || '?').padEnd(14)} cloud (0.peerjs.com): a, g   ${JSON.stringify(cloud.metrics || {})}`);
  console.log(`scenarios: ${ids.length}, not-all-pass: ${bad}, flaky across runs: ${flaky}`);
  fs.writeFileSync(path.join(resDir, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), runs: all, cloud }, null, 2));
  process.exit(bad || (cloud && cloud.status !== 'PASS' && cloud.status !== 'BLOCKED') ? 1 : 0);
})();
