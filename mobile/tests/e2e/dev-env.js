// Development helper: keep Postgres + Next dev server running; `node run.js --attach` reuses them (saves ~40 s per run).
// Stop with:  node -e "require('fs').writeFileSync('.state/stop','1')"   (or Ctrl-C)
const fs = require('fs');
const { startEnv, STATE } = require('./lib/env');
(async () => {
  fs.rmSync('.state/stop', { force: true });
  const env = await startEnv({ log: console.log, coreOnly: true });
  console.log('ENV READY', env.backend.base);
  const t = setInterval(async () => {
    if (fs.existsSync('.state/stop')) {
      clearInterval(t);
      fs.rmSync('.state/stop', { force: true });
      await env.stop();
      console.log('ENV STOPPED');
      setTimeout(() => process.exit(0), 1500); // let the temp dirs finish deleting (exiting at once left them behind)
    }
  }, 500);
})().catch((e) => {
  console.error('FAILED', e);
  process.exit(1);
});
