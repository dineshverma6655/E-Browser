// After a crashed run: restore tsconfig.json / next-env.d.ts from the snapshot taken before `next dev` started, remove .next-test.
const fs = require('fs');
const path = require('path');
const { restoreProjectFiles } = require('./lib/env');
const { REPO } = require('./lib/pg-local');
restoreProjectFiles();
fs.rmSync(path.join(REPO, '.next-test'), { recursive: true, force: true });
console.log('restored project files, removed .next-test');
