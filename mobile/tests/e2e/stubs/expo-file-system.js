// expo-file-system (SDK 54+ object API) on node:fs. Everything lives under <dataDir>: files/ (Paths.document), cache/ (Paths.cache).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import E from './e2e-state';

const DATA = process.env.EB_DATA_DIR;
if (!DATA) throw new Error('EB_DATA_DIR is not set');

export const FileMode = { ReadOnly: 'r', WriteOnly: 'w', ReadWrite: 'rw' };

const toPath = (p) => (typeof p === 'string' ? (p.startsWith('file://') ? fileURLToPath(p) : p) : p && p._p);
function resolveParts(parts) {
  let out = null;
  for (const part of parts) {
    const s = toPath(part);
    if (typeof s !== 'string') throw new TypeError('bad path part');
    out = out === null ? s : path.join(out, s);
  }
  return path.resolve(out);
}
const toUri = (p, dir) => {
  let u = pathToFileURL(p).href;
  if (dir && !u.endsWith('/')) u += '/';
  return u;
};

export class Directory {
  constructor(...parts) {
    this._p = resolveParts(parts);
  }
  get uri() {
    return toUri(this._p, true);
  }
  get name() {
    return path.basename(this._p);
  }
  get exists() {
    try {
      return fs.statSync(this._p).isDirectory();
    } catch {
      return false;
    }
  }
  create(opts = {}) {
    if (this.exists && !opts.idempotent) throw new Error('Directory already exists: ' + this._p);
    fs.mkdirSync(this._p, { recursive: opts.intermediates !== false });
  }
  delete() {
    fs.rmSync(this._p, { recursive: true, force: false });
  }
  list() {
    return fs.readdirSync(this._p).map((n) => {
      const full = path.join(this._p, n);
      return fs.statSync(full).isDirectory() ? new Directory(full) : new File(full);
    });
  }
}

class FileHandle {
  constructor(p, mode) {
    // WriteOnly/ReadWrite never truncate here (ChunkWriter creates the empty file first and appends chunk after chunk)
    this._fd = fs.openSync(p, mode === FileMode.ReadOnly ? 'r' : 'r+');
    this._off = 0;
    this._path = p;
  }
  get offset() {
    return this._off;
  }
  set offset(v) {
    this._off = v;
  }
  get size() {
    return fs.fstatSync(this._fd).size;
  }
  async readBytes(len) {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(this._fd, buf, 0, len, this._off);
    this._off += n;
    return Uint8Array.from(buf.subarray(0, n));
  }
  async writeBytes(u8) {
    const f = E.fsFail;
    if (f.afterBytes >= 0 && f.written + u8.length > f.afterBytes) throw new Error('ENOSPC: no space left on device (harness-injected)');
    const n = fs.writeSync(this._fd, u8, 0, u8.length, this._off);
    this._off += n;
    f.written += n;
  }
  close() {
    if (this._fd !== null) {
      fs.closeSync(this._fd);
      this._fd = null;
    }
  }
}

export class File {
  constructor(...parts) {
    this._p = resolveParts(parts);
  }
  get uri() {
    return toUri(this._p, false);
  }
  get name() {
    return path.basename(this._p);
  }
  get extension() {
    return path.extname(this._p);
  }
  get exists() {
    try {
      return fs.statSync(this._p).isFile();
    } catch {
      return false;
    }
  }
  get size() {
    try {
      return fs.statSync(this._p).size;
    } catch {
      return 0;
    }
  }
  create(opts = {}) {
    if (this.exists && !opts.overwrite) throw new Error('File already exists: ' + this._p);
    fs.mkdirSync(path.dirname(this._p), { recursive: true });
    fs.writeFileSync(this._p, '');
  }
  delete() {
    if (!this.exists) throw new Error('File does not exist: ' + this._p);
    fs.rmSync(this._p);
  }
  write(content, opts = {}) {
    if (typeof content === 'string') fs.writeFileSync(this._p, Buffer.from(content, opts.encoding === 'base64' ? 'base64' : 'utf8'));
    else fs.writeFileSync(this._p, content);
  }
  async base64() {
    return fs.readFileSync(this._p).toString('base64');
  }
  async text() {
    return fs.readFileSync(this._p, 'utf8');
  }
  async bytes() {
    return Uint8Array.from(fs.readFileSync(this._p));
  }
  open(mode = FileMode.ReadOnly) {
    return new FileHandle(this._p, mode);
  }
  move(dest) {
    const target = dest instanceof Directory ? path.join(dest._p, this.name) : dest._p;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(this._p, target);
    this._p = target;
  }
  copy(dest) {
    const target = dest instanceof Directory ? path.join(dest._p, this.name) : dest._p;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(this._p, target);
  }
}

const doc = new Directory(DATA, 'files');
const cache = new Directory(DATA, 'cache');
fs.mkdirSync(doc._p, { recursive: true });
fs.mkdirSync(cache._p, { recursive: true });
export const Paths = { document: doc, cache, appleSharedContainers: {} };
