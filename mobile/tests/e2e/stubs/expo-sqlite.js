// expo-sqlite (async API subset used by lib/chatStore.ts) on top of node:sqlite. Database files live in <dataDir>/SQLite/.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DIR = process.env.EB_DATA_DIR;
if (!DIR) throw new Error('EB_DATA_DIR is not set');
const tick = () => new Promise((r) => setImmediate(r)); // the real module answers from a native thread

const norm = (params) => (params === undefined ? [] : Array.isArray(params) ? params : [params]).map((v) => (v === undefined ? null : v));

class SQLiteDatabase {
  constructor(file) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.closed = false;
  }
  async execAsync(sql) {
    await tick();
    this.db.exec(sql);
  }
  async runAsync(sql, params) {
    await tick();
    const r = this.db.prepare(sql).run(...norm(params));
    return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
  }
  async getAllAsync(sql, params) {
    await tick();
    return this.db.prepare(sql).all(...norm(params)).map((r) => ({ ...r }));
  }
  async getFirstAsync(sql, params) {
    await tick();
    const r = this.db.prepare(sql).get(...norm(params));
    return r === undefined ? null : { ...r };
  }
  async withTransactionAsync(task) {
    await tick();
    this.db.exec('BEGIN');
    try {
      await task();
      this.db.exec('COMMIT');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    }
  }
  async closeAsync() {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}

function open(name) {
  const dir = path.join(DIR, 'SQLite');
  fs.mkdirSync(dir, { recursive: true });
  return new SQLiteDatabase(path.join(dir, name));
}
export async function openDatabaseAsync(name) {
  await tick();
  return open(name);
}
export function openDatabaseSync(name) {
  return open(name);
}
export { SQLiteDatabase };
