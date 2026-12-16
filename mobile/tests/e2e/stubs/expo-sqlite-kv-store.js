// expo-sqlite/kv-store: synchronous string storage, persisted to <dataDir>/kv.json so a process restart keeps the identity.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.EB_DATA_DIR;
if (!DIR) throw new Error('EB_DATA_DIR is not set');
fs.mkdirSync(DIR, { recursive: true });
const FILE = path.join(DIR, 'kv.json');
let map = {};
try {
  map = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch {
  map = {};
}
function save() {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(map));
  fs.renameSync(tmp, FILE);
}
const Storage = {
  getItemSync(k) {
    return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
  },
  setItemSync(k, v) {
    map[k] = String(v);
    save();
  },
  removeItemSync(k) {
    delete map[k];
    save();
  },
  async getItem(k) {
    return Storage.getItemSync(k);
  },
  async setItem(k, v) {
    Storage.setItemSync(k, v);
  },
  async removeItem(k) {
    Storage.removeItemSync(k);
  },
};
export default Storage;
