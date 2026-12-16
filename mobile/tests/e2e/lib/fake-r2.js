'use strict';
// A tiny local stand-in for Cloudflare R2 (S3 API, path style: /<bucket>/<key>), so the app's CLOUD route for photos and videos can be
// tested end to end: presigned PUT from the phone -> server HEAD -> presigned GET on the partner's phone -> server DELETE once seen.
// It never talks to the Internet. Presigned requests must carry X-Amz-Signature (like the real thing); the server's own calls carry an
// Authorization header. Signatures are NOT verified (the real signing is covered by the manual check against the real bucket).
const http = require('http');
const crypto = require('crypto');

function startFakeR2({ port, bucket }) {
  const objects = new Map(); // key -> { body, type, at }
  const log = []; // { t, method, key, status, via: 'presigned' | 'auth' | 'none', bytes }
  const mode = { putStatus: 0, getStatus: 0 }; // inject failures: e.g. putStatus = 403

  const xml = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/xml' });
    res.end(body);
  };
  const err = (res, status, code) => xml(res, status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://fake-r2');
      const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const via = u.searchParams.has('X-Amz-Signature') ? 'presigned' : req.headers.authorization ? 'auth' : 'none';
      const key = parts.slice(1).join('/');
      const done = (status, headers, payload) => {
        log.push({ t: Date.now(), method: req.method, key, status, via, bytes: req.method === 'PUT' ? body.length : payload ? payload.length : 0 });
        res.writeHead(status, headers || {});
        res.end(req.method === 'HEAD' ? undefined : payload);
      };
      if (parts[0] !== bucket) return (log.push({ t: Date.now(), method: req.method, key, status: 404, via }), err(res, 404, 'NoSuchBucket'));
      if (via === 'none') return (log.push({ t: Date.now(), method: req.method, key, status: 403, via }), err(res, 403, 'AccessDenied'));

      if (!key) {
        // ListObjectsV2 (the server's /api/status ping)
        const keys = Array.from(objects.keys()).slice(0, Number(u.searchParams.get('max-keys') || 1000));
        log.push({ t: Date.now(), method: 'LIST', key: '', status: 200, via });
        return xml(res, 200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
      }
      if (req.method === 'PUT') {
        if (mode.putStatus) return (log.push({ t: Date.now(), method: 'PUT', key, status: mode.putStatus, via, bytes: body.length }), err(res, mode.putStatus, 'AccessDenied'));
        objects.set(key, { body, type: req.headers['content-type'] || 'application/octet-stream', at: Date.now() });
        return done(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
      }
      const obj = objects.get(key);
      if (req.method === 'HEAD') {
        if (!obj) return done(404, {});
        return done(200, { 'content-length': String(obj.body.length), 'content-type': obj.type });
      }
      if (req.method === 'GET') {
        if (mode.getStatus) return (log.push({ t: Date.now(), method: 'GET', key, status: mode.getStatus, via }), err(res, mode.getStatus, 'InternalError'));
        if (!obj) return (log.push({ t: Date.now(), method: 'GET', key, status: 404, via }), err(res, 404, 'NoSuchKey'));
        return done(200, { 'content-length': String(obj.body.length), 'content-type': u.searchParams.get('response-content-type') || obj.type }, obj.body);
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return done(204, {});
      }
      return done(405, {});
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () =>
      resolve({
        port,
        bucket,
        url: `http://127.0.0.1:${port}`,
        objects,
        log,
        mode,
        keys: () => Array.from(objects.keys()),
        count: (pred) => log.filter(pred).length,
        close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(() => r()))),
      })
    );
  });
}

module.exports = { startFakeR2 };
