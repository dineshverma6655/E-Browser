// expo-file-system/legacy: copyAsync, createDownloadResumable (real HTTP GET -> file), createUploadTask (real HTTP PUT).
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import E from './e2e-state';

export const FileSystemUploadType = { BINARY_CONTENT: 0, MULTIPART: 1 };
const p = (u) => (u.startsWith('file://') ? fileURLToPath(u) : u);
const lib = (url) => (url.startsWith('https:') ? https : http);

export async function copyAsync({ from, to }) {
  const src = p(from);
  const dst = p(to);
  if (!fs.existsSync(src)) throw new Error('copyAsync: source does not exist ' + from);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
export async function getInfoAsync(uri) {
  try {
    const s = fs.statSync(p(uri));
    return { exists: true, isDirectory: s.isDirectory(), size: s.size, uri };
  } catch {
    return { exists: false, isDirectory: false, uri };
  }
}
export async function deleteAsync(uri, opts = {}) {
  fs.rmSync(p(uri), { recursive: true, force: Boolean(opts.idempotent) });
}

export function createDownloadResumable(url, fileUri, options, callback) {
  let req = null;
  return {
    async downloadAsync() {
      E.log('legacy.download', url);
      return new Promise((resolve, reject) => {
        req = lib(url).get(url, { headers: (options && options.headers) || {} }, (res) => {
          const total = Number(res.headers['content-length']) || -1;
          fs.mkdirSync(path.dirname(p(fileUri)), { recursive: true });
          const out = fs.createWriteStream(p(fileUri));
          let written = 0;
          res.on('data', (c) => {
            written += c.length;
            if (callback) callback({ totalBytesWritten: written, totalBytesExpectedToWrite: total });
          });
          res.pipe(out);
          out.on('finish', () => resolve({ uri: fileUri, status: res.statusCode, headers: res.headers, mimeType: res.headers['content-type'] || null }));
          out.on('error', reject);
          res.on('error', reject);
        });
        req.on('error', reject);
      });
    },
    async cancelAsync() {
      if (req) req.destroy();
    },
  };
}

export function createUploadTask(url, fileUri, options, callback) {
  let req = null;
  return {
    async uploadAsync() {
      E.log('legacy.upload', { url, options });
      const file = p(fileUri);
      const size = fs.statSync(file).size;
      return new Promise((resolve, reject) => {
        req = lib(url).request(url, { method: (options && options.httpMethod) || 'POST', headers: { ...((options && options.headers) || {}), 'Content-Length': size } }, (res) => {
          const parts = [];
          res.on('data', (c) => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
        });
        req.on('error', reject);
        let sent = 0;
        const rs = fs.createReadStream(file);
        rs.on('data', (c) => {
          sent += c.length;
          if (callback) callback({ totalBytesSent: sent, totalBytesExpectedToSend: size });
        });
        rs.pipe(req);
      });
    },
    async cancelAsync() {
      if (req) req.destroy();
    },
  };
}
