'use strict';
// The web endpoint src/app/api/apk/route.ts (download of the Android app). Redirects are NOT followed.
const http = require('http');

function get(base, pathAndQuery) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + pathAndQuery);
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', agent: false }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(b);
        } catch {
          /* not json */
        }
        resolve({ status: res.statusCode, headers: res.headers, body: b, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// APK_URL unset + R2 disabled
async function apkUnset(t, env) {
  const base = env.backend.base;
  const info = await get(base, '/api/apk?info=1');
  t.eq(info.status, 200, 'GET /api/apk?info=1 -> 200');
  t.ok(info.json && info.json.available === false, 'info.available = false', info.body);
  t.ok(info.json && 'size' in info.json && info.json.size === null, 'info.size = null', info.body);
  t.ok(/no-store/.test(info.headers['cache-control'] || ''), 'info is Cache-Control: no-store', info.headers['cache-control']);
  const bare = await get(base, '/api/apk?info');
  t.ok(bare.json && bare.json.available === false, 'GET /api/apk?info (no value) also answers the info form', bare.body);
  const dl = await get(base, '/api/apk');
  t.eq(dl.status, 404, 'GET /api/apk -> 404 when nothing is configured');
  t.ok(dl.json && dl.json.error === 'not-available', "404 body is {error:'not-available'}", dl.body);
  t.ok(!dl.headers.location, 'no Location header on the 404');
  t.ok(/no-store/.test(dl.headers['cache-control'] || ''), '404 is Cache-Control: no-store', dl.headers['cache-control']);
  const post = await get(base, '/api/apk?info=1');
  t.ok(post.status === 200, 'repeat call still fine');
}

// APK_URL = https://example.com/E-Browser.apk (dev server restarted with that value)
const WANT = 'https://example.com/E-Browser.apk';
async function apkSet(t, env) {
  const base = env.backend.base;
  const info = await get(base, '/api/apk?info=1');
  t.eq(info.status, 200, 'GET /api/apk?info=1 -> 200');
  t.ok(info.json && info.json.available === true, 'info.available = true', info.body);
  t.ok(info.json && info.json.size === null, 'info.size = null for a direct link', info.body);
  const dl = await get(base, '/api/apk');
  t.eq(dl.status, 302, 'GET /api/apk -> 302 (not followed)');
  t.eq(dl.headers.location, WANT, 'Location = APK_URL exactly');
  t.ok(/no-store/.test(dl.headers['cache-control'] || ''), 'redirect is Cache-Control: no-store', dl.headers['cache-control']);
  const dl2 = await get(base, '/api/apk?download=1');
  t.eq(dl2.status, 302, 'GET /api/apk?x=1 (no info param) still redirects');
}

module.exports = { apkUnset, apkSet, get, WANT };
