'use strict';
// Bundles the REAL mobile/src/lib/socket.ts (TypeScript, untouched) for Node with esbuild. react-native and netinfo are replaced
// by tiny stubs; EXPO_PUBLIC_API_URL is baked in per bundle. Every phone gets its OWN module instance (own AppState / NetInfo stub state).
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const HERE = path.resolve(__dirname, '..');
const BUILD = path.join(HERE, '.build');
// RT_SOCKET_TS lets a run bundle a patched COPY (fixes/socket.patched.ts) to prove a proposed fix; default = the real file
const SOCKET_TS = process.env.RT_SOCKET_TS ? path.resolve(process.env.RT_SOCKET_TS) : path.resolve(HERE, '..', '..', 'src', 'lib', 'socket.ts');
const cache = new Map(); // apiUrl -> outfile
let counter = 0;

async function buildFor(apiUrl) {
  if (cache.has(apiUrl)) return cache.get(apiUrl);
  fs.mkdirSync(BUILD, { recursive: true });
  const id = ++counter;
  const entry = path.join(BUILD, `entry-${process.pid}-${id}.ts`);
  fs.writeFileSync(
    entry,
    `export { RtSocket } from ${JSON.stringify(SOCKET_TS.replace(/\\/g, '/'))};\n` +
      `export { AppState } from 'react-native';\n` +
      `import NetInfo from '@react-native-community/netinfo';\nexport { NetInfo };\n`
  );
  const outfile = path.join(BUILD, `socket-${process.pid}-${id}.cjs`);
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'warning',
    tsconfigRaw: '{}',
    alias: {
      'react-native': path.join(HERE, 'stubs', 'react-native.js'),
      '@react-native-community/netinfo': path.join(HERE, 'stubs', 'netinfo.js'),
    },
    define: {
      'process.env.EXPO_PUBLIC_API_URL': JSON.stringify(apiUrl),
      'process.env.EXPO_PUBLIC_SECRET_CODE': JSON.stringify('test'),
    },
  });
  cache.set(apiUrl, outfile);
  return outfile;
}

// A fresh module instance: { RtSocket, AppState, NetInfo }
async function loadSocketModule(apiUrl) {
  const file = await buildFor(apiUrl);
  delete require.cache[require.resolve(file)];
  return require(file);
}

function cleanBuild() {
  try {
    fs.rmSync(BUILD, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

module.exports = { loadSocketModule, cleanBuild, SOCKET_TS };
