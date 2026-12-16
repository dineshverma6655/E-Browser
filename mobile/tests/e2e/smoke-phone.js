'use strict';
// Quick check that a phone process boots (no backend needed): node smoke-phone.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const { PhoneProc } = require('./lib/phone-proc');
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-e2e-smoke-'));
  const ph = new PhoneProc('A', { dataDir: path.join(dir, 'A'), apiUrl: 'http://127.0.0.1:1', peer: { host: '127.0.0.1', port: 1, secure: 'false' }, runTag: 'smoke' });
  try {
    await ph.start();
    const s = await ph.state();
    console.log('myId', s.myId, 'ready', s.isReady, 'socketConnected', s.socketConnected, 'kv', ph.kv());
    console.log(JSON.stringify(s).slice(0, 600));
    await new Promise((r) => setTimeout(r, 1500));
    console.log(JSON.stringify(await ph.consoleLines(0)).slice(0, 1500));
  } finally {
    await ph.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
