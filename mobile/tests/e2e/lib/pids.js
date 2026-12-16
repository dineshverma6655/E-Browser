'use strict';
// A tiny state file (.state/e2e.json) so cleanup.js can find everything this harness started even after a crash of the orchestrator.
const fs = require('fs');
const path = require('path');

const FILE = path.resolve(__dirname, '..', '.state', 'e2e.json');
let st = { orchestrator: process.pid, phones: {}, tmpRoot: null, dist: '.next-e2e' };

function write() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(st, null, 1));
  } catch {
    /* ignore */
  }
}

module.exports = {
  FILE,
  init(extra) {
    st = { orchestrator: process.pid, phones: {}, ...extra };
    write();
  },
  set(extra) {
    Object.assign(st, extra);
    write();
  },
  addPhone(pid, label) {
    st.phones[pid] = label;
    write();
  },
  removePhone(pid) {
    delete st.phones[pid];
    write();
  },
  read() {
    try {
      return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch {
      return null;
    }
  },
  clear() {
    try {
      fs.rmSync(FILE, { force: true });
    } catch {
      /* ignore */
    }
  },
};
