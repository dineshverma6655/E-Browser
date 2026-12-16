'use strict';
// Bundles ONE phone: phone/client.src.js + the app's REAL TypeScript (mobile/src/**, untouched) for Node with esbuild.
// Every react-native / expo import of the app must be covered by a stub (stubs/), otherwise the build FAILS (loudly).
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const HERE = __dirname;
const SRC = path.resolve(HERE, '..', '..', 'src');
const STUB = (f) => path.join(HERE, 'stubs', f);
const STUBS = {
  'react-native': STUB('react-native.js'),
  'react-native-incall-manager': STUB('incall-manager.js'),
  '@react-native-community/netinfo': STUB('netinfo.js'),
  'expo-crypto': STUB('expo-crypto.js'),
  'expo-keep-awake': STUB('expo-keep-awake.js'),
  'expo-application': STUB('expo-application.js'),
  'expo-notifications': STUB('expo-notifications.js'),
  'expo-media-library/legacy': STUB('expo-media-library-legacy.js'),
  expo: STUB('expo.js'),
  'expo-sqlite': STUB('expo-sqlite.js'),
  'expo-sqlite/kv-store': STUB('expo-sqlite-kv-store.js'),
  'expo-file-system': STUB('expo-file-system.js'),
  'expo-file-system/legacy': STUB('expo-file-system-legacy.js'),
};
// NOT bundled (required at run time): shim + media sources + the wrtc native module must be single instances.
const EXTERNAL_RTC = STUB('rnwebrtc.js');

const isBare = (p) => !/^(\.|\/|[A-Za-z]:[\\/])/.test(p) && !p.startsWith('node:');
const inApp = (importer) => importer && path.resolve(importer).toLowerCase().startsWith(SRC.toLowerCase());

const plugin = {
  name: 'e2e-stubs',
  setup(b) {
    b.onResolve({ filter: /.*/ }, async (args) => {
      if (args.kind === 'entry-point' || !isBare(args.path) || (args.pluginData && args.pluginData.e2eSkip)) return null;
      if (args.path === 'react-native-webrtc') return { path: EXTERNAL_RTC, external: true };
      if (Object.prototype.hasOwnProperty.call(STUBS, args.path)) return { path: STUBS[args.path] };
      // one React for the hook and for react-test-renderer
      if (/^react(\/|$)/.test(args.path) || args.path === 'react-test-renderer' || args.path === 'scheduler') {
        const r = await b.resolve(args.path, { resolveDir: HERE, kind: args.kind, pluginData: { e2eSkip: true } });
        return r.errors.length ? { errors: r.errors } : { path: r.path };
      }
      if (inApp(args.importer) || /^(react-native|expo|@react-native|@expo)/.test(args.path)) {
        return { errors: [{ text: `unexpected import "${args.path}" from ${args.importer}: no stub in tests/e2e/stubs (add one to build.js STUBS)` }] };
      }
      return null; // e.g. bare imports inside the stubs / harness files themselves
    });
  },
};

async function build({ outfile = path.join(HERE, 'dist', 'phone.cjs') } = {}) {
  const result = await esbuild.build({
    entryPoints: [path.join(HERE, 'phone', 'client.src.js')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: 'inline',
    logLevel: 'warning',
    plugins: [plugin],
    define: { 'process.env.NODE_ENV': '"development"', __DEV__: 'true' },
    // The app is compiled by Babel (babel-preset-expo): class fields are assignments, not [[Define]]
    tsconfigRaw: JSON.stringify({ compilerOptions: { useDefineForClassFields: false, target: 'ES2022' } }),
    metafile: true,
  });
  const appFiles = Object.keys(result.metafile.inputs)
    .filter((f) => path.resolve(f).toLowerCase().startsWith(SRC.toLowerCase()))
    .map((f) => path.relative(SRC, path.resolve(f)).replace(/\\/g, '/'))
    .sort();
  fs.writeFileSync(path.join(HERE, 'dist', 'phone.inputs.json'), JSON.stringify(appFiles, null, 1));
  return { outfile, appFiles };
}

module.exports = { build };

if (require.main === module) {
  build()
    .then((r) => console.log(`built ${path.relative(HERE, r.outfile)} from ${r.appFiles.length} app files: ${r.appFiles.join(', ')}`))
    .catch((e) => {
      console.error(e.message || e);
      process.exit(1);
    });
}
