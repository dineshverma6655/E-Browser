'use strict';
// After a crashed / interrupted e2e run: stop whatever the harness still has running (phones, Next dev server, throwaway Postgres),
// restore tsconfig.json / next-env.d.ts from the snapshot taken before `next dev` started, remove .next-e2e and the temp dirs.
//   node cleanup.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { restoreProjectFiles } = require('./lib/env');
const { REPO } = require('./lib/pg-local');
const { killTree } = require('./lib/util');
const pids = require('./lib/pids');

const st = pids.read();
if (st) {
  const pidsToKill = [...Object.keys(st.phones || {}).map(Number), st.orchestrator].filter((p) => p && p !== process.pid);
  for (const p of pidsToKill) {
    try {
      killTree(p);
      console.log('stopped process', p);
    } catch {
      /* already gone */
    }
  }
  if (st.tmpRoot) fs.rmSync(st.tmpRoot, { recursive: true, force: true });
  pids.clear();
}
restoreProjectFiles();
fs.rmSync(path.join(REPO, st && st.dist ? st.dist : '.next-e2e'), { recursive: true, force: true });
for (const d of fs.readdirSync(os.tmpdir())) {
  if (d.startsWith('eb-e2e-')) fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
}
console.log('e2e cleanup done: project files restored, .next-e2e and temp dirs removed');
