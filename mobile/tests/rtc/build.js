'use strict';
// Bundles the app's REAL TypeScript RTC modules (mobile/src/rtc/{peer,signal,frame}.ts) for Node, with
// `react-native-webrtc` aliased to the wrtc-backed shim. Nothing under mobile/src is modified.
const path = require('path');
const esbuild = require('esbuild');

const shim = path.join(__dirname, 'lib', 'rn-webrtc-shim.js');

const aliasPlugin = {
  name: 'rn-alias',
  setup(build) {
    build.onResolve({ filter: /^react-native-webrtc$/ }, () => ({ path: shim }));
    // any other React Native / Expo import would be a harness gap: fail loudly instead of bundling it
    build.onResolve({ filter: /^(react-native|expo|expo-.*|@react-native.*)$/ }, (args) => ({
      errors: [{ text: `unexpected RN/Expo import "${args.path}" from ${args.importer}` }],
    }));
  },
};

/** Bundle the app RTC modules. Default = the real ones in mobile/src/rtc. `rtcDir` lets mutation.js bundle a patched COPY. */
async function build({ rtcDir, outfile } = {}) {
  let entry = path.join(__dirname, 'lib', 'app-entry.ts');
  if (rtcDir) {
    entry = path.join(rtcDir, '..', 'entry.ts');
    require('fs').writeFileSync(entry, "export { Peer, DataConnection, MediaConnection } from './rtc/peer';\nexport { encodeFrame, decodeFrame } from './rtc/frame';\nexport { SignalSocket, Emitter } from './rtc/signal';\n");
  }
  const result = await esbuild.build({
    entryPoints: [entry],
    outfile: outfile || path.join(__dirname, 'dist', 'app.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: 'inline',
    logLevel: 'warning',
    external: ['@roamhq/wrtc'],
    plugins: [aliasPlugin],
    // The app is compiled by Babel (babel-preset-expo): class fields are assignments, not [[Define]]
    tsconfigRaw: JSON.stringify({ compilerOptions: { useDefineForClassFields: false, target: 'ES2022' } }),
    metafile: true,
  });
  const inputs = Object.keys(result.metafile.inputs).filter((f) => /src[\\/]rtc[\\/]/.test(f));
  return { inputs };
}

module.exports = { build };

if (require.main === module) {
  build().then((r) => console.log('built dist/app.cjs from', r.inputs.join(', '))).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
