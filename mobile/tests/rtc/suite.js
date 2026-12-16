'use strict';
// One full run of the local suite in this process: PeerServer + proxy on localhost, app bundle loaded with EXPO_PUBLIC_PEER_* env.
//   node suite.js [--only id1,id2] [--verbose] [--out results/run.json]
const fs = require('fs');
const path = require('path');
const { Ctx, installWsSpy, captureConsole, TimeoutError } = require('./lib/harness');
const { startPeerServer, startProxy } = require('./lib/server');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : null;
};
const only = opt('--only') ? opt('--only').split(',') : null;
const verbose = flag('--verbose');
const outFile = opt('--out');
const bundle = opt('--bundle') || './dist/app.cjs';

async function main() {
  const wsLog = installWsSpy();
  const srv = await startPeerServer();
  const proxy = await startProxy(srv.port);
  // The app reads these in signal.ts at module load: point it at the local server (through the proxy).
  process.env.EXPO_PUBLIC_PEER_HOST = '127.0.0.1';
  process.env.EXPO_PUBLIC_PEER_PORT = String(proxy.port);
  process.env.EXPO_PUBLIC_PEER_SECURE = 'false';
  const App = require(path.resolve(__dirname, bundle));
  const env = { App, srv, proxy, wsLog, port: proxy.port };

  const all = [...require('./scenarios/data'), ...require('./scenarios/signal'), ...require('./scenarios/media'), ...require('./scenarios/lifecycle'), ...require('./scenarios/extra')];
  const order = ['a-', 'a2', 'b0', 'b1', 'b1b', 'b2', 'b3', 'b3b', 'b4', 'c-', 'c2', 'd1', 'd2', 'd3', 'o-', 'e-', 'e2', 'g-', 'g2', 'f1', 'f2', 'f3', 'f4', 'h1', 'h2', 'h3', 'h4', 'i1', 'i2', 'h5', 'p-', 'p2', 'q-', 'm-'];
  const rank = (s) => {
    const i = order.findIndex((p) => s.id === p || s.id.startsWith(p));
    return i < 0 ? 999 : i;
  };
  all.sort((x, y) => rank(x) - rank(y));
  const list = only ? all.filter((s) => only.some((o) => s.id === o || s.id.startsWith(o))) : all;

  const results = [];
  let current = null;
  process.on('unhandledRejection', (e) => {
    if (current) current.warnings.push('UNHANDLED REJECTION: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
  });
  process.on('uncaughtException', (e) => {
    if (current) current.warnings.push('UNCAUGHT EXCEPTION: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    else console.error('uncaught', e);
  });

  for (const sc of list) {
    const ctx = new Ctx(sc.id, sc.title, env, { verbose });
    current = ctx;
    const cons = captureConsole();
    const t0 = Date.now();
    let error = null;
    let timer;
    try {
      await Promise.race([
        sc.run(ctx, env),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new TimeoutError(`scenario timeout after ${sc.timeoutMs || 45000} ms`)), sc.timeoutMs || 45000);
        }),
      ]);
    } catch (e) {
      error = e;
    }
    clearTimeout(timer);
    await ctx.runCleanups();
    cons.restore();
    current = null;
    const failed = ctx.checks.filter((c) => !c.pass);
    const status = error ? 'ERROR' : failed.length ? 'FAIL' : 'PASS';
    const r = {
      id: sc.id,
      title: sc.title,
      status,
      ms: Date.now() - t0,
      checks: ctx.checks,
      metrics: ctx.metrics,
      notes: ctx.notes,
      warnings: ctx.warnings,
      appConsole: cons.lines.slice(0, 20),
      error: error ? (error.stack || String(error)).split('\n').slice(0, 4).join(' | ') : null,
    };
    results.push(r);
    const pass = ctx.checks.filter((c) => c.pass).length;
    console.log(`${status.padEnd(5)} ${sc.id.padEnd(34)} ${(r.ms / 1000).toFixed(1).padStart(5)}s  checks ${pass}/${ctx.checks.length}${error ? '  ERROR: ' + error.message : ''}`);
    for (const c of failed) console.log(`        x ${c.name}${c.detail ? '  -> ' + c.detail : ''}`);
    await new Promise((r) => setTimeout(r, 300));
  }

  // after everything: no registrations should be left behind (cleanup hygiene)
  await new Promise((r) => setTimeout(r, 800));
  const leftovers = srv.ids();
  const summary = { leftoverRegistrations: leftovers.length };
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), node: process.version, results, summary }, null, 2));
  }
  console.log(`leftover server registrations after the run: ${leftovers.length}`);
  process.exit(results.some((r) => r.status !== 'PASS') ? 1 : 0);
}

main().catch((e) => {
  console.error('suite crashed', e);
  process.exit(2);
});
