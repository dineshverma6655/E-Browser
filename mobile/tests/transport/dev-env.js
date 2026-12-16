// Development helper: start the whole environment and keep it running; `node run.js --attach` reuses it.
// Stop it with:  node -e "require('fs').writeFileSync('.state/stop','1')"   (or Ctrl-C)
const fs = require('fs');
const { startEnv } = require('./lib/env');
(async () => {
  fs.rmSync('.state/stop', { force: true });
  const env = await startEnv({ log: console.log });
  console.log('ENV READY', env.backend.base, env.proxy.url);
  const t = setInterval(async () => {
    if (fs.existsSync('.state/stop')) {
      clearInterval(t);
      fs.rmSync('.state/stop', { force: true });
      await env.stop();
      console.log('ENV STOPPED');
      process.exit(0);
    }
  }, 500);
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
